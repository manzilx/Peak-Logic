"""Shared CPM calculation for stored schedules and in-memory TIA snapshots."""

from __future__ import annotations

from datetime import date, datetime, timedelta

import networkx as nx


_DAY = timedelta(days=1)
_CalendarId = str | tuple[str, str] | None


def _as_date(value: date | str | None) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, str):
        return date.fromisoformat(value)
    return value


class InMemoryCalCache:
    """Use the project default calendar, falling back to Monday through Friday."""

    def __init__(self, calendars: list[dict]):
        self._cache: dict[_CalendarId, tuple[set[int], set[date], set[date]]] = {}
        self._default = (set(range(5)), set(), set())
        default_id = None
        for cal in calendars:
            mask = cal.get("workDays")
            mask = 31 if mask is None else mask
            if not isinstance(mask, int) or not 1 <= mask <= 127:
                raise ValueError(f"Calendar {cal['id']} has an invalid workDays mask")
            work_days = {day for day in range(7) if mask & (1 << day)}
            holidays, extra_work = set(), set()
            for exc in cal.get("exceptions", []):
                exc_date = _as_date(exc["date"])
                (extra_work if exc.get("isWorking", False) else holidays).add(exc_date)
            self._cache[cal["id"]] = (work_days, holidays, extra_work)
            if cal.get("isDefault") and (default_id is None or cal["id"] < default_id):
                default_id = cal["id"]
                self._default = self._cache[cal["id"]]

    def with_suspensions(
        self, key: str, cal_id: _CalendarId, intervals: list[tuple[date, date]]
    ) -> _CalendarId:
        work_days, holidays, extra_work = self.get(cal_id)
        suspended = set()
        for start, end in intervals:
            start, end = _as_date(start), _as_date(end)
            if start > end:
                raise ValueError(f"Activity {key} has an invalid suspension interval")
            suspended.update(
                start + timedelta(days=offset) for offset in range((end - start).days + 1)
            )
        overlay = ("activity", key)
        self._cache[overlay] = (work_days, holidays | suspended, extra_work - suspended)
        return overlay

    def get(self, cal_id: _CalendarId) -> tuple[set[int], set[date], set[date]]:
        if cal_id is None:
            return self._default
        if cal_id not in self._cache:
            raise ValueError(f"Unknown calendar {cal_id}")
        return self._cache[cal_id]

    def is_working(self, d: date, cal_id: _CalendarId) -> bool:
        work_days, holidays, extra_work = self.get(cal_id)
        return d in extra_work or (d not in holidays and d.weekday() in work_days)

    def add_days(self, start: date, days: int, cal_id: _CalendarId) -> date:
        step = _DAY if days > 0 else -_DAY
        remaining = abs(days)
        while remaining:
            start += step
            if self.is_working(start, cal_id):
                remaining -= 1
        return start

    def next_working(self, d: date, cal_id: _CalendarId) -> date:
        return d if self.is_working(d, cal_id) else self.add_days(d, 1, cal_id)

    def previous_working(self, d: date, cal_id: _CalendarId) -> date:
        return d if self.is_working(d, cal_id) else self.add_days(d, -1, cal_id)

    def days_between(self, start: date, end: date, cal_id: _CalendarId) -> int:
        if end <= start:
            return 0
        work_days, holidays, extra_work = self.get(cal_id)
        weeks, remainder = divmod((end - start).days, 7)
        count = weeks * len(work_days)
        count += sum((start.weekday() + i) % 7 in work_days for i in range(1, remainder + 1))
        count -= sum(start < d <= end and d.weekday() in work_days for d in holidays - extra_work)
        count += sum(start < d <= end and d.weekday() not in work_days for d in extra_work)
        return count

    def latest_before_shift(self, target: date, days: int, cal_id: _CalendarId) -> date:
        """Find the latest raw date whose working-day shift is at most target."""
        if days == 0:
            return target
        target = self.previous_working(target, cal_id)
        if days < 0:
            return self.add_days(target, -days, cal_id)
        # A weekend or holiday before the first counted day is also feasible.
        return self.add_days(target, 1 - days, cal_id) - _DAY


