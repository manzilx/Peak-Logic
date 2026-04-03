"""Conversational Schedule AI — Planera Manny-style.

Natural language interface to the live schedule powered by:
  - ChromaDB: semantic search over 2,600+ activities
  - Grok: EPC domain reasoning with tool-calling
  - Live schedule context: CPM dates, float, critical path, resources

Users ask anything:
  "What happens if steel delivery slips 3 weeks?"
  "Show me the top 5 risks on the critical path"
  "Which procurement items have the least float?"
  "How much float does the boiler erection have?"
  "What's driving the project finish date?"
  "Can I pull in commissioning by 2 weeks?"

The system retrieves relevant activities, builds context, and reasons.
"""

import json
import os
import re
from datetime import date, timedelta
from typing import Dict, List, Optional

from sqlalchemy.orm import Session
from sqlalchemy import func

from db.models import (
    Activity, Baseline, Calendar, Dependency, DelayEvent,
    Project, Resource, ResourceAssignment, WBSNode,
)


def _load_env_key(key_name: str) -> str:
    val = os.environ.get(key_name, "")
    if val:
        return val
    env_path = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"
    )
    if os.path.exists(env_path):
        with open(env_path) as f:
            for line in f:
                line = line.strip()
                if line.startswith(f"{key_name}="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


# ── Schedule Context Builder ────────────────────────────────────────────

def _build_project_summary(session: Session, project_id: int) -> str:
    """Build a comprehensive project summary for the LLM."""
    project = session.get(Project, project_id)
    if not project:
        return "Project not found."

    # Activity stats
    acts = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )
    total = len(acts)
    critical = sum(1 for a in acts if a.is_critical)
    milestones = sum(1 for a in acts if (a.duration or 0) == 0)
    completed = sum(1 for a in acts if a.actual_finish is not None)
    in_progress = sum(1 for a in acts if a.actual_start and not a.actual_finish)

    # Float distribution
    floats = [a.total_float for a in acts if a.total_float is not None]
    neg_float = sum(1 for f in floats if f < 0)
    zero_float = sum(1 for f in floats if f == 0)
    low_float = sum(1 for f in floats if 0 < f <= 10)
    avg_float = sum(floats) / len(floats) if floats else 0

    # Date range
    starts = [a.early_start or a.planned_start for a in acts if a.early_start or a.planned_start]
    finishes = [a.early_finish or a.planned_finish for a in acts if a.early_finish or a.planned_finish]
    proj_start = min(starts) if starts else project.start_date
    proj_finish = max(finishes) if finishes else None

    # Critical path driving activities (last 5 on critical path)
    critical_acts = sorted(
        [a for a in acts if a.is_critical and (a.early_finish or a.planned_finish)],
        key=lambda a: a.early_finish or a.planned_finish,
        reverse=True,
    )

    # Longest activities
    longest = sorted(acts, key=lambda a: a.duration or 0, reverse=True)[:5]

    # Resources
    resources = session.query(Resource).filter(Resource.project_id == project_id).all()

    # Baselines
    baselines = session.query(Baseline).filter(Baseline.project_id == project_id).all()

    # Delay events
    delay_events = session.query(DelayEvent).filter(DelayEvent.project_id == project_id).all()

    summary = f"""PROJECT: {project.name}
Start: {proj_start} | Finish: {proj_finish} | Data Date: {project.data_date}
Status: {project.status}

SCHEDULE STATISTICS:
- Total activities: {total} ({milestones} milestones)
- Critical activities: {critical} ({critical/total*100:.0f}%)
- Completed: {completed} | In Progress: {in_progress} | Not Started: {total - completed - in_progress}

FLOAT DISTRIBUTION:
- Negative float: {neg_float} activities
- Zero float (critical): {zero_float} activities
- Low float (1-10d): {low_float} activities
- Average float: {avg_float:.0f} working days

CRITICAL PATH DRIVERS (last 5 finishing activities):
"""
    for a in critical_acts[:5]:
        ef = a.early_finish or a.planned_finish
        summary += f"  - {a.activity_code}: {a.name} (finish: {ef}, dur: {a.duration}d)\n"

    summary += "\nLONGEST ACTIVITIES:\n"
    for a in longest:
        crit = " [CRITICAL]" if a.is_critical else ""
        summary += f"  - {a.activity_code}: {a.name} ({a.duration}d, float: {a.total_float}d){crit}\n"

    if resources:
        summary += f"\nRESOURCES: {len(resources)} defined\n"

    if baselines:
        summary += f"BASELINES: {', '.join(b.name for b in baselines)}\n"

    if delay_events:
        summary += f"DELAY EVENTS: {len(delay_events)} registered\n"
        for de in delay_events:
            summary += f"  - {de.name} ({de.responsibility}, {de.duration_days}d, {de.status})\n"

    return summary


