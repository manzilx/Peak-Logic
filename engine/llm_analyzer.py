"""LLM-powered delay analysis using Grok + Voyage RAG pipeline.

Full pipeline:
  1. Voyage embeddings → semantic retrieval (top 30 candidates)
  2. Voyage reranker → precision refinement (top 15)
  3. Grok 4.1 → construction-domain reasoning:
     - Final activity ranking with confidence scores
     - Natural language explanation per activity
     - Delay severity assessment
     - Mitigation recommendations
     - Concurrent delay risk flags

This is the "brain" that sits on top of the retrieval system,
bringing EPC construction domain expertise to delay analysis.
"""

import json
import os
import re
from datetime import date, timedelta
from typing import Dict, List, Optional

from sqlalchemy.orm import Session

from db.models import Activity, Dependency, WBSNode


# ── xAI / Grok Client ──────────────────────────────────────────────────

def _load_env_key(key_name: str) -> str:
    """Load API key from environment or .env file."""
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


def _get_grok_client():
    """Get OpenAI-compatible client for xAI Grok."""
    from openai import OpenAI

    api_key = _load_env_key("XAI_API_KEY")
    if not api_key:
        raise ValueError(
            "XAI_API_KEY not set. Add it to your .env file."
        )
    return OpenAI(
        api_key=api_key,
        base_url="https://api.x.ai/v1",
    )


# ── System Prompt ───────────────────────────────────────────────────────

_SYSTEM_PROMPT = """You are an expert EPC (Engineering, Procurement, Construction) delay analyst
specialising in the SCL Protocol (Society of Construction Law) for Time Impact Analysis.

You have deep knowledge of:
- Power plant construction (coal, gas, nuclear, renewable)
- Industrial facility construction sequences
- Critical path methodology and float analysis
- Delay causation and concurrent delay analysis
- SCL Protocol 2nd Edition (2017) principles
- Primavera P6 scheduling practices

Your task: Given a delay event and a list of candidate activities (pre-filtered by semantic search),
determine which activities are TRULY affected by this delay and explain WHY using construction logic.

IMPORTANT RULES:
1. Think about CAUSATION — which activities would actually be delayed by this event?
2. Consider the construction SEQUENCE — upstream delays cascade downstream
3. "Delivery" delays affect procurement/receipt AND downstream installation/erection
4. "Design" delays affect engineering AND all downstream construction that depends on those drawings
5. "Weather" delays primarily affect outdoor/exposed activities during the weather window
6. "Access" delays affect ALL site activities until access is restored
7. Consider CRITICAL PATH impact — delays to critical activities extend the project
8. Flag concurrent delay risks when multiple delay events overlap

Return your analysis as JSON with this exact structure:
{
  "affected_activities": [
    {
      "activity_id": <int>,
      "activity_code": "<string>",
      "confidence": <float 0-1>,
      "impact_type": "direct" | "indirect" | "cascade",
      "reasoning": "<1-2 sentence explanation of WHY this activity is affected>"
    }
  ],
  "severity": "critical" | "major" | "moderate" | "minor",
  "severity_reasoning": "<1-2 sentences explaining overall severity>",
  "mitigation": [
    "<actionable mitigation recommendation>"
  ],
  "concurrent_risk": "<assessment of concurrent delay risk, or 'none identified'>",
  "summary": "<2-3 sentence executive summary of the delay impact>"
}

Order affected_activities by confidence (highest first). Only include activities with confidence >= 0.3.
Typically 3-8 activities are directly affected — don't over-select."""


# ── Build Context for LLM ──────────────────────────────────────────────

