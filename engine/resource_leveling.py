"""Resource leveling — serial priority-based algorithm.

Industry-standard approach (same concept as Primavera P6 / MS Project):
1. Walk the timeline day-by-day
2. On each overallocated day, identify contributing non-critical activities
3. Delay the most-flexible activity (highest total float) by shifting its
   start date forward, consuming float but NOT extending the project finish
4. After shifting, recompute daily loads and repeat until resolved or
   all float is consumed

Also provides overallocation detection and daily resource loading queries
used by the Resources page.
"""

from collections import defaultdict
from datetime import date, timedelta
from typing import Dict, List, Optional, Set, Tuple

from sqlalchemy.orm import Session

from db.models import Activity, Dependency, Resource, ResourceAssignment, WBSNode


# ── Data Structures ──────────────────────────────────────────────────────

class LevelingResult:
    """Result of resource leveling."""

    def __init__(self):
        self.shifts: List[dict] = []
        self.before_overallocations: int = 0
        self.after_overallocations: int = 0
        self.before_peak: Dict[str, float] = {}   # resource_name -> peak
        self.after_peak: Dict[str, float] = {}
        self.project_finish_before: Optional[date] = None
        self.project_finish_after: Optional[date] = None
        self.activities_shifted: int = 0
        self.total_shift_days: int = 0
        self.errors: List[str] = []


class DailyLoad:
    """Efficient daily resource load tracker using dict-of-dicts."""

    def __init__(self):
        # resource_id -> {date -> total_units}
        self._load: Dict[int, Dict[date, float]] = defaultdict(lambda: defaultdict(float))
        # activity_id -> [(resource_id, units)]  — for fast lookup
        self._act_resources: Dict[int, List[Tuple[int, float]]] = defaultdict(list)

    def add_activity(self, act_id: int, start: date, finish: date,
                     resource_id: int, units: float):
        """Register an activity's resource load across its date range."""
        self._act_resources[act_id].append((resource_id, units))
        d = start
        while d <= finish:
            if d.weekday() < 5:  # Mon-Fri only
                self._load[resource_id][d] += units
            d += timedelta(days=1)

    def remove_activity(self, act_id: int, start: date, finish: date):
        """Remove an activity's load (before re-adding with shifted dates)."""
        for resource_id, units in self._act_resources.get(act_id, []):
            d = start
            while d <= finish:
                if d.weekday() < 5:
                    self._load[resource_id][d] -= units
                    # Clean up near-zero values from float arithmetic
                    if abs(self._load[resource_id][d]) < 0.001:
                        del self._load[resource_id][d]
                d += timedelta(days=1)

    def get_load(self, resource_id: int, d: date) -> float:
        return self._load[resource_id].get(d, 0.0)

    def get_peak(self, resource_id: int) -> float:
        loads = self._load.get(resource_id, {})
        return max(loads.values()) if loads else 0.0

    def count_overallocations(self, res_map: Dict[int, float]) -> int:
        """Count total resource-days where allocation > capacity."""
        count = 0
        for res_id, daily in self._load.items():
            cap = res_map.get(res_id, float('inf'))
            for d, units in daily.items():
                if units > cap + 0.001:  # tolerance for float math
                    count += 1
        return count

    def get_overallocated_days(self, resource_id: int, capacity: float) -> List[date]:
        """Get sorted list of days where resource is overallocated."""
        daily = self._load.get(resource_id, {})
        return sorted(d for d, units in daily.items() if units > capacity + 0.001)


# ── Main Leveling Algorithm ──────────────────────────────────────────────