def _search_activities(
    session: Session,
    project_id: int,
    query: str,
    top_k: int = 10,
) -> str:
    """Search activities using ChromaDB semantic search."""
    try:
        from engine.embeddings import semantic_search
        results = semantic_search(session, project_id, query, top_k=top_k)
        if not results:
            return "No matching activities found."

        lines = []
        for aid, sim, meta in results:
            lines.append(
                f"  [{sim:.2f}] {meta['activity_code']}: {meta['name']} | "
                f"Dur={meta['duration']}d | Float={meta['total_float']}d | "
                f"Start={meta['early_start']} | Finish={meta['early_finish']} | "
                f"Critical={meta['is_critical']}"
            )
        return "MATCHING ACTIVITIES:\n" + "\n".join(lines)
    except Exception as e:
        return f"Search error: {e}"


def _get_activity_details(
    session: Session,
    project_id: int,
    code_or_name: str,
) -> str:
    """Get detailed info about a specific activity."""
    act = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(
            WBSNode.project_id == project_id,
            (Activity.activity_code.ilike(f"%{code_or_name}%")) |
            (Activity.name.ilike(f"%{code_or_name}%"))
        )
        .first()
    )
    if not act:
        return f"Activity '{code_or_name}' not found."

    # Get predecessors and successors
    preds = session.query(Dependency).filter(Dependency.successor_id == act.id).all()
    succs = session.query(Dependency).filter(Dependency.predecessor_id == act.id).all()

    pred_acts = []
    for d in preds:
        pa = session.get(Activity, d.predecessor_id)
        if pa:
            pred_acts.append(f"{pa.activity_code} ({d.dependency_type}+{d.lag}d)")

    succ_acts = []
    for d in succs:
        sa = session.get(Activity, d.successor_id)
        if sa:
            succ_acts.append(f"{sa.activity_code} ({d.dependency_type}+{d.lag}d)")

    # WBS path
    wbs_parts = []
    node = session.get(WBSNode, act.wbs_id)
    while node:
        wbs_parts.append(node.name)
        node = session.get(WBSNode, node.parent_id) if node.parent_id else None
    wbs_path = " > ".join(reversed(wbs_parts))

    return f"""ACTIVITY: {act.activity_code} — {act.name}
WBS: {wbs_path}
Type: {act.activity_type} | Duration: {act.duration}d | Status: {act.status}
Early Start: {act.early_start} | Early Finish: {act.early_finish}
Late Start: {act.late_start} | Late Finish: {act.late_finish}
Total Float: {act.total_float}d | Free Float: {act.free_float}d
Critical: {act.is_critical} | % Complete: {act.percent_complete}%
Actual Start: {act.actual_start} | Actual Finish: {act.actual_finish}
Constraint: {act.constraint_type} {act.constraint_date or ''}
Predecessors ({len(pred_acts)}): {', '.join(pred_acts[:10]) or 'none'}
Successors ({len(succ_acts)}): {', '.join(succ_acts[:10]) or 'none'}"""


def _get_critical_path_info(session: Session, project_id: int) -> str:
    """Get critical path summary."""
    acts = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id, Activity.is_critical == True)
        .order_by(Activity.early_start)
        .all()
    )
    if not acts:
        return "No critical activities found. Run CPM first."

    lines = [f"CRITICAL PATH: {len(acts)} activities\n"]
    for a in acts[:30]:
        es = a.early_start or a.planned_start
        ef = a.early_finish or a.planned_finish
        lines.append(f"  {a.activity_code}: {a.name} | {es} → {ef} | {a.duration}d")

    # Total duration on critical path
    all_starts = [a.early_start or a.planned_start for a in acts if a.early_start or a.planned_start]
    all_finishes = [a.early_finish or a.planned_finish for a in acts if a.early_finish or a.planned_finish]
    if all_starts and all_finishes:
        cp_dur = (max(all_finishes) - min(all_starts)).days
        lines.append(f"\nCritical path span: {min(all_starts)} → {max(all_finishes)} ({cp_dur} calendar days)")

    return "\n".join(lines)


