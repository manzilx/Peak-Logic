"""Intelligent delay-to-activity matcher.

Given a delay event description (name, category, date range, type),
scores every activity in the project and returns the most likely
affected activities — ranked by a multi-signal relevance score.

Signals:
  1. Text similarity  — fuzzy match between delay name/desc and activity name/WBS
  2. Category mapping  — delay category → activity name keyword patterns
  3. Date overlap      — activities active during the delay window
  4. Criticality boost — critical-path activities get priority
  5. WBS context       — activities in the same WBS branch cluster together
  6. Dependency fan-in — activities with many predecessors are convergence points
"""

import re
from collections import defaultdict
from datetime import date, timedelta
from difflib import SequenceMatcher
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from db.models import Activity, Dependency, WBSNode


# ── Category → keyword mappings ──────────────────────────────────────────
# Each delay category maps to terms commonly found in affected activity names

_CATEGORY_KEYWORDS: Dict[str, List[str]] = {
    "access": [
        "site", "access", "mobiliz", "possession", "handover", "clearing",
        "fencing", "road", "gate", "security", "camp", "temporary",
    ],
    "design": [
        "design", "engineering", "drawing", "detail", "approval",
        "review", "specification", "calc", "model", "ifc", "ifd",
        "structural", "civil", "mechanical", "electrical", "piping",
        "foundation", "general arrangement", "ga ", "p&id",
    ],
    "weather": [
        "civil", "foundation", "excavat", "concrete", "pour", "erect",
        "outdoor", "structural", "steel", "roof", "waterproof",
        "backfill", "grading", "piling", "earthwork", "site",
    ],
    "variation": [
        "scope", "variation", "change", "additional", "modify",
        "redesign", "revised", "new ", "added",
    ],
    "rfi": [
        "rfi", "clarification", "information", "query", "response",
        "approval", "review", "submit", "issue", "design",
    ],
    "material": [
        "deliver", "procur", "material", "equipment", "steel",
        "concrete", "rebar", "pipe", "valve", "cable", "transformer",
        "boiler", "turbine", "generator", "vessel", "tank",
        "fabricat", "manufactur", "ship", "receipt", "inspect",
    ],
    "subcontractor": [
        "subcontract", "specialist", "install", "commission",
        "test", "erect", "weld", "paint", "insul",
    ],
    "permit": [
        "permit", "license", "approval", "authority", "regulatory",
        "consent", "clearance", "certificate", "noc", "epc",
    ],
    "other": [],
}

# Common word stems for delay-event text → activity matching
_STOP_WORDS = {
    "the", "a", "an", "and", "or", "of", "to", "in", "for", "on",
    "is", "are", "was", "at", "by", "from", "with", "late", "delay",
    "delayed", "due", "approval", "event", "issue", "issued",
}


# ── Public API ───────────────────────────────────────────────────────────

