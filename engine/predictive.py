"""Predictive Intelligence Engine for Schedule Risk Analysis.

Implements the Descriptive → Predictive → Prescriptive analytics model
described in construction predictive intelligence best practices.

Provides:
1. Activity-level delay risk scoring with confidence levels
2. Project-level risk rating (HIGH / MEDIUM / LOW)
3. Feature importance — what's driving each risk signal
4. Prescriptive actions — what to do about high-risk items
5. Early warning system — flag activities trending toward trouble
"""

from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from db.models import (
    Activity, Baseline, BaselineActivity, Dependency, Project, Resource,
    ResourceAssignment, WBSNode,
)


# ── Risk Confidence Levels ────────────────────────────────────────────────

CONFIDENCE_HIGH = "HIGH"
CONFIDENCE_MEDIUM = "MEDIUM"
CONFIDENCE_LOW = "LOW"

# ── Risk Feature Weights ──────────────────────────────────────────────────
# These weights define how much each schedule signal contributes to the
# overall risk score. They can be tuned over time as the model learns
# from actual project outcomes (analogous to feature importance in ML).

FEATURE_WEIGHTS = {
    "critical_path": 20,        # On critical path = high impact
    "negative_float": 25,       # Already behind schedule
    "near_critical": 12,        # Float < 5 days — fragile
    "low_float_ratio": 10,      # Float / duration < 0.3
    "high_fan_out": 15,         # ≥ 3 successors — cascade risk
    "long_duration": 8,         # Duration > 20d — more uncertainty
    "no_progress": 10,          # Should have started but hasn't
    "slow_progress": 12,        # Behind expected progress rate
    "resource_overload": 14,    # Resource assigned to >2 concurrent activities
    "predecessor_delay": 18,    # Upstream activities are delayed
    "float_erosion": 16,        # Float decreased vs baseline
}


@dataclass
class RiskFeature:
    """A single risk feature contributing to an activity's score."""
    name: str
    weight: float
    value: float           # Raw signal value
    contribution: float    # weight * normalized_value
    description: str       # Human-readable explanation


@dataclass
class ActivityRisk:
    """Risk assessment for a single activity."""
    activity_id: int
    activity_code: str
    activity_name: str
    risk_score: float = 0.0           # 0-100
    confidence: str = CONFIDENCE_LOW  # HIGH, MEDIUM, LOW
    features: List[RiskFeature] = field(default_factory=list)
    prescriptive_actions: List[str] = field(default_factory=list)
    early_warning: Optional[str] = None
    is_critical: bool = False
    duration: int = 0
    total_float: Optional[int] = None
    early_start: Optional[date] = None
    early_finish: Optional[date] = None
    percent_complete: float = 0.0


@dataclass
class ProjectRisk:
    """Overall project risk assessment."""
    project_id: int
    project_name: str
    risk_rating: str = CONFIDENCE_LOW     # HIGH / MEDIUM / LOW
    risk_score: float = 0.0               # 0-100
    confidence: str = CONFIDENCE_MEDIUM
    activity_risks: List[ActivityRisk] = field(default_factory=list)
    early_warnings: List[dict] = field(default_factory=list)
    risk_summary: str = ""
    feature_importance: Dict[str, float] = field(default_factory=dict)
    prescriptive_summary: List[dict] = field(default_factory=list)
    errors: List[str] = field(default_factory=list)

    # Descriptive stats
    total_activities: int = 0
    high_risk_count: int = 0
    medium_risk_count: int = 0
    low_risk_count: int = 0
    critical_count: int = 0
    avg_float: float = 0.0


