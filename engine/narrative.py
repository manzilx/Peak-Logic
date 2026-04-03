"""AI Narrative Report Engine.

Generates plain-English schedule health reports, bottleneck narratives,
and executive briefings. Works in two modes:
  1. Template-based (no API key needed) — structured reports from schedule data
  2. LLM-enhanced (with API key) — richer, context-aware narratives

Covers SmartPM-style auto-narratives and Planera-style insights.
"""

from datetime import date, timedelta
from typing import Dict, List, Optional

from sqlalchemy.orm import Session

from db.models import Activity, Baseline, BaselineActivity, Dependency, Project, Resource, WBSNode
from engine.cpm import get_bottlenecks


def generate_executive_summary(session: Session, project_id: int) -> dict:
    """Generate a comprehensive executive summary report.

    Returns dict with sections:
        - overview: Project headline stats
        - health_score: 0-100 schedule health rating
        - health_grade: A/B/C/D/F grade
        - narrative: Multi-paragraph plain-English summary
        - risks: List of identified risk items
        - recommendations: Actionable next steps
        - kpis: Key performance indicators
    """
    project = session.get(Project, project_id)
    if not project:
        return {"error": "Project not found"}

    # Load all activities
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )

    if not activities:
        return {"error": "No activities found"}

    # Compute KPIs
    total = len(activities)
    critical = [a for a in activities if a.is_critical]
    completed = [a for a in activities if a.status == "Complete"]
    in_progress = [a for a in activities if a.status == "In Progress"]
    not_started = [a for a in activities if a.status == "Not Started"]
    delayed = [a for a in activities if (a.total_float or 0) < 0]
    near_critical = [a for a in activities if a.total_float is not None and 0 < a.total_float <= 5]

    pct_complete = sum(a.percent_complete or 0 for a in activities) / total if total else 0
    avg_float = sum(a.total_float or 0 for a in activities) / total if total else 0

    # Project dates
    earliest_start = min((a.early_start or a.planned_start for a in activities if a.early_start or a.planned_start), default=None)
    latest_finish = max((a.early_finish or a.planned_finish for a in activities if a.early_finish or a.planned_finish), default=None)

    # Dependencies
    act_ids = {a.id for a in activities}
    deps = session.query(Dependency).filter(
        Dependency.predecessor_id.in_(act_ids)
    ).all()

    # Resources
    resources = session.query(Resource).filter(Resource.project_id == project_id).all()

    # Baselines
    baselines = session.query(Baseline).filter(Baseline.project_id == project_id).all()

    # Bottlenecks
    bottlenecks = get_bottlenecks(session, project_id, top_n=5)

    # ── Health Score Calculation ──────────────────────────────────────
    health_score = _calculate_health_score(
        activities, critical, completed, delayed, near_critical, avg_float
    )
    health_grade = _score_to_grade(health_score)

    # ── KPI dict ──────────────────────────────────────────────────────
    kpis = {
        "total_activities": total,
        "critical_activities": len(critical),
        "critical_pct": round(len(critical) / total * 100, 1) if total else 0,
        "completed": len(completed),
        "in_progress": len(in_progress),
        "not_started": len(not_started),
        "delayed": len(delayed),
        "near_critical": len(near_critical),
        "pct_complete": round(pct_complete, 1),
        "avg_float": round(avg_float, 1),
        "total_dependencies": len(deps),
        "total_resources": len(resources),
        "total_baselines": len(baselines),
        "project_start": str(earliest_start) if earliest_start else "N/A",
        "project_finish": str(latest_finish) if latest_finish else "N/A",
    }

    # ── Build Narrative ───────────────────────────────────────────────
    narrative = _build_executive_narrative(project, kpis, bottlenecks, health_score, health_grade)
    risks = _identify_risks(kpis, bottlenecks, activities)
    recommendations = _build_recommendations(kpis, bottlenecks, risks)

    return {
        "project_name": project.name,
        "report_date": str(date.today()),
        "health_score": health_score,
        "health_grade": health_grade,
        "kpis": kpis,
        "narrative": narrative,
        "risks": risks,
        "recommendations": recommendations,
        "bottleneck_summary": _summarize_bottlenecks(bottlenecks),
    }


