"""In-memory CPM engine for iterative TIA recalculation.

This is a pure-Python CPM that operates on dictionaries (deep copies of
activity/dependency data), not on SQLAlchemy objects.  This allows the
TIA service to run multiple CPM passes — one per delay event — without
touching the database or polluting session state.

The algorithm mirrors postgres_cpm_service.py but works on plain dicts.
"""

from __future__ import annotations

from copy import deepcopy
from datetime import date
from typing import Dict, List, Optional, Set, Tuple

import networkx as nx


# ── Calendar Utilities (same as postgres_cpm_service) ──────────────

def _get_work_day_set(bitmask: int) -> Set[int]:
    days = set()
    for i in range(7):
        if bitmask & (1 << i):
            days.add(i)
    return days


def _is_working_day(
    d: date, work_days: Set[int], holidays: Set[date], extra_work: Set[date]
) -> bool:
    if d in extra_work:
        return True
    if d in holidays:
        return False
    return d.weekday() in work_days


def _add_working_days(
    start: date, days: int, work_days: Set[int],
    holidays: Set[date], extra_work: Set[date],
) -> date:
    if days == 0:
        return start
    step = 1 if days > 0 else -1
    remaining = abs(days)
    current = start

    # Fast path: estimate jump size based on working days per week
    # then fine-tune. Avoids O(days) loop for large durations.
    if remaining > 14 and len(work_days) > 0:
        work_per_week = len(work_days)
        # Jump ahead by estimated calendar days, leaving a margin
        estimated_weeks = remaining // work_per_week
        if estimated_weeks > 1:
            jump = (estimated_weeks - 1) * 7 * step
            candidate = date.fromordinal(current.toordinal() + jump)
            # Count actual working days in the jump
            lo, hi = (current, candidate) if step > 0 else (candidate, current)
            jumped = 0
            d = date.fromordinal(lo.toordinal() + 1)
            while d <= hi:
                if _is_working_day(d, work_days, holidays, extra_work):
                    jumped += 1
                d = date.fromordinal(d.toordinal() + 1)
            if jumped < remaining:
                current = candidate
                remaining -= jumped

    while remaining > 0:
        current = date.fromordinal(current.toordinal() + step)
        if _is_working_day(current, work_days, holidays, extra_work):
            remaining -= 1
    return current


def _next_working_day(
    d: date, work_days: Set[int], holidays: Set[date], extra_work: Set[date]
) -> date:
    while not _is_working_day(d, work_days, holidays, extra_work):
        d = date.fromordinal(d.toordinal() + 1)
    return d


def _working_days_between(
    start: date, end: date, work_days: Set[int],
    holidays: Set[date], extra_work: Set[date],
) -> int:
    if start >= end:
        return 0
    total_days = end.toordinal() - start.toordinal()

    # Fast path for spans > 2 weeks with no exceptions in range
    if total_days > 14 and len(work_days) > 0:
        full_weeks = total_days // 7
        remainder = total_days % 7
        # Count working days in full weeks
        count = full_weeks * len(work_days)
        # Count remainder days
        start_ord = start.toordinal()
        for i in range(full_weeks * 7 + 1, total_days + 1):
            d = date.fromordinal(start_ord + i)
            if d.weekday() in work_days:
                count += 1
        # Adjust for holidays and extra work days in the range
        for h in holidays:
            if start < h <= end and h.weekday() in work_days:
                count -= 1
        for e in extra_work:
            if start < e <= end and e.weekday() not in work_days:
                count += 1
        return max(count, 0)

    count = 0
    current = date.fromordinal(start.toordinal() + 1)
    while current <= end:
        if _is_working_day(current, work_days, holidays, extra_work):
            count += 1
        current = date.fromordinal(current.toordinal() + 1)
    return count


# ── In-Memory Calendar Cache ──────────────────────────────────────