def _get_float_risks(session: Session, project_id: int) -> str:
    """Identify activities with concerning float levels."""
    acts = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .order_by(Activity.total_float)
        .all()
    )

    neg = [a for a in acts if a.total_float is not None and a.total_float < 0]
    low = [a for a in acts if a.total_float is not None and 0 < a.total_float <= 10]

    lines = [f"FLOAT RISK ANALYSIS:\n"]

    if neg:
        lines.append(f"NEGATIVE FLOAT ({len(neg)} activities) — SCHEDULE DELAY:")
        for a in neg[:10]:
            lines.append(f"  {a.activity_code}: {a.name} | Float={a.total_float}d | Finish={a.early_finish}")

    lines.append(f"\nLOW FLOAT (1-10 days) — {len(low)} activities AT RISK:")
    for a in low[:15]:
        lines.append(f"  {a.activity_code}: {a.name} | Float={a.total_float}d | Finish={a.early_finish}")

    return "\n".join(lines)


def _simulate_what_if(
    session: Session,
    project_id: int,
    activity_code: str,
    additional_days: int,
) -> str:
    """Quick what-if: add days to an activity and see project impact."""
    try:
        from engine.cpm_inmemory import snapshot_from_db, deep_copy_snapshot, run_cpm_inmemory
        from engine.scheduler import CalendarCache

        activities, dependencies, proj_start = snapshot_from_db(session, project_id)
        cal_cache = CalendarCache(session)

        # Baseline CPM
        baseline = run_cpm_inmemory(activities, dependencies, proj_start, cal_cache)
        baseline_finish = baseline.project_finish

        # Find and modify activity
        target = None
        for aid, act in activities.items():
            if act.activity_code.lower() == activity_code.lower():
                target = act
                break

        if not target:
            return f"Activity '{activity_code}' not found."

        # Modified CPM
        mod_acts, mod_deps = deep_copy_snapshot(activities, dependencies)
        mod_acts[target.id].duration += additional_days
        modified = run_cpm_inmemory(mod_acts, mod_deps, proj_start, cal_cache)

        days_impact = (modified.project_finish - baseline_finish).days if modified.project_finish and baseline_finish else 0
        new_critical = len(modified.critical_ids)
        old_critical = len(baseline.critical_ids)

        return f"""WHAT-IF SIMULATION: Add {additional_days}d to {activity_code} ({target.name})
Original duration: {target.duration}d → New: {target.duration + additional_days}d
Original float: {target.total_float}d | Was critical: {target.is_critical}

RESULT:
  Baseline finish: {baseline_finish}
  New finish:      {modified.project_finish}
  PROJECT IMPACT:  {'+' if days_impact > 0 else ''}{days_impact} calendar days
  Critical activities: {old_critical} → {new_critical} ({'+' if new_critical > old_critical else ''}{new_critical - old_critical})
  {'⚠️ PROJECT DELAYED' if days_impact > 0 else '✅ Absorbed by float — no project delay' if days_impact == 0 else '✅ Schedule improved'}"""
    except Exception as e:
        return f"Simulation error: {e}"


# ── System Prompt ───────────────────────────────────────────────────────

_CHAT_SYSTEM = """You are an expert EPC schedule analyst embedded in a Primavera P6-style scheduling application.
You have direct access to the live project schedule with {total_activities} activities.

You can answer questions about:
- Activity dates, durations, float, criticality
- Critical path analysis and what's driving the finish date
- Risk identification (float erosion, bottlenecks, convergence points)
- What-if scenarios ("what happens if X slips by Y days?")
- Procurement and resource queries
- Delay events and their impact
- Schedule optimization strategies

IMPORTANT RULES:
1. Be specific — cite activity codes, dates, and float values
2. When discussing risk, quantify it (days of float, probability)
3. For what-if questions, use the simulation results provided
4. Think like a senior scheduler — consider downstream impacts
5. Be concise but thorough — PMs need actionable answers
6. If you don't have enough data, say what additional info you'd need

The project context and relevant activity data are provided with each query.
Answer directly and practically — this is for real EPC project decision-making."""


# ── Main Chat Function ──────────────────────────────────────────────────