def generate_activity_narrative(session: Session, activity_id: int) -> str:
    """Generate a narrative for a single activity."""
    act = session.get(Activity, activity_id)
    if not act:
        return "Activity not found."

    parts = [f"**{act.activity_code}** — \"{act.name}\""]

    if act.duration:
        parts.append(f"Duration: {act.duration} working days.")

    if act.early_start and act.early_finish:
        parts.append(f"Scheduled {act.early_start} to {act.early_finish}.")

    if act.is_critical:
        parts.append("This activity is on the **critical path** — any delay directly impacts the project finish date.")

    if act.total_float is not None:
        if act.total_float < 0:
            parts.append(f"**Warning:** Negative float of {act.total_float} days — this activity is already behind schedule.")
        elif act.total_float == 0:
            parts.append("Zero float — no scheduling slack available.")
        elif act.total_float <= 5:
            parts.append(f"Near-critical with only {act.total_float} days of float.")

    if act.percent_complete:
        parts.append(f"Currently {act.percent_complete:.0f}% complete.")

    return " ".join(parts)


def generate_trend_narrative(session: Session, project_id: int) -> str:
    """Generate a trend analysis narrative comparing baselines."""
    baselines = (
        session.query(Baseline)
        .filter(Baseline.project_id == project_id)
        .order_by(Baseline.created_at)
        .all()
    )

    if len(baselines) < 1:
        return "No baselines available for trend analysis. Create a baseline to enable tracking."

    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )

    latest_bl = baselines[-1]
    bl_acts = session.query(BaselineActivity).filter(
        BaselineActivity.baseline_id == latest_bl.id
    ).all()

    if not bl_acts:
        return "Baseline has no activity snapshots."

    bl_map = {ba.activity_id: ba for ba in bl_acts}

    # Compare current vs baseline
    finish_deltas = []
    start_deltas = []
    for act in activities:
        ba = bl_map.get(act.id)
        if ba and act.early_finish and ba.planned_finish:
            delta = (act.early_finish - ba.planned_finish).days
            finish_deltas.append((act, delta))
        if ba and act.early_start and ba.planned_start:
            delta = (act.early_start - ba.planned_start).days
            start_deltas.append((act, delta))

    if not finish_deltas:
        return "No comparable data between current schedule and baseline."

    avg_slip = sum(d for _, d in finish_deltas) / len(finish_deltas)
    max_slip_act, max_slip = max(finish_deltas, key=lambda x: x[1])
    min_slip_act, min_slip = min(finish_deltas, key=lambda x: x[1])
    slipped_count = sum(1 for _, d in finish_deltas if d > 0)

    parts = [
        f"**Trend Analysis vs. {latest_bl.name}** (created {latest_bl.created_at.strftime('%Y-%m-%d') if latest_bl.created_at else 'N/A'})\n"
    ]

    if avg_slip > 2:
        parts.append(
            f"The schedule is trending **{avg_slip:.0f} days late** on average. "
            f"{slipped_count} of {len(finish_deltas)} activities have slipped past their baseline finish dates."
        )
    elif avg_slip < -2:
        parts.append(
            f"The schedule is trending **{abs(avg_slip):.0f} days ahead** of baseline on average. "
            f"Good progress is being maintained."
        )
    else:
        parts.append("The schedule is **on track** relative to baseline, with minimal variance.")

    if max_slip > 5:
        parts.append(
            f"\nLargest delay: **{max_slip_act.activity_code}** \"{max_slip_act.name}\" "
            f"is **{max_slip} days** behind baseline."
        )

    if min_slip < -5:
        parts.append(
            f"\nBest performer: **{min_slip_act.activity_code}** \"{min_slip_act.name}\" "
            f"is **{abs(min_slip)} days** ahead of baseline."
        )

    return "\n\n".join(parts)


# ── Internal Helpers ──────────────────────────────────────────────────────

def _calculate_health_score(activities, critical, completed, delayed, near_critical, avg_float):
    """Calculate a 0-100 schedule health score."""
    total = len(activities)
    if total == 0:
        return 0

    score = 100.0

    # Deductions for delays
    delay_pct = len(delayed) / total
    score -= delay_pct * 40  # Up to -40 for delays

    # Deductions for critical path density
    crit_pct = len(critical) / total
    if crit_pct > 0.25:
        score -= (crit_pct - 0.25) * 20  # Penalty if >25% critical

    # Deductions for near-critical activities
    near_crit_pct = len(near_critical) / total
    score -= near_crit_pct * 15

    # Bonus for progress
    if total > 0:
        complete_pct = len(completed) / total
        score += complete_pct * 10  # Small bonus for completion

    # Float health
    if avg_float < 0:
        score -= min(20, abs(avg_float) * 2)
    elif avg_float < 5:
        score -= 5

    return max(0, min(100, round(score)))