def run_resource_leveling(
    session: Session,
    project_id: int,
    max_shift_days: int = 0,
    apply_shifts: bool = False,
) -> LevelingResult:
    """Level resources using serial priority-based algorithm.

    Strategy:
        For each resource with overallocations, iterate day-by-day.
        On each overallocated day, find non-critical activities contributing
        to the overload. Shift the most-flexible one (highest float) forward
        by the minimum number of days needed, up to its available float.

    Args:
        session: Database session
        project_id: Project to level
        max_shift_days: Max days to shift any single activity (0 = use total float)
        apply_shifts: If True, update activity dates in the database
    """
    result = LevelingResult()

    # ── Load Data ────────────────────────────────────────────────────
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .filter(Activity.status != "Complete")
        .all()
    )
    if not activities:
        result.errors.append("No activities found")
        return result

    resources = session.query(Resource).filter(Resource.project_id == project_id).all()
    if not resources:
        result.errors.append("No resources — leveling requires resource assignments")
        return result

    act_ids = {a.id for a in activities}
    assignments = (
        session.query(ResourceAssignment)
        .filter(ResourceAssignment.activity_id.in_(act_ids))
        .all()
    )
    if not assignments:
        result.errors.append("No resource assignments found")
        return result

    # Build lookups
    act_map = {a.id: a for a in activities}
    res_map = {r.id: r for r in resources}
    capacity_map = {r.id: r.max_units for r in resources}  # res_id -> max_units

    # Group assignments by activity
    act_assignments: Dict[int, List[ResourceAssignment]] = defaultdict(list)
    for ra in assignments:
        act_assignments[ra.activity_id].append(ra)

    # Build dependency graph for constraint checking
    all_deps = (
        session.query(Dependency)
        .filter(
            Dependency.predecessor_id.in_(act_ids),
            Dependency.successor_id.in_(act_ids),
        )
        .all()
    )
    # successor_starts[pred_id] = earliest start of any successor
    successor_starts: Dict[int, date] = {}
    for dep in all_deps:
        succ = act_map.get(dep.successor_id)
        if succ:
            succ_start = succ.early_start or succ.planned_start
            if succ_start:
                if dep.predecessor_id not in successor_starts:
                    successor_starts[dep.predecessor_id] = succ_start
                else:
                    successor_starts[dep.predecessor_id] = min(
                        successor_starts[dep.predecessor_id], succ_start
                    )

    # ── Compute Current State ────────────────────────────────────────
    # Working copies of activity dates (so we don't mutate ORM objects yet)
    act_starts: Dict[int, date] = {}
    act_finishes: Dict[int, date] = {}

    for a in activities:
        s = a.early_start or a.planned_start
        f = a.early_finish or a.planned_finish
        if s and f:
            act_starts[a.id] = s
            act_finishes[a.id] = f

    # Project finish before leveling
    if act_finishes:
        result.project_finish_before = max(act_finishes.values())

    # Build initial daily load
    load = DailyLoad()
    for a_id, ras in act_assignments.items():
        s = act_starts.get(a_id)
        f = act_finishes.get(a_id)
        if not s or not f:
            continue
        for ra in ras:
            load.add_activity(a_id, s, f, ra.resource_id, ra.units or 1.0)

    # Record "before" stats
    result.before_overallocations = load.count_overallocations(capacity_map)
    for r in resources:
        peak = load.get_peak(r.id)
        if peak > 0:
            result.before_peak[r.name] = round(peak, 2)

    if result.before_overallocations == 0:
        result.after_overallocations = 0
        result.after_peak = dict(result.before_peak)
        result.project_finish_after = result.project_finish_before
        return result

    # ── Leveling Loop ────────────────────────────────────────────────
    # Priority-based serial leveling:
    # For each resource, find overallocated days and shift contributing
    # non-critical activities forward by enough days to clear the conflict.
    shifts_made: Dict[int, int] = {}  # activity_id -> total days shifted
    # Track activities we've already tried and failed to shift for a resource
    stuck_acts: Set[Tuple[int, int]] = set()  # (resource_id, activity_id)

    for res in resources:
        cap = res.max_units
        if cap is None or cap <= 0:
            continue

        # Iterate until resolved or stuck (safety limit = 2000 iterations)
        for iteration in range(2000):
            overalloc_days = load.get_overallocated_days(res.id, cap)
            if not overalloc_days:
                break

            # Process the earliest overallocated day
            target_day = overalloc_days[0]
            current_load = load.get_load(res.id, target_day)
            excess = current_load - cap

            # Find non-critical activities active on this day for this resource
            candidates = []
            for ra in assignments:
                if ra.resource_id != res.id:
                    continue
                if (res.id, ra.activity_id) in stuck_acts:
                    continue
                act = act_map.get(ra.activity_id)
                if not act or act.is_critical:
                    continue
                tf = act.total_float
                if tf is None or tf <= 0:
                    continue

                a_start = act_starts.get(ra.activity_id)
                a_finish = act_finishes.get(ra.activity_id)
                if not a_start or not a_finish:
                    continue
                if a_start <= target_day <= a_finish:
                    already_shifted = shifts_made.get(ra.activity_id, 0)
                    max_allowed = tf if max_shift_days == 0 else min(tf, max_shift_days)
                    remaining = max_allowed - already_shifted
                    if remaining > 0:
                        candidates.append((ra.activity_id, ra.units or 1.0, remaining, tf))

            if not candidates:
                # Mark all overallocated days for this resource as unresolvable
                break

            # Sort: prefer activity whose units best cover the excess,
            # tie-break by highest float (most flexible)
            candidates.sort(key=lambda x: (-min(x[1], excess), -x[3]))

            shifted_any = False
            for act_id, units, remaining, tf in candidates:
                old_start = act_starts[act_id]
                old_finish = act_finishes[act_id]

                # Calculate ideal shift: move activity past the overallocated period
                # Find how many consecutive overallocated days from target_day
                consecutive = 0
                check_day = target_day
                while check_day <= old_finish and consecutive < remaining:
                    if check_day.weekday() < 5:
                        if load.get_load(res.id, check_day) > cap + 0.001:
                            consecutive += 1
                        else:
                            break
                    check_day += timedelta(days=1)

                # Shift by enough to clear the consecutive block (at least 1)
                shift = max(1, consecutive)

                # Check successor constraint
                succ_start = successor_starts.get(act_id)
                if succ_start:
                    max_by_succ = _working_days_between(old_finish, succ_start) - 1
                    if max_by_succ <= 0:
                        stuck_acts.add((res.id, act_id))
                        continue
                    shift = min(shift, max_by_succ)

                shift = min(shift, remaining)
                if shift <= 0:
                    stuck_acts.add((res.id, act_id))
                    continue

                # Apply the shift
                new_start = _add_calendar_days(old_start, shift)
                new_finish = _add_calendar_days(old_finish, shift)

                # Remove old load, update dates, add new load
                load.remove_activity(act_id, old_start, old_finish)
                act_starts[act_id] = new_start
                act_finishes[act_id] = new_finish
                for ra in act_assignments.get(act_id, []):
                    load.add_activity(act_id, new_start, new_finish,
                                      ra.resource_id, ra.units or 1.0)

                shifts_made[act_id] = shifts_made.get(act_id, 0) + shift
                shifted_any = True
                break  # Re-evaluate from scratch after each shift

            if not shifted_any:
                break  # All candidates exhausted for this resource

    # ── Compile Results ──────────────────────────────────────────────
    for act_id, total_shift in shifts_made.items():
        if total_shift > 0:
            act = act_map[act_id]
            result.shifts.append({
                "activity_id": act_id,
                "activity_code": act.activity_code,
                "activity_name": act.name,
                "shift_days": total_shift,
                "available_float": act.total_float,
                "original_start": str(act.early_start or act.planned_start),
                "new_start": str(act_starts[act_id]),
                "original_finish": str(act.early_finish or act.planned_finish),
                "new_finish": str(act_finishes[act_id]),
                "reason": f"Resolve overallocation",
            })

    result.shifts.sort(key=lambda s: s["shift_days"], reverse=True)
    result.activities_shifted = len(result.shifts)
    result.total_shift_days = sum(s["shift_days"] for s in result.shifts)

    # Compute "after" stats from the modified load
    result.after_overallocations = load.count_overallocations(capacity_map)
    for r in resources:
        peak = load.get_peak(r.id)
        if peak > 0:
            result.after_peak[r.name] = round(peak, 2)

    # Project finish: leveling within float shouldn't extend, but verify
    if act_finishes:
        result.project_finish_after = max(act_finishes.values())
    else:
        result.project_finish_after = result.project_finish_before

    # ── Optionally Apply to Database ─────────────────────────────────
    if apply_shifts and result.shifts:
        for shift_info in result.shifts:
            act = act_map[shift_info["activity_id"]]
            act_id = shift_info["activity_id"]
            # Update early start/finish with shifted dates
            act.early_start = act_starts[act_id]
            act.early_finish = act_finishes[act_id]
            # Consume float
            if act.total_float is not None:
                act.total_float = max(0, act.total_float - shift_info["shift_days"])
        session.commit()

    return result