class InMemoryCPMResult:
    def __init__(self):
        self.early_start: dict[str, date] = {}
        self.early_finish: dict[str, date] = {}
        self.late_start: dict[str, date] = {}
        self.late_finish: dict[str, date] = {}
        self.total_float: dict[str, int] = {}
        self.free_float: dict[str, int] = {}
        self.is_critical: dict[str, bool] = {}
        self.project_finish: date | None = None
        self.errors: list[str] = []


def run_inmemory_cpm(
    activities: list[dict],
    dependencies: list[dict],
    calendars: list[dict],
    project_start: date,
) -> InMemoryCPMResult:
    """Schedule against the project start and each activity's plannedStart floor.

    Durations are inclusive and FS counts the first successor working day after
    predecessor finish before applying lag. Actual dates are fixed historical
    anchors, so incoming logic does not reschedule them. Optional activity
    suspensions are inclusive dates when work pauses. Relationship lag still
    follows the original successor calendar.
    """
    result = InMemoryCPMResult()
    if not activities:
        result.errors.append("No activities")
        return result

    try:
        cal = InMemoryCalCache(calendars)
        _schedule(activities, dependencies, cal, project_start, result)
    except (ValueError, OverflowError) as exc:
        result.errors.append(str(exc))
    return result


def _schedule(activities, dependencies, cal, project_start, result):
    act_map = {act["id"]: act for act in activities}
    if len(act_map) != len(activities):
        raise ValueError("Duplicate activity IDs")
    graph = nx.MultiDiGraph()
    graph.add_nodes_from(act_map)
    for dep in dependencies:
        pid, sid = dep["predecessorId"], dep["successorId"]
        if pid not in act_map or sid not in act_map:
            raise ValueError(f"Dependency {pid} -> {sid} references a missing activity")
        kind = (dep.get("type") or "FS").upper()
        if kind not in {"FS", "SS", "FF", "SF"}:
            raise ValueError(f"Invalid dependency type {kind} for {pid} -> {sid}")
        graph.add_edge(pid, sid, kind=kind, lag=dep.get("lagDays") or 0)

    try:
        order = list(nx.topological_sort(graph))
    except nx.NetworkXUnfeasible:
        raise ValueError("Circular dependencies detected") from None

    calendars = {key: act.get("calendarId") for key, act in act_map.items()}
    effective_calendars = calendars.copy()
    spans = {}
    actuals = {}
    lower_bounds = {}
    upper_bounds = {}
    fixed_dates = set()
    alap = set()
    for key, act in act_map.items():
        cid = calendars[key]
        if act.get("suspensions"):
            cid = effective_calendars[key] = cal.with_suspensions(key, cid, act["suspensions"])
        duration = act.get("duration") or 0
        if duration < 0:
            raise ValueError(f"Activity {key} has a negative duration")
        span = spans[key] = max(duration - 1, 0)
        actual_start = _as_date(act.get("actualStart"))
        actual_finish = _as_date(act.get("actualFinish"))
        if actual_start or actual_finish:
            start = actual_start or cal.add_days(actual_finish, -span, cid)
            # Keep the recorded start, but count its work after a suspension
            # when the activity still needs to complete its planned duration.
            start_blocked = cal.is_working(start, calendars[key]) and not cal.is_working(start, cid)
            finish = actual_finish or cal.add_days(start, span + (duration > 0 and start_blocked), cid)
            actuals[key] = (start, finish)

        planned_start = _as_date(act.get("plannedStart"))
        lower_bounds[key] = max(project_start, planned_start or project_start)
        kind = (act.get("constraintType") or "ASAP").upper()
        if kind == "ALAP":
            alap.add(key)
        elif kind != "ASAP":
            if kind in {"MSO", "MFO"}:
                fixed_dates.add(key)
            constraint_date = _as_date(act.get("constraintDate"))
            actual_start, actual_finish = actuals.get(key, (None, None))
            endpoint = actual_finish if kind.startswith("F") or kind == "MFO" else actual_start
            lower, upper = _constraint_bounds(key, kind, constraint_date, cid, span, cal, endpoint)
            if lower is not None:
                lower_bounds[key] = max(lower_bounds[key], lower)
            if upper is not None:
                upper_bounds[key] = upper

    early, late = {}, {}

    def forward(place_alap=False):
        for key in order:
            if key in actuals:
                early[key] = actuals[key]
                continue
            cid, span = effective_calendars[key], spans[key]
            start = lower_bounds[key]
            for pred, _, link in graph.in_edges(key, data=True):
                kind = link["kind"]
                required = early[pred][kind[0] == "F"]
                if kind == "FS":
                    required = cal.add_days(required, 1, calendars[key])
                required = cal.add_days(required, link["lag"], calendars[key])
                required = cal.next_working(required, cid)
                if kind[1] == "F":
                    required = cal.add_days(required, -span, cid)
                start = max(start, required)
            start = cal.next_working(start, cid)
            if place_alap and key in alap:
                start = max(start, late[key][0])
            if key in fixed_dates and start > upper_bounds[key]:
                kind = act_map[key]["constraintType"].upper()
                raise ValueError(f"Activity {key} has a constraint conflict with {kind}")
            early[key] = (start, cal.add_days(start, span, cid))

    def latest_start(key, successor_dates):
        cid, span = effective_calendars[key], spans[key]
        bound = cal.add_days(cal.previous_working(project_finish, cid), -span, cid)
        bound = min(bound, upper_bounds.get(key, bound))
        for _, succ, link in graph.out_edges(key, data=True):
            if succ in actuals:
                continue
            kind = link["kind"]
            target = successor_dates[succ][kind[1] == "F"]
            target = cal.latest_before_shift(target, link["lag"], calendars[succ])
            if kind == "FS":
                target = cal.latest_before_shift(target, 1, calendars[succ])
            target = cal.previous_working(target, cid)
            if kind[0] == "F":
                target = cal.add_days(target, -span, cid)
            bound = min(bound, target)
        return bound

    forward()
    project_finish = max(finish for _, finish in early.values())
    for key in reversed(order):
        if key in actuals:
            late[key] = actuals[key]
            continue
        start = latest_start(key, late)
        late[key] = (start, cal.add_days(start, spans[key], effective_calendars[key]))

    if alap:
        forward(place_alap=True)

    result.project_finish = project_finish
    for key in order:
        start, finish = early[key]
        late_start, late_finish = late[key]
        cid = calendars[key]
        result.early_start[key], result.early_finish[key] = start, finish
        result.late_start[key], result.late_finish[key] = late_start, late_finish
        total = (
            cal.days_between(start, late_start, cid) if late_start >= start
            else -cal.days_between(late_start, start, cid)
        )
        free = 0 if key in actuals else cal.days_between(start, latest_start(key, early), cid)
        result.total_float[key] = total
        result.free_float[key] = free
        result.is_critical[key] = total <= 0


def _constraint_bounds(key, kind, constraint_date, cid, span, cal, actual=None):
    if kind not in {"SNET", "SNLT", "FNET", "FNLT", "MSO", "MFO"}:
        raise ValueError(f"Activity {key} has an invalid constraint type {kind}")
    if constraint_date is None:
        raise ValueError(f"Activity {key} has a {kind} constraint without a date")

    lower = kind in {"SNET", "FNET", "MSO", "MFO"}
    upper = kind in {"SNLT", "FNLT", "MSO", "MFO"}
    if actual is not None:
        if kind in {"MSO", "MFO"} and actual != constraint_date:
            raise ValueError(f"Activity {key} has a {kind} constraint conflict with actual dates")
        return None, None

    if kind in {"MSO", "MFO"} and not cal.is_working(constraint_date, cid):
        raise ValueError(f"Activity {key} has a {kind} constraint on a nonworking date")
    offset = span if kind.startswith("F") or kind == "MFO" else 0
    earliest = cal.add_days(cal.next_working(constraint_date, cid), -offset, cid) if lower else None
    latest = cal.add_days(cal.previous_working(constraint_date, cid), -offset, cid) if upper else None
    return earliest, latest