def _build_activity_context(
    session: Session,
    project_id: int,
    candidate_activities: List[dict],
) -> str:
    """Build rich context string about candidate activities for the LLM."""
    # Load WBS paths
    wbs_nodes = session.query(WBSNode).filter(WBSNode.project_id == project_id).all()
    wbs_map = {n.id: n for n in wbs_nodes}

    def _wbs_path(wbs_id):
        parts = []
        node = wbs_map.get(wbs_id)
        while node:
            parts.append(node.name)
            node = wbs_map.get(node.parent_id) if node.parent_id else None
        return " > ".join(reversed(parts))

    # Load full activity details
    act_ids = [c["activity_id"] for c in candidate_activities]
    activities = session.query(Activity).filter(Activity.id.in_(act_ids)).all()
    act_map = {a.id: a for a in activities}

    # Load dependencies for these activities
    deps = (
        session.query(Dependency)
        .filter(
            (Dependency.predecessor_id.in_(act_ids)) |
            (Dependency.successor_id.in_(act_ids))
        )
        .all()
    )

    # Build predecessor/successor info
    preds_map: Dict[int, list] = {}
    succs_map: Dict[int, list] = {}
    for d in deps:
        if d.successor_id in act_map:
            preds_map.setdefault(d.successor_id, []).append(
                f"{act_map[d.predecessor_id].activity_code if d.predecessor_id in act_map else d.predecessor_id} ({d.dependency_type}+{d.lag}d)"
            )
        if d.predecessor_id in act_map:
            succs_map.setdefault(d.predecessor_id, []).append(
                f"{act_map[d.successor_id].activity_code if d.successor_id in act_map else d.successor_id} ({d.dependency_type}+{d.lag}d)"
            )

    lines = []
    for c in candidate_activities:
        act = act_map.get(c["activity_id"])
        if not act:
            continue

        wbs = _wbs_path(act.wbs_id)
        es = act.early_start or act.planned_start
        ef = act.early_finish or act.planned_finish
        crit = "CRITICAL" if act.is_critical else f"Float={act.total_float}d"
        preds = ", ".join(preds_map.get(act.id, [])[:5]) or "none"
        succs = ", ".join(succs_map.get(act.id, [])[:5]) or "none"

        lines.append(
            f"- ID={act.id} | Code={act.activity_code} | Name={act.name}\n"
            f"  WBS: {wbs}\n"
            f"  Duration={act.duration}d | Start={es} | Finish={ef} | {crit}\n"
            f"  Predecessors: {preds}\n"
            f"  Successors: {succs}\n"
            f"  Retrieval score: {c.get('score', 0):.1f} (semantic={c.get('semantic_score', 0):.3f}, rerank={c.get('rerank_score', 0):.3f})"
        )

    return "\n".join(lines)


# ── Main LLM Analysis Function ─────────────────────────────────────────

def llm_analyze_delay(
    session: Session,
    project_id: int,
    delay_name: str,
    delay_description: str = "",
    delay_category: str = "other",
    delay_start: Optional[date] = None,
    delay_duration: int = 0,
    delay_type: str = "duration_extension",
    responsibility: str = "employer",
    candidate_activities: Optional[List[dict]] = None,
    model: str = "grok-3-fast",
    top_n: int = 10,
) -> dict:
    """Full RAG pipeline: retrieve → rerank → reason with Grok.

    If candidate_activities is None, runs the full Voyage retrieval + reranking first.

    Returns:
    {
        "affected_activities": [...],   # LLM-ranked with reasoning
        "severity": "critical|major|moderate|minor",
        "severity_reasoning": "...",
        "mitigation": ["..."],
        "concurrent_risk": "...",
        "summary": "...",
        "model_used": "grok-3-fast",
        "retrieval_candidates": [...],  # Raw retrieval results
    }
    """
    # Step 1+2: Retrieve and rerank if not provided
    if candidate_activities is None:
        from engine.embeddings import semantic_suggest_activities
        candidate_activities = semantic_suggest_activities(
            session, project_id,
            delay_name=delay_name,
            delay_description=delay_description,
            delay_category=delay_category,
            delay_start=delay_start,
            delay_duration=delay_duration,
            delay_type=delay_type,
            top_n=15,
        )

    if not candidate_activities:
        return {
            "affected_activities": [],
            "severity": "minor",
            "severity_reasoning": "No candidate activities found.",
            "mitigation": [],
            "concurrent_risk": "none identified",
            "summary": "No activities matched the delay event description.",
            "model_used": model,
            "retrieval_candidates": [],
        }

    # Step 3: Build context and call Grok
    activity_context = _build_activity_context(session, project_id, candidate_activities)

    delay_end = ""
    if delay_start and delay_duration > 0:
        end = delay_start + timedelta(days=int(delay_duration * 1.4))
        delay_end = f" to ~{end}"

    user_prompt = f"""DELAY EVENT:
- Name: {delay_name}
- Description: {delay_description or 'N/A'}
- Category: {delay_category}
- Type: {delay_type.replace('_', ' ')}
- Responsibility: {responsibility}
- Start: {delay_start}{delay_end}
- Duration: {delay_duration} working days

CANDIDATE ACTIVITIES (pre-filtered by semantic search + reranking):
{activity_context}

Analyze which of these candidate activities are truly affected by this delay event.
Consider construction logic, activity sequencing, and the nature of the delay.
Return your analysis as the specified JSON structure."""

    client = _get_grok_client()

    response = client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": _SYSTEM_PROMPT},
            {"role": "user", "content": user_prompt},
        ],
        temperature=0.2,  # Low temp for analytical precision
        max_tokens=2000,
    )

    raw_response = response.choices[0].message.content

    # Parse JSON from response
    analysis = _parse_llm_response(raw_response)

    # Merge retrieval metadata
    analysis["model_used"] = model
    analysis["retrieval_candidates"] = candidate_activities

    return analysis