# ── Detection & Loading (used by Resources page) ────────────────────────

def detect_overallocations(
    session: Session,
    project_id: int,
) -> List[dict]:
    """Detect resource overallocations across the project schedule.

    Returns list of dicts with keys:
        resource_id, resource_name, date, allocated_units, max_units, overallocation
    """
    resources = session.query(Resource).filter(Resource.project_id == project_id).all()
    res_map = {r.id: r for r in resources}

    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .filter(Activity.status != "Complete")
        .all()
    )

    # Build daily resource loading
    daily_load: Dict[int, Dict[date, float]] = defaultdict(lambda: defaultdict(float))

    for act in activities:
        start = act.early_start or act.planned_start
        finish = act.early_finish or act.planned_finish
        if not start or not finish:
            continue

        for assignment in act.resource_assignments:
            current = start
            while current <= finish:
                if current.weekday() < 5:  # Mon-Fri
                    daily_load[assignment.resource_id][current] += assignment.units
                current += timedelta(days=1)

    # Find overallocations
    overallocations = []
    for res_id, date_loads in daily_load.items():
        res = res_map.get(res_id)
        if not res:
            continue
        for d, units in sorted(date_loads.items()):
            if units > res.max_units + 0.001:
                overallocations.append({
                    "resource_id": res_id,
                    "resource_name": res.name,
                    "date": d,
                    "allocated_units": round(units, 2),
                    "max_units": res.max_units,
                    "overallocation": round(units - res.max_units, 2),
                })

    return overallocations


