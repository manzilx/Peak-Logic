"""Schedule Auto-Optimization Engine.

Provides:
1. Resource Leveling — re-exported from engine.resource_leveling
2. What-If Scenarios — compare schedule impact of duration/resource changes
3. Crash Analysis — find cheapest way to compress the critical path
"""

from collections import defaultdict
from datetime import date, timedelta
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from db.models import (
    Activity, Dependency, Project, Resource, ResourceAssignment, WBSNode,
)
from engine.scheduler import CalendarCache, schedule_add_days

# Re-export the real leveling engine
from engine.resource_leveling import (
    run_resource_leveling,
    LevelingResult,
)


class WhatIfResult:
    """Result of a what-if scenario analysis."""

    def __init__(self):
        self.scenario_name: str = ""
        self.changes: List[dict] = []  # Description of changes made
        self.original_finish: Optional[date] = None
        self.new_finish: Optional[date] = None
        self.finish_delta_days: int = 0
        self.critical_path_changed: bool = False
        self.new_critical_count: int = 0
        self.affected_activities: List[dict] = []  # Activities whose dates changed
        self.errors: List[str] = []


class CrashOption:
    """A single crashing opportunity."""

    def __init__(self):
        self.activity_id: int = 0
        self.activity_code: str = ""
        self.activity_name: str = ""
        self.current_duration: int = 0
        self.crashed_duration: int = 0
        self.days_saved: int = 0
        self.cost_per_day: float = 0.0
        self.total_crash_cost: float = 0.0
        self.is_critical: bool = False
        self.successors: int = 0



def run_what_if(
    session: Session,
    project_id: int,
    duration_changes: Optional[Dict[int, int]] = None,
    delay_activity_id: Optional[int] = None,
    delay_days: int = 0,
) -> WhatIfResult:
    """Run a what-if scenario analysis.

    Args:
        session: Database session
        project_id: Project to analyze
        duration_changes: {activity_id: new_duration} overrides
        delay_activity_id: Activity to delay
        delay_days: Days to delay the activity
    """
    result = WhatIfResult()

    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )

    if not activities:
        result.errors.append("No activities found")
        return result

    act_ids = {a.id for a in activities}
    dependencies = (
        session.query(Dependency)
        .filter(
            Dependency.predecessor_id.in_(act_ids),
            Dependency.successor_id.in_(act_ids),
        )
        .all()
    )

    act_map = {a.id: a for a in activities}

    # Current project finish
    result.original_finish = max(
        (a.early_finish or a.planned_finish or date(2020, 1, 1) for a in activities),
        default=date(2020, 1, 1),
    )

    # Build modified durations
    modified_durations = {a.id: a.duration or 0 for a in activities}

    if duration_changes:
        for aid, new_dur in duration_changes.items():
            if aid in modified_durations:
                old = modified_durations[aid]
                modified_durations[aid] = new_dur
                result.changes.append({
                    "type": "duration",
                    "activity_id": aid,
                    "code": act_map[aid].activity_code,
                    "name": act_map[aid].name,
                    "old_value": f"{old}d",
                    "new_value": f"{new_dur}d",
                })

    if delay_activity_id and delay_days > 0 and delay_activity_id in modified_durations:
        act = act_map[delay_activity_id]
        old = modified_durations[delay_activity_id]
        modified_durations[delay_activity_id] = old + delay_days
        result.changes.append({
            "type": "delay",
            "activity_id": delay_activity_id,
            "code": act.activity_code,
            "name": act.name,
            "old_value": f"{old}d",
            "new_value": f"{old + delay_days}d (+{delay_days}d delay)",
        })

    # ── Simplified Forward Pass with Modified Durations ───────────────
    import networkx as nx
    G = nx.DiGraph()
    for a in activities:
        G.add_node(a.id)
    for dep in dependencies:
        G.add_edge(dep.predecessor_id, dep.successor_id)

    try:
        topo_order = list(nx.topological_sort(G))
    except nx.NetworkXUnfeasible:
        result.errors.append("Circular dependency")
        return result

    pred_map = defaultdict(list)
    for dep in dependencies:
        pred_map[dep.successor_id].append(
            (dep.predecessor_id, dep.dependency_type, dep.lag or 0)
        )

    project_start = min(
        (a.planned_start or a.early_start or date(2020, 1, 1) for a in activities),
        default=date(2020, 1, 1),
    )

    # Forward pass with working-day arithmetic
    es = {}
    ef = {}

    for a_id in topo_order:
        dur = modified_durations.get(a_id, 0)

        candidates = []
        for pred_id, dep_type, lag in pred_map.get(a_id, []):
            p_ef = ef.get(pred_id, 0)
            p_es = es.get(pred_id, 0)

            if dep_type == "FS":
                candidates.append(p_ef + lag + 1)
            elif dep_type == "SS":
                candidates.append(p_es + lag)
            elif dep_type == "FF":
                constrained_ef = p_ef + lag
                candidates.append(constrained_ef - dur + 1 if dur > 0 else constrained_ef)
            elif dep_type == "SF":
                constrained_ef = p_es + lag
                candidates.append(constrained_ef - dur + 1 if dur > 0 else constrained_ef)

        es[a_id] = max(candidates) if candidates else 0
        ef[a_id] = es[a_id] + max(0, dur - 1) if dur > 0 else es[a_id]

    new_finish_day = max(ef.values()) if ef else 0
    original_finish_day = max(
        (ef_orig for ef_orig in [
            (a.early_finish - project_start).days if a.early_finish else 0
            for a in activities
        ]),
        default=0,
    )

    # Convert to date
    cal_cache = CalendarCache(session)
    default_cal = activities[0].calendar_id if activities else None

    if new_finish_day > 0:
        result.new_finish = schedule_add_days(project_start, new_finish_day, default_cal, cal_cache)
    else:
        result.new_finish = result.original_finish

    result.finish_delta_days = (result.new_finish - result.original_finish).days if result.new_finish and result.original_finish else 0

    # Backward pass to find new critical path
    ls = {}
    lf = {}
    for a_id in reversed(topo_order):
        lf[a_id] = new_finish_day
        for a_id_s, preds in pred_map.items():
            for pred_id, dep_type, lag in preds:
                if pred_id == a_id:
                    s_ls = ls.get(a_id_s, new_finish_day)
                    if dep_type == "FS":
                        lf[a_id] = min(lf[a_id], s_ls - lag - 1)
                    elif dep_type == "SS":
                        dur = modified_durations.get(a_id, 0)
                        lf[a_id] = min(lf[a_id], s_ls - lag + dur - 1 if dur > 0 else s_ls - lag)

        dur = modified_durations.get(a_id, 0)
        ls[a_id] = lf[a_id] - max(0, dur - 1) if dur > 0 else lf[a_id]

    new_critical = [a_id for a_id in topo_order if ls[a_id] - es.get(a_id, 0) <= 0]
    old_critical = {a.id for a in activities if a.is_critical}

    result.new_critical_count = len(new_critical)
    result.critical_path_changed = set(new_critical) != old_critical

    # Track affected activities
    for a_id in topo_order:
        act = act_map[a_id]
        old_ef = act.early_finish
        if old_ef and result.new_finish:
            new_ef_approx = schedule_add_days(project_start, ef[a_id], default_cal, cal_cache) if ef[a_id] > 0 else project_start
            delta = (new_ef_approx - old_ef).days if new_ef_approx else 0
            if abs(delta) > 0:
                result.affected_activities.append({
                    "code": act.activity_code,
                    "name": act.name,
                    "original_finish": str(old_ef),
                    "new_finish": str(new_ef_approx),
                    "delta_days": delta,
                    "is_critical": a_id in new_critical,
                })

    result.affected_activities.sort(key=lambda x: abs(x["delta_days"]), reverse=True)

    return result