def schedule_chat(
    session: Session,
    project_id: int,
    user_message: str,
    chat_history: Optional[List[dict]] = None,
    model: str = "grok-3-fast",
) -> dict:
    """Process a natural language question about the schedule.

    Returns:
    {
        "response": "...",          # LLM response text
        "context_used": ["..."],    # What data was retrieved
        "activities_referenced": [], # Activity codes mentioned
    }
    """
    from openai import OpenAI

    api_key = _load_env_key("XAI_API_KEY")
    if not api_key:
        return {"response": "XAI_API_KEY not configured.", "context_used": [], "activities_referenced": []}

    client = OpenAI(api_key=api_key, base_url="https://api.x.ai/v1")

    # ── Gather context based on the question ────────────────────────
    context_parts = []
    context_labels = []
    msg_lower = user_message.lower()

    # Always include project summary
    summary = _build_project_summary(session, project_id)
    context_parts.append(summary)
    context_labels.append("Project summary")

    # Get total activities count for system prompt
    total_acts = (
        session.query(func.count(Activity.id))
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .scalar()
    )

    # Detect intent and gather relevant context
    # Critical path questions
    if any(kw in msg_lower for kw in ["critical path", "driving", "longest path", "finish date"]):
        cp_info = _get_critical_path_info(session, project_id)
        context_parts.append(cp_info)
        context_labels.append("Critical path details")

    # Risk / float questions
    if any(kw in msg_lower for kw in ["risk", "float", "erosion", "at risk", "concern", "danger", "threat"]):
        risk_info = _get_float_risks(session, project_id)
        context_parts.append(risk_info)
        context_labels.append("Float risk analysis")

    # What-if simulation
    what_if_match = re.search(
        r'(?:what\s*(?:if|happens)|slip|delay|add|extend|increase)\s+.*?(\d+)\s*(?:days?|weeks?|d|w)',
        msg_lower,
    )
    activity_code_match = re.search(r'\b([A-Z]{2,4}[-_][A-Z0-9]{2,4}[-_][A-Z0-9]{2,4}[-_]?\d*)\b', user_message)

    if what_if_match and activity_code_match:
        days = int(what_if_match.group(1))
        if "week" in msg_lower:
            days *= 5  # working days
        code = activity_code_match.group(1)
        sim_result = _simulate_what_if(session, project_id, code, days)
        context_parts.append(sim_result)
        context_labels.append(f"What-if simulation: +{days}d on {code}")
    elif what_if_match:
        # Try semantic search to find the activity they're talking about
        search_result = _search_activities(session, project_id, user_message, top_k=5)
        context_parts.append(search_result)
        context_labels.append("Semantic activity search")

    # Specific activity lookup
    if activity_code_match and not what_if_match:
        code = activity_code_match.group(1)
        detail = _get_activity_details(session, project_id, code)
        context_parts.append(detail)
        context_labels.append(f"Activity details: {code}")

    # Semantic search for any topic-specific question
    if any(kw in msg_lower for kw in [
        "steel", "concrete", "boiler", "turbine", "foundation", "erection",
        "procurement", "delivery", "commissioning", "testing", "electrical",
        "piping", "civil", "mechanical", "structural", "design", "engineering",
    ]):
        search_result = _search_activities(session, project_id, user_message, top_k=10)
        context_parts.append(search_result)
        context_labels.append("Semantic activity search")

    # General schedule question — always do a semantic search
    if len(context_parts) <= 1:
        search_result = _search_activities(session, project_id, user_message, top_k=8)
        context_parts.append(search_result)
        context_labels.append("Semantic activity search")

    # ── Build messages ──────────────────────────────────────────────
    system = _CHAT_SYSTEM.format(total_activities=total_acts)
    full_context = "\n\n---\n\n".join(context_parts)

    messages = [{"role": "system", "content": system}]

    # Add chat history (last 6 turns)
    if chat_history:
        for msg in chat_history[-6:]:
            messages.append(msg)

    # Current message with context
    user_prompt = f"""SCHEDULE CONTEXT:
{full_context}

USER QUESTION: {user_message}

Provide a clear, actionable answer using the schedule data above. Cite specific activity codes and dates."""

    messages.append({"role": "user", "content": user_prompt})

    # ── Call Grok ───────────────────────────────────────────────────
    response = client.chat.completions.create(
        model=model,
        messages=messages,
        temperature=0.3,
        max_tokens=1500,
    )

    answer = response.choices[0].message.content

    # Extract referenced activity codes
    codes = re.findall(r'\b([A-Z]{2,4}[-_][A-Z0-9]{2,4}[-_][A-Z0-9]{2,4}(?:[-_]\d+)?)\b', answer)

    return {
        "response": answer,
        "context_used": context_labels,
        "activities_referenced": list(set(codes)),
    }