def run_predictive_analysis(
    session: Session,
    project_id: int,
    data_date: Optional[date] = None,
) -> ProjectRisk:
    """Run full predictive intelligence analysis on a project.

    Analyzes every activity for delay risk signals, computes confidence
    levels, generates prescriptive actions and early warnings.
    """
    project = session.get(Project, project_id)
    if not project:
        result = ProjectRisk(project_id=project_id, project_name="")
        result.errors.append("Project not found")
        return result

    result = ProjectRisk(project_id=project_id, project_name=project.name)

    # Load schedule data
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .order_by(Activity.activity_code)
        .all()
    )

    if not activities:
        result.errors.append("No activities found")
        return result

    data_date = data_date or project.data_date or date.today()
    result.total_activities = len(activities)

    # Load dependencies
    act_ids = {a.id for a in activities}
    dependencies = (
        session.query(Dependency)
        .filter(
            Dependency.predecessor_id.in_(act_ids),
            Dependency.successor_id.in_(act_ids),
        )
        .all()
    )

    # Build maps
    act_map = {a.id: a for a in activities}
    succ_map = defaultdict(list)  # pred_id -> [succ_id]
    pred_map = defaultdict(list)  # succ_id -> [pred_id]
    for dep in dependencies:
        succ_map[dep.predecessor_id].append(dep.successor_id)
        pred_map[dep.successor_id].append(dep.predecessor_id)

    # Load resource assignments
    assignments = (
        session.query(ResourceAssignment)
        .filter(ResourceAssignment.activity_id.in_(act_ids))
        .all()
    )
    resource_load = defaultdict(list)  # resource_id -> [(act_id, units)]
    for ra in assignments:
        resource_load[ra.resource_id].append((ra.activity_id, ra.units or 1.0))

    # Check for baseline (for float erosion detection)
    latest_baseline = (
        session.query(Baseline)
        .filter(Baseline.project_id == project_id)
        .order_by(Baseline.created_at.desc())
        .first()
    )

    baseline_data = {}
    if latest_baseline:
        bl_activities = (
            session.query(BaselineActivity)
            .filter(BaselineActivity.baseline_id == latest_baseline.id)
            .all()
        )
        for ba in bl_activities:
            baseline_data[ba.activity_id] = {
                "activity_id": ba.activity_id,
                "total_float": ba.total_float,
                "planned_start": ba.planned_start,
                "planned_finish": ba.planned_finish,
                "duration": ba.duration,
                "is_critical": ba.is_critical,
            }

    # ── Score Each Activity ───────────────────────────────────────────
    feature_totals = defaultdict(float)  # For global feature importance

    for act in activities:
        ar = _score_activity(
            act, data_date, succ_map, pred_map, act_map,
            resource_load, assignments, baseline_data,
        )
        result.activity_risks.append(ar)

        # Accumulate feature importance
        for feat in ar.features:
            feature_totals[feat.name] += feat.contribution

    # Sort by risk score descending
    result.activity_risks.sort(key=lambda r: r.risk_score, reverse=True)

    # ── Project-Level Aggregation ─────────────────────────────────────
    scores = [ar.risk_score for ar in result.activity_risks]
    result.risk_score = sum(scores) / len(scores) if scores else 0

    result.high_risk_count = sum(1 for ar in result.activity_risks if ar.confidence == CONFIDENCE_HIGH)
    result.medium_risk_count = sum(1 for ar in result.activity_risks if ar.confidence == CONFIDENCE_MEDIUM)
    result.low_risk_count = sum(1 for ar in result.activity_risks if ar.confidence == CONFIDENCE_LOW)
    result.critical_count = sum(1 for a in activities if a.is_critical)

    floats = [a.total_float for a in activities if a.total_float is not None]
    result.avg_float = sum(floats) / len(floats) if floats else 0

    # Project risk rating based on high-risk activity concentration
    high_pct = result.high_risk_count / max(1, result.total_activities) * 100
    if high_pct >= 25 or result.risk_score >= 55:
        result.risk_rating = CONFIDENCE_HIGH
    elif high_pct >= 10 or result.risk_score >= 35:
        result.risk_rating = CONFIDENCE_MEDIUM
    else:
        result.risk_rating = CONFIDENCE_LOW

    # Confidence: higher when we have more data signals
    signal_count = sum(1 for a in activities if a.early_start and a.total_float is not None)
    if signal_count >= len(activities) * 0.8:
        result.confidence = CONFIDENCE_HIGH
    elif signal_count >= len(activities) * 0.4:
        result.confidence = CONFIDENCE_MEDIUM
    else:
        result.confidence = CONFIDENCE_LOW

    # ── Feature Importance (normalized) ───────────────────────────────
    max_feat = max(feature_totals.values()) if feature_totals else 1
    result.feature_importance = {
        k: round(v / max_feat * 100, 1)
        for k, v in sorted(feature_totals.items(), key=lambda x: x[1], reverse=True)
    }

    # ── Early Warnings ────────────────────────────────────────────────
    result.early_warnings = _generate_early_warnings(result.activity_risks, data_date)

    # ── Prescriptive Summary ──────────────────────────────────────────
    result.prescriptive_summary = _generate_prescriptive_summary(result)

    # ── Narrative Summary ─────────────────────────────────────────────
    result.risk_summary = _build_risk_narrative(result, data_date)

    return result