def get_crash_options(
    session: Session,
    project_id: int,
    max_crash_pct: float = 0.3,
) -> List[CrashOption]:
    """Identify critical path activities that can be crashed (compressed).

    Args:
        max_crash_pct: Maximum percentage of duration that can be crashed (0.3 = 30%)

    Returns list of CrashOption sorted by cost-effectiveness (cheapest per day first).
    """
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id, Activity.is_critical == True)
        .all()
    )

    act_ids = {a.id for a in activities}
    deps = session.query(Dependency).filter(Dependency.predecessor_id.in_(act_ids)).all()
    succ_count = defaultdict(int)
    for d in deps:
        succ_count[d.predecessor_id] += 1

    # Load resource costs
    assignments = (
        session.query(ResourceAssignment)
        .filter(ResourceAssignment.activity_id.in_(act_ids))
        .all()
    )

    act_costs = defaultdict(float)
    for ra in assignments:
        act_costs[ra.activity_id] += ra.cost or 0

    options = []
    for act in activities:
        if not act.duration or act.duration < 5:
            continue

        opt = CrashOption()
        opt.activity_id = act.id
        opt.activity_code = act.activity_code
        opt.activity_name = act.name
        opt.current_duration = act.duration
        opt.is_critical = True
        opt.successors = succ_count.get(act.id, 0)

        # Crashable amount
        max_crash = max(1, int(act.duration * max_crash_pct))
        opt.crashed_duration = act.duration - max_crash
        opt.days_saved = max_crash

        # Cost estimate (if resources loaded, use daily rate * crash days)
        daily_cost = act_costs.get(act.id, 0)
        if daily_cost > 0 and act.duration > 0:
            normal_daily = daily_cost / act.duration
            # Crashing typically costs 1.5-2x normal rate
            opt.cost_per_day = normal_daily * 1.75
        else:
            # Estimate based on duration (longer = more complex = costlier to crash)
            opt.cost_per_day = act.duration * 100  # Placeholder

        opt.total_crash_cost = opt.cost_per_day * opt.days_saved
        options.append(opt)

    # Sort by cost per day saved (cheapest first — most cost-effective)
    options.sort(key=lambda o: o.cost_per_day)
    return options