def _parse_llm_response(raw: str) -> dict:
    """Extract JSON from LLM response, handling markdown code blocks."""
    # Try to find JSON block
    json_match = re.search(r'```(?:json)?\s*(\{.*?\})\s*```', raw, re.DOTALL)
    if json_match:
        try:
            return json.loads(json_match.group(1))
        except json.JSONDecodeError:
            pass

    # Try parsing the whole response as JSON
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        pass

    # Try finding JSON object in the response
    brace_start = raw.find('{')
    brace_end = raw.rfind('}')
    if brace_start >= 0 and brace_end > brace_start:
        try:
            return json.loads(raw[brace_start:brace_end + 1])
        except json.JSONDecodeError:
            pass

    # Fallback: return raw text as summary
    return {
        "affected_activities": [],
        "severity": "unknown",
        "severity_reasoning": "Failed to parse LLM response.",
        "mitigation": [],
        "concurrent_risk": "unknown",
        "summary": raw[:500],
        "raw_response": raw,
    }


# ── Convenience: Full Pipeline ──────────────────────────────────────────

def ai_suggest_and_analyze(
    session: Session,
    project_id: int,
    delay_name: str,
    delay_description: str = "",
    delay_category: str = "other",
    delay_start: Optional[date] = None,
    delay_duration: int = 0,
    delay_type: str = "duration_extension",
    responsibility: str = "employer",
    top_n: int = 10,
) -> dict:
    """One-call full pipeline: embed → rerank → LLM reason.

    Returns combined result with both retrieval scores and LLM reasoning.
    The 'affected_activities' list merges retrieval metadata with LLM analysis.
    """
    # Run full pipeline
    analysis = llm_analyze_delay(
        session, project_id,
        delay_name=delay_name,
        delay_description=delay_description,
        delay_category=delay_category,
        delay_start=delay_start,
        delay_duration=delay_duration,
        delay_type=delay_type,
        responsibility=responsibility,
        model="grok-3-fast",
        top_n=top_n,
    )

    # Merge retrieval scores into LLM results
    retrieval_map = {
        c["activity_id"]: c for c in analysis.get("retrieval_candidates", [])
    }

    for act in analysis.get("affected_activities", []):
        aid = act.get("activity_id")
        if aid and aid in retrieval_map:
            ret = retrieval_map[aid]
            act["retrieval_score"] = ret.get("score", 0)
            act["semantic_score"] = ret.get("semantic_score", 0)
            act["rerank_score"] = ret.get("rerank_score", 0)
            act["name"] = ret.get("name", act.get("name", ""))
            act["wbs_path"] = ret.get("wbs_path", "")
            act["is_critical"] = ret.get("is_critical", False)
            act["early_start"] = ret.get("early_start")
            act["early_finish"] = ret.get("early_finish")
            act["duration"] = ret.get("duration")

    return analysis