def _score_activity(
    act: Activity,
    data_date: date,
    succ_map: dict,
    pred_map: dict,
    act_map: dict,
    resource_load: dict,
    assignments: list,
    baseline_data: dict,
) -> ActivityRisk:
    """Score a single activity across all risk features."""
    ar = ActivityRisk(
        activity_id=act.id,
        activity_code=act.activity_code,
        activity_name=act.name,
        is_critical=act.is_critical or False,
        duration=act.duration or 0,
        total_float=act.total_float,
        early_start=act.early_start,
        early_finish=act.early_finish,
        percent_complete=act.percent_complete or 0.0,
    )

    features = []
    total_score = 0

    # ── Feature 1: Critical Path ──────────────────────────────────────
    if act.is_critical:
        f = RiskFeature(
            name="critical_path",
            weight=FEATURE_WEIGHTS["critical_path"],
            value=1.0,
            contribution=FEATURE_WEIGHTS["critical_path"],
            description="Activity is on the critical path — any delay directly extends the project",
        )
        features.append(f)
        total_score += f.contribution

    # ── Feature 2: Negative Float ─────────────────────────────────────
    if act.total_float is not None and act.total_float < 0:
        severity = min(abs(act.total_float) / 20, 1.0)  # Normalize: -20d = max
        contrib = FEATURE_WEIGHTS["negative_float"] * severity
        f = RiskFeature(
            name="negative_float",
            weight=FEATURE_WEIGHTS["negative_float"],
            value=act.total_float,
            contribution=contrib,
            description=f"Negative float of {act.total_float}d — activity is already behind schedule",
        )
        features.append(f)
        total_score += contrib

    # ── Feature 3: Near-Critical (0 < float ≤ 5) ─────────────────────
    elif act.total_float is not None and 0 < act.total_float <= 5:
        severity = 1.0 - (act.total_float / 5)
        contrib = FEATURE_WEIGHTS["near_critical"] * severity
        f = RiskFeature(
            name="near_critical",
            weight=FEATURE_WEIGHTS["near_critical"],
            value=act.total_float,
            contribution=contrib,
            description=f"Near-critical with only {act.total_float}d of float — vulnerable to becoming critical",
        )
        features.append(f)
        total_score += contrib

    # ── Feature 4: Low Float-to-Duration Ratio ────────────────────────
    if act.total_float is not None and act.duration and act.duration > 0:
        ratio = act.total_float / act.duration
        if 0 < ratio < 0.3:
            severity = 1.0 - (ratio / 0.3)
            contrib = FEATURE_WEIGHTS["low_float_ratio"] * severity
            f = RiskFeature(
                name="low_float_ratio",
                weight=FEATURE_WEIGHTS["low_float_ratio"],
                value=round(ratio, 2),
                contribution=contrib,
                description=f"Float-to-duration ratio of {ratio:.1%} — very thin buffer relative to work scope",
            )
            features.append(f)
            total_score += contrib

    # ── Feature 5: High Fan-Out (Cascade Risk) ────────────────────────
    succ_count = len(succ_map.get(act.id, []))
    if succ_count >= 3:
        severity = min(succ_count / 8, 1.0)
        contrib = FEATURE_WEIGHTS["high_fan_out"] * severity
        succ_names = [
            act_map[sid].name[:30] for sid in succ_map[act.id][:5]
            if sid in act_map
        ]
        f = RiskFeature(
            name="high_fan_out",
            weight=FEATURE_WEIGHTS["high_fan_out"],
            value=succ_count,
            contribution=contrib,
            description=f"Drives {succ_count} downstream activities — delay cascades to: {', '.join(succ_names)}",
        )
        features.append(f)
        total_score += contrib

    # ── Feature 6: Long Duration ──────────────────────────────────────
    if act.duration and act.duration > 20:
        severity = min((act.duration - 20) / 40, 1.0)
        contrib = FEATURE_WEIGHTS["long_duration"] * severity
        f = RiskFeature(
            name="long_duration",
            weight=FEATURE_WEIGHTS["long_duration"],
            value=act.duration,
            contribution=contrib,
            description=f"Duration of {act.duration}d exceeds 20d threshold — higher estimation uncertainty",
        )
        features.append(f)
        total_score += contrib

    # ── Feature 7: No Progress (should have started) ──────────────────
    act_start = act.early_start or act.planned_start
    if act_start and act_start <= data_date and (act.percent_complete or 0) == 0 and act.status != "Complete":
        days_overdue = (data_date - act_start).days
        if days_overdue > 0:
            severity = min(days_overdue / 14, 1.0)
            contrib = FEATURE_WEIGHTS["no_progress"] * severity
            f = RiskFeature(
                name="no_progress",
                weight=FEATURE_WEIGHTS["no_progress"],
                value=days_overdue,
                contribution=contrib,
                description=f"Should have started {days_overdue}d ago but shows 0% progress",
            )
            features.append(f)
            total_score += contrib

    # ── Feature 8: Slow Progress ──────────────────────────────────────
    if act_start and act.duration and act.duration > 0 and act.status == "In Progress":
        elapsed = (data_date - act_start).days
        expected_pct = min(elapsed / act.duration * 100, 100)
        actual_pct = act.percent_complete or 0
        gap = expected_pct - actual_pct

        if gap > 15:  # More than 15% behind expected
            severity = min(gap / 50, 1.0)
            contrib = FEATURE_WEIGHTS["slow_progress"] * severity
            f = RiskFeature(
                name="slow_progress",
                weight=FEATURE_WEIGHTS["slow_progress"],
                value=round(gap, 1),
                contribution=contrib,
                description=f"Progress is {gap:.0f}% behind expected ({actual_pct:.0f}% actual vs {expected_pct:.0f}% expected)",
            )
            features.append(f)
            total_score += contrib

    # ── Feature 9: Resource Overload ──────────────────────────────────
    act_resources = [ra for ra in assignments if ra.activity_id == act.id]
    for ra in act_resources:
        concurrent = len(resource_load.get(ra.resource_id, []))
        if concurrent > 2:
            severity = min((concurrent - 2) / 4, 1.0)
            contrib = FEATURE_WEIGHTS["resource_overload"] * severity
            f = RiskFeature(
                name="resource_overload",
                weight=FEATURE_WEIGHTS["resource_overload"],
                value=concurrent,
                contribution=contrib,
                description=f"Assigned resource is shared across {concurrent} activities simultaneously",
            )
            features.append(f)
            total_score += contrib
            break  # Count once per activity

    # ── Feature 10: Predecessor Delay ─────────────────────────────────
    pred_ids = pred_map.get(act.id, [])
    delayed_preds = []
    for pid in pred_ids:
        pred_act = act_map.get(pid)
        if pred_act and pred_act.total_float is not None and pred_act.total_float < 0:
            delayed_preds.append(pred_act)

    if delayed_preds:
        max_delay = max(abs(p.total_float) for p in delayed_preds)
        severity = min(max_delay / 15, 1.0)
        contrib = FEATURE_WEIGHTS["predecessor_delay"] * severity
        names = [f"{p.activity_code} ({p.total_float}d)" for p in delayed_preds[:3]]
        f = RiskFeature(
            name="predecessor_delay",
            weight=FEATURE_WEIGHTS["predecessor_delay"],
            value=len(delayed_preds),
            contribution=contrib,
            description=f"Upstream delays detected: {', '.join(names)}",
        )
        features.append(f)
        total_score += contrib

    # ── Feature 11: Float Erosion (vs Baseline) ───────────────────────
    bl_item = baseline_data.get(act.id)
    if bl_item and act.total_float is not None:
        bl_float = bl_item.get("total_float")
        if bl_float is not None:
            erosion = bl_float - act.total_float
            if erosion > 3:
                severity = min(erosion / 20, 1.0)
                contrib = FEATURE_WEIGHTS["float_erosion"] * severity
                f = RiskFeature(
                    name="float_erosion",
                    weight=FEATURE_WEIGHTS["float_erosion"],
                    value=erosion,
                    contribution=contrib,
                    description=f"Float has eroded by {erosion}d since baseline ({bl_float}d → {act.total_float}d)",
                )
                features.append(f)
                total_score += contrib

    # ── Compute Final Score & Confidence ──────────────────────────────
    max_possible = sum(FEATURE_WEIGHTS.values())
    ar.risk_score = round(min(total_score / max_possible * 100, 100), 1)
    ar.features = sorted(features, key=lambda f: f.contribution, reverse=True)

    if ar.risk_score >= 50:
        ar.confidence = CONFIDENCE_HIGH
    elif ar.risk_score >= 25:
        ar.confidence = CONFIDENCE_MEDIUM
    else:
        ar.confidence = CONFIDENCE_LOW

    # ── Prescriptive Actions ──────────────────────────────────────────
    ar.prescriptive_actions = _generate_activity_actions(ar, features)

    # ── Early Warning ─────────────────────────────────────────────────
    ar.early_warning = _generate_activity_warning(ar, features)

    return ar