def suggest_affected_activities(
    session: Session,
    project_id: int,
    delay_name: str,
    delay_description: str = "",
    delay_category: str = "other",
    delay_start: Optional[date] = None,
    delay_duration: int = 0,
    delay_type: str = "duration_extension",
    top_n: int = 10,
    use_ai: bool = True,
) -> List[dict]:
    """Score and rank activities most likely affected by a delay event.

    If use_ai=True and VOYAGE_API_KEY is set, uses Voyage embeddings + reranker
    for semantic matching. Falls back to heuristic matching otherwise.

    Returns list of dicts sorted by score (descending):
        [{activity_id, activity_code, name, score, reasons, wbs_path}, ...]
    """
    # Try AI-powered semantic matching first
    if use_ai:
        try:
            from engine.embeddings import semantic_suggest_activities
            results = semantic_suggest_activities(
                session, project_id,
                delay_name=delay_name,
                delay_description=delay_description,
                delay_category=delay_category,
                delay_start=delay_start,
                delay_duration=delay_duration,
                delay_type=delay_type,
                top_n=top_n,
            )
            if results:
                return results
        except Exception:
            pass  # Fall through to heuristic matching
    # Load activities with WBS context
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )
    if not activities:
        return []

    # Build WBS path map
    wbs_nodes = session.query(WBSNode).filter(WBSNode.project_id == project_id).all()
    wbs_map = {n.id: n for n in wbs_nodes}
    wbs_path_cache: Dict[int, str] = {}

    def _wbs_path(wbs_id: int) -> str:
        if wbs_id in wbs_path_cache:
            return wbs_path_cache[wbs_id]
        parts = []
        node = wbs_map.get(wbs_id)
        while node:
            parts.append(node.name)
            node = wbs_map.get(node.parent_id) if node.parent_id else None
        path = " > ".join(reversed(parts))
        wbs_path_cache[wbs_id] = path
        return path

    # Build successor count for fan-out scoring
    act_ids = {a.id for a in activities}
    deps = (
        session.query(Dependency)
        .filter(Dependency.predecessor_id.in_(act_ids))
        .all()
    )
    succ_count: Dict[int, int] = defaultdict(int)
    for d in deps:
        succ_count[d.predecessor_id] += 1

    # Extract keywords from delay event
    delay_text = f"{delay_name} {delay_description}".lower()
    delay_tokens = _extract_tokens(delay_text)
    category_kw = _CATEGORY_KEYWORDS.get(delay_category, [])

    # Compute delay date range
    delay_end = None
    if delay_start and delay_duration > 0:
        delay_end = delay_start + timedelta(days=int(delay_duration * 1.5))  # approx working→calendar

    # ── Score each activity ──────────────────────────────────────────
    scored: List[dict] = []

    for act in activities:
        score = 0.0
        reasons: List[str] = []

        act_text = f"{act.activity_code} {act.name}".lower()
        wbs_path = _wbs_path(act.wbs_id)
        full_text = f"{act_text} {wbs_path}".lower()

        # 1. TEXT SIMILARITY (0-30 pts)
        # Fuzzy match between delay name and activity name
        name_sim = SequenceMatcher(None, delay_name.lower(), act.name.lower()).ratio()
        if name_sim > 0.4:
            pts = name_sim * 30
            score += pts
            reasons.append(f"Name match ({name_sim:.0%})")

        # Token overlap (keyword matching)
        act_tokens = _extract_tokens(act_text)
        common = delay_tokens & act_tokens
        if common:
            pts = min(len(common) * 5, 20)
            score += pts
            reasons.append(f"Keywords: {', '.join(list(common)[:4])}")

        # 2. CATEGORY KEYWORD MATCH (0-25 pts)
        if category_kw:
            cat_hits = sum(1 for kw in category_kw if kw in full_text)
            if cat_hits > 0:
                pts = min(cat_hits * 5, 25)
                score += pts
                reasons.append(f"Category '{delay_category}' match ({cat_hits} keywords)")

        # 3. DATE OVERLAP (0-20 pts)
        if delay_start and delay_end:
            act_start = act.early_start or act.planned_start
            act_finish = act.early_finish or act.planned_finish
            if act_start and act_finish:
                # Check overlap
                if act_start <= delay_end and delay_start <= act_finish:
                    # Compute overlap ratio
                    overlap_start = max(act_start, delay_start)
                    overlap_end = min(act_finish, delay_end)
                    overlap_days = max(0, (overlap_end - overlap_start).days + 1)
                    act_dur = max(1, (act_finish - act_start).days + 1)
                    overlap_ratio = min(overlap_days / act_dur, 1.0)
                    pts = overlap_ratio * 20
                    score += pts
                    reasons.append(f"Active during delay period ({overlap_days}d overlap)")

        # 4. CRITICALITY BOOST (0-10 pts)
        if act.is_critical:
            score += 10
            reasons.append("On critical path")

        # 5. FAN-OUT BOOST (0-8 pts) — convergence points matter more
        fan = succ_count.get(act.id, 0)
        if fan >= 3:
            pts = min(fan * 1.5, 8)
            score += pts
            reasons.append(f"High fan-out ({fan} successors)")

        # 6. ACTIVITY TYPE filtering
        # Milestones with duration_extension delay don't make sense
        if delay_type == "duration_extension" and (act.duration or 0) == 0:
            score *= 0.3  # Penalize milestones for duration delays
            reasons.append("Milestone (unlikely for duration extension)")

        # 7. WBS PATH matching — if delay mentions a discipline/area
        for token in delay_tokens:
            if len(token) >= 4 and token in wbs_path.lower():
                score += 8
                reasons.append(f"WBS match: '{token}'")
                break

        if score > 5:  # Minimum relevance threshold
            scored.append({
                "activity_id": act.id,
                "activity_code": act.activity_code,
                "name": act.name,
                "score": round(score, 1),
                "reasons": reasons,
                "wbs_path": wbs_path,
                "is_critical": act.is_critical,
                "early_start": act.early_start or act.planned_start,
                "early_finish": act.early_finish or act.planned_finish,
                "duration": act.duration,
            })

    # Sort by score descending
    scored.sort(key=lambda x: x["score"], reverse=True)
    return scored[:top_n]


# ── Helpers ──────────────────────────────────────────────────────────────

def _extract_tokens(text: str) -> set:
    """Extract meaningful tokens from text (lowercase, filtered)."""
    # Split on non-alpha, keep tokens >= 3 chars
    tokens = set(re.findall(r'[a-z]{3,}', text.lower()))
    return tokens - _STOP_WORDS