def _score_to_grade(score):
    if score >= 90:
        return "A"
    elif score >= 75:
        return "B"
    elif score >= 60:
        return "C"
    elif score >= 40:
        return "D"
    return "F"


def _build_executive_narrative(project, kpis, bottlenecks, health_score, health_grade):
    """Build multi-paragraph executive narrative."""
    name = project.name
    sections = []

    # Opening
    sections.append(
        f"## Schedule Health Report — {name}\n\n"
        f"**Report Date:** {date.today().strftime('%B %d, %Y')}  |  "
        f"**Health Score:** {health_score}/100 ({health_grade})  |  "
        f"**Project Finish:** {kpis['project_finish']}\n"
    )

    # Overview paragraph
    if health_score >= 75:
        tone = "The project schedule is in **good health**."
    elif health_score >= 60:
        tone = "The project schedule shows **moderate risk** and requires attention."
    elif health_score >= 40:
        tone = "The project schedule is **at risk** with significant concerns."
    else:
        tone = "The project schedule is in **critical condition** and requires immediate intervention."

    sections.append(
        f"### Overview\n\n{tone} "
        f"The schedule comprises **{kpis['total_activities']} activities** with "
        f"**{kpis['critical_activities']}** on the critical path "
        f"({kpis['critical_pct']}% criticality ratio). "
        f"Current overall progress is **{kpis['pct_complete']:.1f}%** complete.\n"
    )

    # Schedule status
    status_parts = []
    if kpis["completed"] > 0:
        status_parts.append(f"{kpis['completed']} completed")
    if kpis["in_progress"] > 0:
        status_parts.append(f"{kpis['in_progress']} in progress")
    if kpis["not_started"] > 0:
        status_parts.append(f"{kpis['not_started']} not yet started")

    if status_parts:
        sections.append(
            f"### Activity Status\n\n"
            f"Of the {kpis['total_activities']} activities: {', '.join(status_parts)}. "
        )

    if kpis["delayed"] > 0:
        sections[-1] += (
            f"**{kpis['delayed']} activities are delayed** (negative float), "
            f"requiring recovery actions. "
        )

    if kpis["near_critical"] > 0:
        sections[-1] += (
            f"Additionally, **{kpis['near_critical']} activities are near-critical** "
            f"(≤5 days float) and at risk of becoming critical.\n"
        )
    else:
        sections[-1] += "\n"

    # Float analysis
    sections.append(
        f"### Float Analysis\n\n"
        f"Average total float across all activities is **{kpis['avg_float']:.1f} days**. "
    )
    if kpis["avg_float"] < 0:
        sections[-1] += (
            "Negative average float indicates the schedule is behind the required finish date. "
            "Recovery actions such as crashing or fast-tracking should be evaluated.\n"
        )
    elif kpis["avg_float"] < 10:
        sections[-1] += "Low float indicates a tight schedule with limited buffer for delays.\n"
    else:
        sections[-1] += "Healthy float levels provide reasonable buffer against delays.\n"

    # Bottleneck summary
    if bottlenecks:
        sections.append(
            f"### Key Bottlenecks\n\n"
            f"The top {len(bottlenecks)} schedule bottlenecks are:\n\n"
        )
        for i, bn in enumerate(bottlenecks[:5], 1):
            sections[-1] += (
                f"{i}. **{bn['activity_code']}** — {bn['activity_name']} "
                f"(Score: {bn['score']}, {', '.join(bn['reasons'][:2])})\n"
            )

    # Network complexity
    sections.append(
        f"### Schedule Complexity\n\n"
        f"The schedule network contains **{kpis['total_dependencies']} dependency links** "
        f"across {kpis['total_activities']} activities "
        f"(density: {kpis['total_dependencies'] / max(1, kpis['total_activities']):.1f} links/activity). "
    )
    if kpis["total_resources"] > 0:
        sections[-1] += f"**{kpis['total_resources']} resources** are assigned to the project.\n"
    else:
        sections[-1] += "No resources are currently loaded — resource analysis is unavailable.\n"

    return "\n".join(sections)