def _generate_activity_actions(ar: ActivityRisk, features: List[RiskFeature]) -> List[str]:
    """Generate prescriptive actions based on detected risk features."""
    actions = []
    feature_names = {f.name for f in features}

    if "negative_float" in feature_names:
        actions.append("URGENT: Schedule recovery plan needed — consider crashing or fast-tracking this activity")

    if "no_progress" in feature_names:
        actions.append("Verify activity start date with field team — update actual start or reschedule")

    if "slow_progress" in feature_names:
        actions.append("Increase resource allocation or extend work hours to recover lost progress")

    if "predecessor_delay" in feature_names:
        actions.append("Coordinate with upstream activity teams to expedite completion and minimize cascade")

    if "high_fan_out" in feature_names:
        actions.append("Prioritize this activity — delays will cascade to multiple downstream work packages")

    if "resource_overload" in feature_names:
        actions.append("Review resource assignments — consider splitting work or adding dedicated resources")

    if "float_erosion" in feature_names:
        actions.append("Float is declining — investigate root cause and prevent further erosion")

    if "near_critical" in feature_names:
        actions.append("Monitor closely — minimal float remaining before this becomes critical")

    if "critical_path" in feature_names and "negative_float" not in feature_names:
        actions.append("Maintain daily oversight — any delay directly extends the project finish")

    if "long_duration" in feature_names:
        actions.append("Consider breaking into smaller work packages to reduce estimation uncertainty")

    if not actions:
        actions.append("Continue monitoring — no immediate intervention required")

    return actions