def get_resource_loading(
    session: Session,
    project_id: int,
    start_date: date,
    end_date: date,
) -> List[dict]:
    """Get daily resource loading data for histogram display.

    Returns list of dicts with keys: date, resource_name, units
    """
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )

    loading = []
    for act in activities:
        act_start = act.early_start or act.planned_start
        act_finish = act.early_finish or act.planned_finish
        if not act_start or not act_finish:
            continue

        for assignment in act.resource_assignments:
            current = max(act_start, start_date)
            end = min(act_finish, end_date)
            while current <= end:
                if current.weekday() < 5:
                    loading.append({
                        "date": current,
                        "resource_name": assignment.resource.name if assignment.resource else f"Resource {assignment.resource_id}",
                        "units": assignment.units,
                    })
                current += timedelta(days=1)

    return loading


# ── Helpers ──────────────────────────────────────────────────────────────

def _add_calendar_days(d: date, days: int) -> date:
    """Add working days, skipping weekends."""
    added = 0
    result = d
    while added < days:
        result += timedelta(days=1)
        if result.weekday() < 5:
            added += 1
    return result


def _working_days_between(start: date, end: date) -> int:
    """Count working days between two dates (exclusive of start, inclusive of end)."""
    if end <= start:
        return 0
    count = 0
    d = start + timedelta(days=1)
    while d <= end:
        if d.weekday() < 5:
            count += 1
        d += timedelta(days=1)
    return count