class InMemoryCalCache:
    """Calendar cache built from plain dicts, not DB objects.

    The fallback used when an activity has ``calendarId = None`` (or a
    calendarId that isn't in the loaded cache) is the PROJECT'S default
    calendar — the one flagged ``isDefault = True`` in the DB, or failing
    that the first calendar in the list. Only when the project has no
    calendars at all do we fall back to a hard-coded Mon–Sat (the P6
    default). This keeps per-activity math in sync with the calendar the
    user sees in Project Settings → Work Calendar.
    """

    def __init__(self, calendars: List[dict]):
        self._cache: Dict[str, Tuple[Set[int], Set[date], Set[date]]] = {}
        # Hard-coded final fallback: Mon–Sat, no holidays. Overwritten below
        # if the project has at least one calendar.
        self._default: Tuple[Set[int], Set[date], Set[date]] = (
            _get_work_day_set(63),
            set(),
            set(),
        )
        first_loaded: Optional[Tuple[Set[int], Set[date], Set[date]]] = None
        project_default: Optional[Tuple[Set[int], Set[date], Set[date]]] = None
        for cal in calendars:
            wd = _get_work_day_set(cal.get("workDays", 63))
            hols: Set[date] = set()
            extra: Set[date] = set()
            for exc in cal.get("exceptions", []):
                exc_date = exc["date"] if isinstance(exc["date"], date) else date.fromisoformat(str(exc["date"]))
                (extra if exc.get("isWorking", False) else hols).add(exc_date)
            entry = (wd, hols, extra)
            self._cache[cal["id"]] = entry
            if first_loaded is None:
                first_loaded = entry
            if cal.get("isDefault"):
                project_default = entry
        if project_default is not None:
            self._default = project_default
        elif first_loaded is not None:
            self._default = first_loaded

    def get(self, cal_id: Optional[str]) -> Tuple[Set[int], Set[date], Set[date]]:
        if cal_id and cal_id in self._cache:
            return self._cache[cal_id]
        return self._default

    def add_days(self, start: date, days: int, cal_id: Optional[str]) -> date:
        wd, hols, extra = self.get(cal_id)
        return _add_working_days(start, days, wd, hols, extra)

    def next_working(self, d: date, cal_id: Optional[str]) -> date:
        wd, hols, extra = self.get(cal_id)
        return _next_working_day(d, wd, hols, extra)

    def days_between(self, start: date, end: date, cal_id: Optional[str]) -> int:
        wd, hols, extra = self.get(cal_id)
        return _working_days_between(start, end, wd, hols, extra)


# ── In-Memory CPM Result ──────────────────────────────────────────

class InMemoryCPMResult:
    def __init__(self):
        self.early_start: Dict[str, date] = {}
        self.early_finish: Dict[str, date] = {}
        self.late_start: Dict[str, date] = {}
        self.late_finish: Dict[str, date] = {}
        self.total_float: Dict[str, int] = {}
        self.free_float: Dict[str, int] = {}
        self.is_critical: Dict[str, bool] = {}
        self.project_finish: Optional[date] = None
        self.errors: List[str] = []


# ── Core In-Memory CPM ────────────────────────────────────────────