def _generate_activity_warning(ar: ActivityRisk, features: List[RiskFeature]) -> Optional[str]:
    """Generate an early warning message if applicable."""
    feature_names = {f.name for f in features}

    if "negative_float" in feature_names:
        return f"CRITICAL: Activity is {abs(ar.total_float)}d behind schedule with negative float"

    if "no_progress" in feature_names:
        no_prog = next((f for f in features if f.name == "no_progress"), None)
        if no_prog:
            return f"WARNING: Activity was due to start {int(no_prog.value)}d ago — no progress recorded"

    if "slow_progress" in feature_names and ar.is_critical:
        slow = next((f for f in features if f.name == "slow_progress"), None)
        if slow:
            return f"WARNING: Critical activity is {slow.value:.0f}% behind expected progress"

    if "float_erosion" in feature_names:
        erosion = next((f for f in features if f.name == "float_erosion"), None)
        if erosion:
            return f"CAUTION: Float has eroded by {int(erosion.value)} days since baseline"

    if "predecessor_delay" in feature_names and ar.is_critical:
        return "CAUTION: Upstream delays detected — this critical activity is at risk"

    return None


def _generate_early_warnings(activity_risks: List[ActivityRisk], data_date: date) -> List[dict]:
    """Generate project-level early warnings from activity risks."""
    warnings = []

    for ar in activity_risks:
        if ar.early_warning:
            severity = "CRITICAL" if "CRITICAL" in ar.early_warning else (
                "WARNING" if "WARNING" in ar.early_warning else "CAUTION"
            )
            warnings.append({
                "severity": severity,
                "activity_code": ar.activity_code,
                "activity_name": ar.activity_name,
                "message": ar.early_warning,
                "risk_score": ar.risk_score,
                "confidence": ar.confidence,
                "action_count": len(ar.prescriptive_actions),
            })

    # Sort: CRITICAL first, then WARNING, then CAUTION
    severity_order = {"CRITICAL": 0, "WARNING": 1, "CAUTION": 2}
    warnings.sort(key=lambda w: (severity_order.get(w["severity"], 3), -w["risk_score"]))

    return warnings