def _identify_risks(kpis, bottlenecks, activities):
    """Identify schedule risks as structured items."""
    risks = []

    if kpis["delayed"] > 0:
        risks.append({
            "severity": "HIGH",
            "category": "Schedule Delay",
            "description": f"{kpis['delayed']} activities have negative float and are delaying the project.",
            "impact": "Direct impact on project finish date.",
        })

    if kpis["critical_pct"] > 25:
        risks.append({
            "severity": "MEDIUM",
            "category": "High Criticality",
            "description": f"{kpis['critical_pct']}% of activities are on the critical path — "
                           f"well above the typical 15-20% threshold.",
            "impact": "Reduced schedule flexibility. Minor delays can cascade.",
        })

    if kpis["near_critical"] > 10:
        risks.append({
            "severity": "MEDIUM",
            "category": "Near-Critical Activities",
            "description": f"{kpis['near_critical']} activities have ≤5 days float and could become critical.",
            "impact": "Schedule is fragile; small variances can expand the critical path.",
        })

    if kpis["avg_float"] < 0:
        risks.append({
            "severity": "HIGH",
            "category": "Negative Average Float",
            "description": f"Average float is {kpis['avg_float']:.1f} days — the schedule is behind.",
            "impact": "Project cannot meet the contractual finish date without recovery.",
        })

    if kpis["total_resources"] == 0:
        risks.append({
            "severity": "LOW",
            "category": "No Resource Loading",
            "description": "No resources are assigned to the schedule.",
            "impact": "Cannot detect resource conflicts, overallocation, or validate feasibility.",
        })

    for bn in bottlenecks[:3]:
        if bn["score"] >= 35:
            risks.append({
                "severity": "HIGH",
                "category": "Critical Bottleneck",
                "description": f"{bn['activity_code']} \"{bn['activity_name']}\" — "
                               f"Score {bn['score']} ({', '.join(bn['reasons'][:2])}).",
                "impact": "Delay to this activity cascades to multiple successors.",
            })

    return risks


def _build_recommendations(kpis, bottlenecks, risks):
    """Generate actionable recommendations based on analysis."""
    recs = []

    high_risks = [r for r in risks if r["severity"] == "HIGH"]
    if high_risks:
        recs.append({
            "priority": "URGENT",
            "action": "Address high-severity schedule risks immediately",
            "detail": f"{len(high_risks)} high-severity risks identified. "
                      "Convene a schedule recovery meeting with the project team.",
        })

    if kpis["delayed"] > 0:
        recs.append({
            "priority": "HIGH",
            "action": "Develop recovery plan for delayed activities",
            "detail": f"Evaluate crashing (adding resources) or fast-tracking "
                      f"(overlapping activities) for the {kpis['delayed']} delayed activities.",
        })

    if kpis["total_resources"] == 0:
        recs.append({
            "priority": "MEDIUM",
            "action": "Load resources into the schedule",
            "detail": "Resource-loading enables overallocation detection, resource leveling, "
                      "and more accurate schedule risk assessment.",
        })

    if kpis["near_critical"] > 5:
        recs.append({
            "priority": "MEDIUM",
            "action": "Monitor near-critical activities closely",
            "detail": f"{kpis['near_critical']} near-critical activities should be tracked weekly. "
                      "Consider adding buffer activities or increasing resource allocation.",
        })

    for bn in bottlenecks[:2]:
        if bn["score"] >= 30:
            recs.append({
                "priority": "HIGH",
                "action": f"Mitigate bottleneck: {bn['activity_code']}",
                "detail": f"\"{bn['activity_name']}\" (Score: {bn['score']}) — "
                          f"Consider breaking into sub-activities, assigning dedicated resources, "
                          f"or establishing daily progress reporting.",
            })

    if not recs:
        recs.append({
            "priority": "LOW",
            "action": "Maintain current schedule discipline",
            "detail": "Schedule is healthy. Continue regular monitoring and baseline comparisons.",
        })

    return recs


def _summarize_bottlenecks(bottlenecks):
    """One-paragraph bottleneck summary."""
    if not bottlenecks:
        return "No significant bottlenecks detected in the current schedule."

    top = bottlenecks[0]
    count = len(bottlenecks)

    summary = (
        f"**{count} bottleneck activities** identified. "
        f"The highest-risk activity is **{top['activity_code']}** "
        f"\"{top['activity_name']}\" with a score of {top['score']} "
        f"({', '.join(top['reasons'][:2])}). "
    )

    high_count = sum(1 for b in bottlenecks if b["score"] >= 35)
    if high_count > 1:
        summary += f"{high_count} activities have HIGH severity scores (≥35) and require focused attention."
    elif high_count == 1:
        summary += "One activity has HIGH severity score (≥35)."
    else:
        summary += "All bottlenecks are at moderate severity levels."

    return summary