def run_inmemory_cpm(
    activities: List[dict],
    dependencies: List[dict],
    calendars: List[dict],
    project_start: date,
    data_date: Optional[date] = None,
) -> InMemoryCPMResult:
    """Run a full forward+backward CPM pass on in-memory data.

    Each activity dict must have keys:
      id, calendarId, duration, actualStart, actualFinish, plannedStart,
      constraintType, constraintDate, status
    Optional:
      percentComplete (float 0.0–1.0)

    Scheduling anchors — IMPORTANT:
      ``plannedStart`` is the ONLY user constraint this engine enforces:
      it acts as a Start-Not-Earlier-Than (SNET) anchor (see the forward
      pass). ``constraintType`` / ``constraintDate`` are accepted for
      payload compatibility but are NOT applied here — mirroring
      postgres_cpm_service, which also derives early dates from
      predecessor logic + plannedStart only. Hard constraints
      (MSO/MFO/SNET/SNLT/FNET/FNLT) are therefore NOT honoured by the
      Python backend; only the in-browser preview engine
      (packages/domain/.../cpm.ts) currently implements them. Any future
      backend constraint support must land in BOTH CPM engines together
      to keep TIA, the inline preview and the committed schedule in
      agreement. See tests/parity/test_constraint_behavior.py, which pins
      this behaviour so the gap can't be closed by accident.

    Each dependency dict must have keys:
      predecessorId, successorId, type (FS/SS/FF/SF), lagDays

    ``data_date`` is the "as-of" date for schedule status. When supplied,
    IN_PROGRESS activities (actualStart set, actualFinish None) have their
    remaining duration re-scheduled forward from ``data_date`` and are
    subject to predecessor/plannedStart constraints for that remaining
    portion — so a delay event inserted after the data date correctly
    pushes work-in-progress. Without ``data_date``, legacy behaviour
    applies (IN_PROGRESS activities are pinned and immovable).
    """
    result = InMemoryCPMResult()
    cal = InMemoryCalCache(calendars)

    if not activities:
        result.errors.append("No activities")
        return result

    act_map: Dict[str, dict] = {a["id"]: a for a in activities}

    # Build graph
    G = nx.DiGraph()
    for a in activities:
        G.add_node(a["id"])
    for dep in dependencies:
        pid, sid = dep["predecessorId"], dep["successorId"]
        if pid in act_map and sid in act_map:
            G.add_edge(pid, sid, dep=dep)

    if not nx.is_directed_acyclic_graph(G):
        result.errors.append("Circular dependencies detected")
        return result

    topo_order = list(nx.topological_sort(G))

    # ── Forward Pass ──
    es: Dict[str, date] = {}
    ef: Dict[str, date] = {}

    for act_id in topo_order:
        act = act_map[act_id]
        cid = act.get("calendarId")
        dur = act.get("duration", 0) or 0

        actual_start = act.get("actualStart")
        actual_finish = act.get("actualFinish")

        # ── Completed activity: pin actual dates, no constraint logic. ──
        if actual_start and actual_finish:
            if isinstance(actual_start, str):
                actual_start = date.fromisoformat(actual_start)
            if isinstance(actual_finish, str):
                actual_finish = date.fromisoformat(actual_finish)
            es[act_id] = actual_start
            ef[act_id] = actual_finish
            continue

        # ── In-progress activity with a data_date: ES is historic (actualStart),
        #    but the REMAINING portion after data_date still participates in
        #    predecessor/plannedStart constraint resolution so a delay event
        #    inserted after the data date can push the remaining work. Without
        #    data_date we fall back to the legacy pin-it-all behaviour. ──
        if actual_start and data_date is not None:
            if isinstance(actual_start, str):
                actual_start = date.fromisoformat(actual_start)
            es[act_id] = actual_start

            pct = act.get("percentComplete")
            if pct is None:
                pct = 0.0
            try:
                pct_f = float(pct)
            except (TypeError, ValueError):
                pct_f = 0.0
            # Accept 0–1 or 0–100 conventions.
            if pct_f > 1.0:
                pct_f = pct_f / 100.0
            pct_f = max(0.0, min(1.0, pct_f))
            remaining = int(round((dur or 0) * (1.0 - pct_f)))

            if remaining <= 0:
                # Fully progressed but not marked complete — finish on data_date.
                ef[act_id] = data_date
                continue

            # Collect predecessor / planned-start constraints that apply to
            # the REMAINING work. We express them as "remaining can't start
            # earlier than X" — i.e. treat them like a SNET for the remaining
            # portion.
            remain_start_constraints: List[date] = [data_date]

            for pred_id, _, data_edge in G.in_edges(act_id, data=True):
                dep = data_edge["dep"]
                p_es = es.get(pred_id)
                p_ef = ef.get(pred_id)
                if p_es is None or p_ef is None:
                    continue
                lag = dep.get("lagDays", 0) or 0
                dep_type = (dep.get("type", "FS") or "FS").upper()

                if dep_type == "FS":
                    base = cal.add_days(p_ef, 1, cid)
                    d = cal.add_days(base, lag, cid) if lag else base
                    remain_start_constraints.append(d)
                elif dep_type == "SS":
                    d = cal.add_days(p_es, lag, cid) if lag else p_es
                    remain_start_constraints.append(d)
                elif dep_type == "FF":
                    # Predecessor FF means my finish >= pred finish (+lag). Convert
                    # to required-start for the remainder: required_ef - (remaining - 1).
                    required_ef = cal.add_days(p_ef, lag, cid) if lag else p_ef
                    rem_start = cal.add_days(required_ef, -(remaining - 1), cid)
                    remain_start_constraints.append(rem_start)
                elif dep_type == "SF":
                    required_ef = cal.add_days(p_es, lag, cid) if lag else p_es
                    rem_start = cal.add_days(required_ef, -(remaining - 1), cid)
                    remain_start_constraints.append(rem_start)

            ps = act.get("plannedStart")
            if ps:
                if isinstance(ps, str):
                    ps = date.fromisoformat(ps)
                remain_start_constraints.append(ps)

            remain_start = cal.next_working(max(remain_start_constraints), cid)
            ef[act_id] = cal.add_days(remain_start, remaining - 1, cid)
            continue

        # ── Legacy pin-it behaviour when data_date isn't supplied. ──
        if actual_start:
            if isinstance(actual_start, str):
                actual_start = date.fromisoformat(actual_start)
            es[act_id] = actual_start
            if dur == 0:
                ef[act_id] = es[act_id]
            else:
                ef[act_id] = cal.add_days(es[act_id], dur - 1, cid)
            continue

        start_constraints: List[date] = []
        finish_constraints: List[date] = []

        for pred_id, _, data in G.in_edges(act_id, data=True):
            dep = data["dep"]
            p_es = es.get(pred_id)
            p_ef = ef.get(pred_id)
            if p_es is None or p_ef is None:
                continue
            lag = dep.get("lagDays", 0) or 0
            dep_type = (dep.get("type", "FS") or "FS").upper()

            if dep_type == "FS":
                base = cal.add_days(p_ef, 1, cid)
                d = cal.add_days(base, lag, cid) if lag else base
                start_constraints.append(d)
            elif dep_type == "SS":
                d = cal.add_days(p_es, lag, cid) if lag else p_es
                start_constraints.append(d)
            elif dep_type == "FF":
                d = cal.add_days(p_ef, lag, cid) if lag else p_ef
                finish_constraints.append(d)
            elif dep_type == "SF":
                d = cal.add_days(p_es, lag, cid) if lag else p_es
                finish_constraints.append(d)

        es_from_start = max(start_constraints) if start_constraints else None
        if finish_constraints:
            required_ef = max(finish_constraints)
            es_from_finish = cal.add_days(required_ef, -(dur - 1), cid) if dur > 0 else required_ef
        else:
            es_from_finish = None

        candidates = [d for d in [es_from_start, es_from_finish] if d is not None]

        # plannedStart acts as a SNET (Start Not Earlier Than) constraint —
        # the activity cannot start before this date regardless of predecessors.
        ps = act.get("plannedStart")
        if ps:
            if isinstance(ps, str):
                ps = date.fromisoformat(ps)
            candidates.append(ps)

        if candidates:
            es[act_id] = cal.next_working(max(candidates), cid)
        else:
            es[act_id] = cal.next_working(project_start, cid)

        if dur == 0:
            ef_candidate = es[act_id]
            if finish_constraints:
                required_ef = max(finish_constraints)
                if required_ef > ef_candidate:
                    ef_candidate = required_ef
                    es[act_id] = ef_candidate
            ef[act_id] = ef_candidate
        else:
            ef[act_id] = cal.add_days(es[act_id], dur - 1, cid)

    result.project_finish = max(ef.values()) if ef else project_start

    # ── Backward Pass ──
    ls: Dict[str, date] = {}
    lf: Dict[str, date] = {}
    project_end = result.project_finish

    for act_id in reversed(topo_order):
        act = act_map[act_id]
        cid = act.get("calendarId")
        dur = act.get("duration", 0) or 0

        # ── Pin completed activities ──
        # An activity that has both actualStart and actualFinish is DONE. Its
        # late dates equal its actual dates — float is zero by definition.
        # Without this pin the backward pass derives LF from project_end (or
        # the activity's successors), which for completed work is years in
        # the future while ES is in the past, producing fictitious float of
        # hundreds of days. That collapsed the diagnostic's critical-path
        # count to ~2 even when Primavera's own float showed 200+ critical.
        actual_start = act.get("actualStart")
        actual_finish = act.get("actualFinish")
        if actual_start and actual_finish:
            if isinstance(actual_finish, str):
                actual_finish = date.fromisoformat(actual_finish)
            if isinstance(actual_start, str):
                actual_start = date.fromisoformat(actual_start)
            lf[act_id] = actual_finish
            ls[act_id] = actual_start
            continue

        finish_bw: List[date] = []
        start_bw: List[date] = []

        for _, succ_id, data in G.out_edges(act_id, data=True):
            dep = data["dep"]
            s_ls = ls.get(succ_id)
            s_lf = lf.get(succ_id)
            if s_ls is None or s_lf is None:
                continue
            lag = dep.get("lagDays", 0) or 0
            dep_type = (dep.get("type", "FS") or "FS").upper()

            if dep_type == "FS":
                d = cal.add_days(s_ls, -1, cid)
                d = cal.add_days(d, -lag, cid) if lag else d
                finish_bw.append(d)
            elif dep_type == "SS":
                d = cal.add_days(s_ls, -lag, cid) if lag else s_ls
                start_bw.append(d)
            elif dep_type == "FF":
                d = cal.add_days(s_lf, -lag, cid) if lag else s_lf
                finish_bw.append(d)
            elif dep_type == "SF":
                d = cal.add_days(s_lf, -lag, cid) if lag else s_lf
                start_bw.append(d)

        lf_candidates = [project_end]
        if finish_bw:
            lf_candidates.append(min(finish_bw))

        required_ls = min(start_bw) if start_bw else None
        lf[act_id] = min(lf_candidates)

        if dur == 0:
            ls[act_id] = lf[act_id]
        else:
            ls[act_id] = cal.add_days(lf[act_id], -(dur - 1), cid)

        if required_ls is not None and required_ls < ls[act_id]:
            ls[act_id] = required_ls

    # ── Float Calculation ──
    for act_id in topo_order:
        cid = act_map[act_id].get("calendarId")

        if act_id in ls and act_id in es:
            if ls[act_id] >= es[act_id]:
                tf = cal.days_between(es[act_id], ls[act_id], cid)
            else:
                tf = -cal.days_between(ls[act_id], es[act_id], cid)
        else:
            tf = 0

        result.total_float[act_id] = tf
        result.is_critical[act_id] = tf <= 0

        # Free float = how long this activity can slip without pushing any
        # successor's early start/finish. Must account for dependency type
        # and lag, otherwise SS/FF/SF or FS-with-lag chains report wrong FF.
        # Mirrors postgres_cpm_service._run_cpm so the inline/preview engine
        # and the authoritative DB engine agree on FF.
        ff_candidates: List[int] = []
        for _, succ_id, data in G.out_edges(act_id, data=True):
            if succ_id not in es or succ_id not in ef:
                continue
            dep = data["dep"]
            lag = dep.get("lagDays", 0) or 0
            dep_type = (dep.get("type", "FS") or "FS").upper()
            if dep_type == "FS":
                # succ.es >= pred.ef + 1wd + lag
                slack = cal.days_between(ef[act_id], es[succ_id], cid) - 1 - lag
            elif dep_type == "SS":
                # succ.es >= pred.es + lag
                slack = cal.days_between(es[act_id], es[succ_id], cid) - lag
            elif dep_type == "FF":
                # succ.ef >= pred.ef + lag
                slack = cal.days_between(ef[act_id], ef[succ_id], cid) - lag
            elif dep_type == "SF":
                # succ.ef >= pred.es + lag
                slack = cal.days_between(es[act_id], ef[succ_id], cid) - lag
            else:
                continue
            ff_candidates.append(slack)

        if ff_candidates:
            ff = min(ff_candidates)
        else:
            ff = tf
        result.free_float[act_id] = max(ff, 0)

    result.early_start = es
    result.early_finish = ef
    result.late_start = ls
    result.late_finish = lf

    return result