def _generate_prescriptive_summary(result: ProjectRisk) -> List[dict]:
    """Generate project-level prescriptive action summary."""
    # Count action frequency across all high/medium risk activities
    action_freq = defaultdict(int)
    for ar in result.activity_risks:
        if ar.confidence in (CONFIDENCE_HIGH, CONFIDENCE_MEDIUM):
            for action in ar.prescriptive_actions:
                action_freq[action] += 1

    # Build prioritized summary
    summary = []
    for action, count in sorted(action_freq.items(), key=lambda x: x[1], reverse=True):
        if count >= 2 or "URGENT" in action:
            priority = "CRITICAL" if "URGENT" in action else (
                "HIGH" if count >= 5 else "MEDIUM"
            )
            summary.append({
                "action": action,
                "affected_count": count,
                "priority": priority,
            })

    return summary[:10]


def _build_risk_narrative(result: ProjectRisk, data_date: date) -> str:
    """Build a narrative summary of the predictive analysis."""
    parts = []

    # Opening
    rating_colors = {CONFIDENCE_HIGH: "elevated", CONFIDENCE_MEDIUM: "moderate", CONFIDENCE_LOW: "healthy"}
    parts.append(
        f"**Predictive Risk Assessment** — As of {data_date}, the project "
        f"**{result.project_name}** has an overall risk rating of **{result.risk_rating}** "
        f"({rating_colors.get(result.risk_rating, 'unknown')} risk level) "
        f"with **{result.confidence}** model confidence."
    )

    # Key stats
    parts.append(
        f"Of {result.total_activities} activities analyzed, "
        f"**{result.high_risk_count}** are flagged as high risk, "
        f"**{result.medium_risk_count}** as medium risk, and "
        f"**{result.low_risk_count}** as low risk. "
        f"Average schedule float is **{result.avg_float:.1f} days**."
    )

    # Top risks
    top_risks = [ar for ar in result.activity_risks if ar.confidence == CONFIDENCE_HIGH][:5]
    if top_risks:
        risk_lines = [
            f"  - **{ar.activity_code}** {ar.activity_name} — "
            f"Score: {ar.risk_score:.0f}, "
            f"Primary driver: {ar.features[0].name.replace('_', ' ').title() if ar.features else 'N/A'}"
            for ar in top_risks
        ]
        parts.append("**Top Risk Activities:**\n" + "\n".join(risk_lines))

    # Feature importance insight
    if result.feature_importance:
        top_features = list(result.feature_importance.items())[:3]
        feature_str = ", ".join(
            f"**{name.replace('_', ' ').title()}** ({pct:.0f}%)"
            for name, pct in top_features
        )
        parts.append(
            f"**Dominant Risk Drivers:** The most significant contributors to risk "
            f"across the project are {feature_str}."
        )

    # Early warnings count
    crit_warnings = sum(1 for w in result.early_warnings if w["severity"] == "CRITICAL")
    warn_warnings = sum(1 for w in result.early_warnings if w["severity"] == "WARNING")
    if crit_warnings or warn_warnings:
        parts.append(
            f"**Early Warning Summary:** {crit_warnings} critical alerts and "
            f"{warn_warnings} warnings detected. Immediate attention recommended "
            f"for critical items."
        )

    return "\n\n".join(parts)
