"""In-memory CPM engine for iterative TIA recalculation.

This is a pure-Python CPM that operates on dictionaries (deep copies of
activity/dependency data), not on SQLAlchemy objects.  This allows the
TIA service to run multiple CPM passes — one per delay event — without
touching the database or polluting session state.

The algorithm mirrors postgres_cpm_service.py but works on plain dicts.
"""

from __future__ import annotations

import math
from copy import deepcopy
from datetime import date
from typing import Dict, List, Optional, Set, Tuple, Union

import networkx as nx

# A calendar id is a loaded calendar's id, None for the project default, or
# the tuple key of a per-activity suspension overlay (see
# InMemoryCalCache.with_suspensions).
CalId = Optional[Union[str, Tuple[str, str]]]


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
            # Count actual working days in the jump — exactly the dates
            # the loop below would have stepped on. That loop moves first
            # and tests after, so a forward walk visits (current,
            # candidate] and a backward walk visits [candidate, current).
            cur_ord, cand_ord = current.toordinal(), candidate.toordinal()
            if step > 0:
                ordinals = range(cur_ord + 1, cand_ord + 1)
            else:
                ordinals = range(cand_ord, cur_ord)
            jumped = sum(
                1 for o in ordinals
                if _is_working_day(
                    date.fromordinal(o), work_days, holidays, extra_work
                )
            )
            # Strict: when jumped == remaining the answer is the last
            # working day at-or-before candidate (at-or-after, going
            # backward), which only the loop below can land on.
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


def _floor_working_day(
    d: date, work_days: Set[int], holidays: Set[date], extra_work: Set[date]
) -> date:
    """Latest working day at or before ``d`` — the mirror of `_next_working_day`.

    Needed by the backward pass: a late date handed to an activity has to
    land on a day that activity can actually work, otherwise a Mon–Fri
    activity ends up with a Saturday late finish (and phantom float).
    """
    while not _is_working_day(d, work_days, holidays, extra_work):
        d = date.fromordinal(d.toordinal() - 1)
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
            # A date in both sets is working: extra_work is checked
            # first in _is_working_day, so it wins over the holiday.
            if (start < h <= end and h.weekday() in work_days
                    and h not in extra_work):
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
        self._cache: Dict[CalId, Tuple[Set[int], Set[date], Set[date]]] = {}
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
            # A null mask means "not set": take the Mon–Sat default. Anything
            # outside 1..127 would yield no working days at all.
            mask = cal.get("workDays")
            if mask is None:
                mask = 63
            if not isinstance(mask, int) or not 1 <= mask <= 127:
                raise ValueError(f"Calendar {cal.get('id')} has an invalid workDays mask")
            wd = _get_work_day_set(mask)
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

    def get(self, cal_id: CalId) -> Tuple[Set[int], Set[date], Set[date]]:
        if cal_id and cal_id in self._cache:
            return self._cache[cal_id]
        return self._default

    def with_suspensions(
        self, key: str, cal_id: CalId, intervals: List[Tuple[date, date]]
    ) -> CalId:
        """Register ``key``'s WORK calendar and return its id.

        The work calendar is ``cal_id`` (with the usual default fallback)
        minus every suspended date: each inclusive ``(start, end)`` interval
        is added to the holidays and removed from the extra working days.
        Overlapping intervals are a set union, so a day suspended twice is
        lost once.
        """
        wd, hols, extra = self.get(cal_id)
        suspended: Set[date] = set()
        for start, end in intervals:
            if isinstance(start, str):
                start = date.fromisoformat(start)
            if isinstance(end, str):
                end = date.fromisoformat(end)
            if start > end:
                raise ValueError(f"Activity {key} has an invalid suspension interval")
            suspended.update(
                date.fromordinal(o)
                for o in range(start.toordinal(), end.toordinal() + 1)
            )
        overlay = ("__suspended__", key)
        self._cache[overlay] = (wd, hols | suspended, extra - suspended)
        return overlay

    def is_working(self, d: date, cal_id: CalId) -> bool:
        wd, hols, extra = self.get(cal_id)
        return _is_working_day(d, wd, hols, extra)

    def add_days(self, start: date, days: int, cal_id: CalId) -> date:
        wd, hols, extra = self.get(cal_id)
        return _add_working_days(start, days, wd, hols, extra)

    def next_working(self, d: date, cal_id: CalId) -> date:
        wd, hols, extra = self.get(cal_id)
        return _next_working_day(d, wd, hols, extra)

    def floor_working(self, d: date, cal_id: CalId) -> date:
        wd, hols, extra = self.get(cal_id)
        return _floor_working_day(d, wd, hols, extra)

    def days_between(self, start: date, end: date, cal_id: CalId) -> int:
        wd, hols, extra = self.get(cal_id)
        return _working_days_between(start, end, wd, hols, extra)

    def signed_days(self, a: date, b: date, cal_id: CalId) -> int:
        """Working days from ``a`` to ``b``; negative when ``b`` precedes ``a``."""
        return _signed_days(self, a, b, cal_id)


# ── Relationship Inversion ────────────────────────────────────────

def _signed_days(
    cal: InMemoryCalCache, a: date, b: date, cal_id: CalId
) -> int:
    """Working days from ``a`` to ``b``, negative when ``b`` precedes ``a``.

    ``_working_days_between`` clamps to 0 for a reversed span, so float has
    to be signed by hand. This is the expression the float loop already
    used, factored out so the backward pass and the free-float loop cannot
    drift apart.
    """
    if b >= a:
        return cal.days_between(a, b, cal_id)
    return -cal.days_between(b, a, cal_id)


def _pred_limit(
    cal: InMemoryCalCache,
    dep_type: str,
    lag: int,
    limit_date: date,
    succ_cid: CalId,
    pred_cid: CalId,
) -> date:
    """Invert one relationship: the latest predecessor working date X such
    that the forward map for this edge, evaluated at X, leaves the
    successor's early date at or before ``limit_date``.

    Both the backward pass and free float need this inverse, and both used
    to compute it with the PREDECESSOR's calendar throughout. That is wrong
    the moment the two ends of a link work different days: the lag is
    counted in the successor's calendar on the way forward, so it must be
    un-counted in the successor's calendar on the way back. Only the final
    "one day before" / "floor onto a day I can work" step belongs to the
    predecessor.

    ``cal.add_days(d, 0, ...)`` returns ``d`` unchanged, so the lag-0 cases
    below fall out of the same expressions.
    """
    # A limit that isn't a successor working day can't be a successor early
    # date either; floor it first so the arithmetic below counts real days.
    lim = cal.floor_working(limit_date, succ_cid)

    if dep_type == "FS":
        # Forward: succ.ES >= add_S(add_S(pred.EF, 1), lag).
        return cal.add_days(cal.add_days(lim, -lag, succ_cid), -1, pred_cid)

    # SS / FF / SF — forward: succ date >= add_S(pred date, lag).
    if lag >= 1:
        # X must be strictly before the (lag-1)th successor working day back
        # from the limit, hence the extra step in the predecessor calendar.
        return cal.add_days(
            cal.add_days(lim, -(lag - 1), succ_cid), -1, pred_cid
        )
    if lag == 0:
        # X may equal the limit itself; only floor it onto a working day.
        return cal.floor_working(lim, pred_cid)
    # A lead lets X sit AFTER the limit by |lag| successor working days.
    return cal.floor_working(cal.add_days(lim, -lag, succ_cid), pred_cid)


# ── Progress Arithmetic ───────────────────────────────────────────

def _remaining_duration(duration: int, pct_complete: float) -> int:
    """Working days still to do on a ``pct_complete``-progressed activity.

    ``ceil(duration * (1 - pct_complete))``, expressed as
    ``duration - floor(done)`` so that a started-but-unfinished activity
    always keeps at least one day of work. ``int(round(...))`` sent 40% of
    a one-day activity to zero remaining, which pinned it and killed every
    link hanging off it.

    Deliberately NOT ``math.ceil(duration * (1 - pct_complete))``:
    ``10 * (1 - 0.7)`` is ``3.0000000000000004`` in IEEE-754, so the naive
    ceiling bills a 70%-done ten-day activity for four remaining days.
    Percentages reach us normalised as ``70 / 100.0``, so that is the
    ordinary case rather than a corner one — hence the tolerance on the
    completed half, where the error is small and one-sided.
    """
    if duration <= 0 or pct_complete >= 1.0:
        return 0
    done = math.floor(duration * pct_complete + 1e-9)
    return max(1, duration - done)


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
        # Where the remaining work of in-progress activities starts, at the
        # earliest and at the latest. Populated ONLY for IN_PROGRESS
        # activities scheduled under a ``data_date`` that still have
        # remaining work (the ``remaining_of`` set): NOT_STARTED, COMPLETE,
        # fully-progressed, milestone-with-actual-start and legacy-pinned
        # activities are absent from both. A missing key means "no movable
        # remaining work", not zero.
        self.early_remaining_start: Dict[str, date] = {}
        self.late_remaining_start: Dict[str, date] = {}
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
      percentComplete (float 0.0–1.0), startNotBefore (date or ISO string),
      suspensions (list of inclusive ``(start, end)`` pairs, date or ISO
      string)

    Suspensions — work pauses and resumes:
      An activity carrying ``suspensions`` gets a WORK calendar: its base
      calendar minus the union of every suspended date (overlapping
      windows are a set union, never summed). A ``start > end`` pair is
      reported in ``result.errors``. The work calendar places and counts
      the activity's OWN work — snapping its early start or remaining
      start onto a working day, walking its duration forward and
      backward, flooring the project end to its late finish, the
      predecessor-side final step of every relationship inverse, and
      total and free float. Relationship lag is NOT paused: it is counted
      in the successor's BASE calendar, then snapped onto the work
      calendar. Float is measured in the work calendar so that LS - ES
      equals LF - EF.

      Consequences: a window before the activity starts, before the data
      date, or on days that were non-working anyway has no effect; one
      straddling the data date costs only the days on or after it; one
      after the finish moves no early date but reduces the late finish
      and the float. A not-started milestone cannot land inside a window
      and snaps to the next work-calendar day. In-progress remaining work
      is placed and walked in the work calendar, ``early_remaining_start``
      is the first day work is actually done, and float stays on the
      finish. Completed work, a milestone with an actual start, and fully
      progressed work are untouched (historic dates never move; the fully
      progressed finish stays the last BASE working day before the data
      date). A legacy pin (actualStart, no data date) walks its duration
      in the work calendar; if its actual start is a base working day but
      suspended, that day did no work and its float is measured on the
      finish.

    Scheduling anchors — IMPORTANT:
      ``plannedStart`` is descriptive imported metadata and does not affect
      scheduling. ``startNotBefore`` is the internal Start-Not-Earlier-Than
      anchor and the ONLY start constraint this engine reads. It carries
      two things: an intentional TIA delay, and the floor half of a
      Primavera SNET/MSO, which callers translate before calling us via
      ``project_loader.start_not_before_for_constraint`` (shared by the
      persisted CPM run, the TIA and the inline route).

      ``constraintType`` / ``constraintDate`` are accepted on the payload
      but are never read here — there is exactly one translation point and
      it sits outside this engine. So SNLT/FNET/FNLT/MFO, and MSO's
      "not later than" half, are NOT honoured by the Python backend at
      all; only the in-browser preview engine
      (packages/domain/.../cpm.ts) implements the full set. Any future
      backend constraint support must land in BOTH CPM engines together
      to keep TIA, the inline preview and the committed schedule in
      agreement. See tests/parity/test_constraint_behavior.py, which pins
      this split so it can't drift by accident.

    Each dependency dict must have keys:
      predecessorId, successorId, type (FS/SS/FF/SF), lagDays

    ``data_date`` is the "as-of" date for schedule status. When supplied,
    IN_PROGRESS activities (actualStart set, actualFinish None) have their
    remaining duration re-scheduled forward from ``data_date`` and are
    subject to predecessor/startNotBefore constraints for that remaining
    portion — so a delay event inserted after the data date correctly
    pushes work-in-progress. Without ``data_date``, legacy behaviour
    applies (IN_PROGRESS activities are pinned and immovable).

    Three further data-date/progress rules, all inert when
    ``data_date is None``:

      D5 — data date as a floor. NOT_STARTED work cannot start before the
      data date: its early start is floored to ``max(predecessor and
      startNotBefore candidates, data_date)``, or to ``max(project_start,
      data_date)`` when it has none. A data date EARLIER than the project
      start never pulls anything forward.

      D6 — in-progress float. An IN_PROGRESS activity's start is historic,
      so it cannot be moved by the backward pass: its late start is pinned
      to ``actualStart`` (P6 convention) and its total float is measured on
      the FINISH (``LF - EF``). Its remaining work has its own late start,
      which is what predecessors are held back by. SS/SF links out of it
      are ignored in both the backward pass and free float. An activity
      that is fully progressed (no remaining duration) is pinned outright
      with zero total AND free float, exactly like a COMPLETE one. The data
      date is start-of-day, so such an activity finished on the last
      working day strictly BEFORE ``data_date`` in its own calendar (never
      earlier than ``actualStart``), not on the data date itself.
      Remaining duration is ``ceil(duration * (1 - percentComplete))`` and
      never falls below 1 for a started, unfinished activity — a 60%-done
      one-day activity still has a day left in it. A zero-duration activity
      with an actual start is a milestone that has already happened: it is
      pinned at ``actualStart`` with no remaining work at all. Remaining
      work never starts before ``actualStart`` either, so an actual start
      recorded after the data date can't yield ``EF < ES``.

      D7 — out-of-sequence logic. The backward pass may only use a link
      whose SUCCESSOR actually derived its early dates from its
      predecessors in the forward pass. Links into completed, fully
      progressed or legacy-pinned activities are dead logic: honouring
      them drags predecessors into the past and manufactures negative
      float on work that hasn't started.
    """
    result = InMemoryCPMResult()
    try:
        cal = InMemoryCalCache(calendars)
    except ValueError as error:
        result.errors.append(str(error))
        return result

    if not activities:
        result.errors.append("No activities")
        return result

    act_map: Dict[str, dict] = {a["id"]: a for a in activities}

    # Per-activity WORK calendars: the base calendar minus the activity's
    # suspended dates. Only activities that carry suspensions get one, so
    # everywhere else ``work_cal.get(act_id, cid)`` is just the base id.
    work_cal: Dict[str, CalId] = {}
    for a in activities:
        if a.get("suspensions"):
            try:
                work_cal[a["id"]] = cal.with_suspensions(
                    a["id"], a.get("calendarId"), a["suspensions"]
                )
            except (ValueError, TypeError) as error:
                result.errors.append(str(error))
                return result

    # Build graph. MultiDiGraph, not DiGraph: a pair of activities may be
    # joined by more than one relationship (the SS+FF "ladder" is standard
    # EPC logic) and DiGraph silently keeps only the last edge added, so
    # whichever link happened to be listed second won outright.
    G = nx.MultiDiGraph()
    for a in activities:
        G.add_node(a["id"])
    for dep in dependencies:
        pid, sid = dep["predecessorId"], dep["successorId"]
        if pid in act_map and sid in act_map:
            G.add_edge(pid, sid, dep=dep)

    if not nx.is_directed_acyclic_graph(G):
        # simple_cycles wants a plain DiGraph — on a multigraph it would
        # report the same node cycle once per parallel edge. Collapse to the
        # node view for the message and name activities by code so the user
        # can find the loop without reading ids.
        cycles = list(nx.simple_cycles(nx.DiGraph(G)))
        cycle_str = ", ".join(
            " -> ".join(act_map[n].get("code") or n for n in c)
            for c in cycles[:3]
        )
        result.errors.append(f"Circular dependencies detected: {cycle_str}")
        return result

    topo_order = list(nx.topological_sort(G))

    # ── Forward Pass ──
    es: Dict[str, date] = {}
    ef: Dict[str, date] = {}

    # Bookkeeping the backward pass and the float loop need (D6/D7). These
    # stay empty for an unprogressed network with no data date, which is
    # what keeps the plain-CPM behaviour byte-for-byte unchanged.
    #
    #   logic_driven          — the forward pass derived these early dates
    #                           from predecessor logic, so the backward pass
    #                           is allowed to invert links INTO them.
    #   pinned                — immovable: zero total and free float.
    #   remaining_of          — remaining duration of in-progress work.
    #   early_remaining_start — where that remaining work starts today.
    logic_driven: Set[str] = set()
    pinned: Set[str] = set()
    remaining_of: Dict[str, int] = {}
    early_remaining_start: Dict[str, date] = {}
    #   finish_float          — legacy-pinned activities whose actual start
    #                           fell on a suspended day: float on the finish.
    finish_float: Set[str] = set()

    for act_id in topo_order:
        act = act_map[act_id]
        cid = act.get("calendarId")
        wid = work_cal.get(act_id, cid)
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
            pinned.add(act_id)
            continue

        # ── In-progress activity with a data_date: ES is historic (actualStart),
        #    but the REMAINING portion after data_date still participates in
        #    predecessor/startNotBefore constraint resolution so a delay event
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

            if dur == 0:
                # A milestone with an actual start happened on that date and
                # has no remaining work to reschedule (D6). Checked before
                # the remaining duration so it can never be dragged onto the
                # data date.
                ef[act_id] = actual_start
                pinned.add(act_id)
                continue

            remaining = _remaining_duration(dur, pct_f)

            if remaining <= 0:
                # Fully progressed but not marked complete. The data date is
                # start-of-day — remaining work elsewhere starts ON it — so
                # work that is all done finished by the last working day
                # strictly before it, in this activity's calendar. There is
                # no work left to move, so this is as immovable as a
                # COMPLETE activity (D6). An actual start on or after the
                # status date (it defined the data date, or is bad data)
                # leaves no earlier day to finish on, and EF < ES is never a
                # legal answer, so the later of the two wins.
                ef[act_id] = max(cal.add_days(data_date, -1, cid), actual_start)
                pinned.add(act_id)
                continue

            # Collect predecessor / start-not-before constraints that apply to
            # the REMAINING work. We express them as "remaining can't start
            # earlier than X" — i.e. treat them like a SNET for the remaining
            # portion.
            logic_driven.add(act_id)
            # Remaining work starts at the data date at the earliest — and
            # never before the actual start, which a bad-data actualStart
            # after the status date would otherwise force it to.
            remain_start_constraints: List[date] = [max(data_date, actual_start)]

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
                    rem_start = cal.add_days(required_ef, -(remaining - 1), wid)
                    remain_start_constraints.append(rem_start)
                elif dep_type == "SF":
                    required_ef = cal.add_days(p_es, lag, cid) if lag else p_es
                    rem_start = cal.add_days(required_ef, -(remaining - 1), wid)
                    remain_start_constraints.append(rem_start)

            snb = act.get("startNotBefore")
            if snb:
                if isinstance(snb, str):
                    snb = date.fromisoformat(snb)
                remain_start_constraints.append(snb)

            remain_start = cal.next_working(max(remain_start_constraints), wid)
            ef[act_id] = cal.add_days(remain_start, remaining - 1, wid)
            remaining_of[act_id] = remaining
            early_remaining_start[act_id] = remain_start
            continue

        # ── Legacy pin-it behaviour when data_date isn't supplied. ──
        if actual_start:
            if isinstance(actual_start, str):
                actual_start = date.fromisoformat(actual_start)
            es[act_id] = actual_start
            if dur == 0:
                ef[act_id] = es[act_id]
            else:
                # A suspended actual start did no work that day, so the
                # duration walk takes one more work-calendar day and float
                # is measured on the finish (the start is historic).
                blocked = (
                    wid != cid
                    and cal.is_working(es[act_id], cid)
                    and not cal.is_working(es[act_id], wid)
                )
                ef[act_id] = cal.add_days(
                    es[act_id], dur - 1 + (1 if blocked else 0), wid
                )
                if blocked:
                    finish_float.add(act_id)
            continue

        # ── NOT_STARTED: early dates come from the logic. ──
        logic_driven.add(act_id)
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
            es_from_finish = cal.add_days(required_ef, -(dur - 1), wid) if dur > 0 else required_ef
        else:
            es_from_finish = None

        candidates = [d for d in [es_from_start, es_from_finish] if d is not None]

        # startNotBefore acts as a SNET (Start Not Earlier Than) constraint —
        # the activity cannot start before this date regardless of predecessors.
        snb = act.get("startNotBefore")
        if snb:
            if isinstance(snb, str):
                snb = date.fromisoformat(snb)
            candidates.append(snb)

        # D5: the data date is a floor on work that hasn't started. Nothing
        # can be scheduled into the past relative to the as-of date, no
        # matter how early its predecessors finished. A data date BEFORE the
        # project start is ignored — it must never pull work earlier.
        base = max(candidates) if candidates else project_start
        if data_date is not None and data_date > base:
            base = data_date
        es[act_id] = cal.next_working(base, wid)

        if dur == 0:
            ef_candidate = es[act_id]
            if finish_constraints:
                required_ef = max(finish_constraints)
                if wid != cid:
                    # A milestone cannot land inside a suspension window.
                    required_ef = cal.next_working(required_ef, wid)
                if required_ef > ef_candidate:
                    ef_candidate = required_ef
                    es[act_id] = ef_candidate
            ef[act_id] = ef_candidate
        else:
            ef[act_id] = cal.add_days(es[act_id], dur - 1, wid)

    result.project_finish = max(ef.values()) if ef else project_start

    # ── Backward Pass ──
    ls: Dict[str, date] = {}
    lf: Dict[str, date] = {}
    # Where the REMAINING work of an in-progress activity can start at the
    # latest. This — not its (historic) late start — is what its
    # predecessors are held back by (D6).
    late_remaining_start: Dict[str, date] = {}
    project_end = result.project_finish

    for act_id in reversed(topo_order):
        act = act_map[act_id]
        cid = act.get("calendarId")
        wid = work_cal.get(act_id, cid)
        dur = act.get("duration", 0) or 0

        # ── Pin immovable activities ──
        # An activity that is COMPLETE (actualStart + actualFinish), or
        # fully progressed against a data date, is DONE. Its late dates
        # equal its early dates — float is zero by definition. Without this
        # pin the backward pass derives LF from project_end (or the
        # activity's successors), which for completed work is years in the
        # future while ES is in the past, producing fictitious float of
        # hundreds of days. That collapsed the diagnostic's critical-path
        # count to ~2 even when Primavera's own float showed 200+ critical.
        if act_id in pinned:
            lf[act_id] = ef[act_id]
            ls[act_id] = es[act_id]
            continue

        finish_bw: List[date] = []
        start_bw: List[date] = []

        for _, succ_id, data in G.out_edges(act_id, data=True):
            # D7: only invert links the forward pass actually used. A
            # successor that is complete, fully progressed or legacy-pinned
            # took its dates from actuals, so this link is dead logic —
            # honouring it would drag this activity back into the past.
            if succ_id not in logic_driven:
                continue
            if succ_id not in ls or succ_id not in lf:
                continue
            dep = data["dep"]
            lag = dep.get("lagDays", 0) or 0
            dep_type = (dep.get("type", "FS") or "FS").upper()
            succ_cid = act_map[succ_id].get("calendarId")

            if dep_type in ("FS", "SS"):
                # D6: for in-progress work the start that still has to be
                # protected is the remaining work's, not the historic one.
                limit_date = (
                    late_remaining_start[succ_id]
                    if succ_id in remaining_of
                    else ls[succ_id]
                )
            elif dep_type in ("FF", "SF"):
                limit_date = lf[succ_id]
            else:
                continue

            limit = _pred_limit(cal, dep_type, lag, limit_date, succ_cid, wid)
            if dep_type in ("FS", "FF"):
                finish_bw.append(limit)
            else:
                start_bw.append(limit)

        # project_end belongs to whichever activity finishes last, on ITS
        # calendar. Floor it onto a day this activity can work, or a Mon–Fri
        # activity inherits a Saturday late finish and a day of phantom float.
        lf[act_id] = min([cal.floor_working(project_end, wid)] + finish_bw)

        if act_id in remaining_of:
            # D6: the start is historic and cannot move, so P6 pins LS to
            # actualStart and measures this activity's float on the finish.
            # start_bw is deliberately dropped — SS/SF links out of
            # in-progress work constrain nothing.
            late_remaining_start[act_id] = cal.add_days(
                lf[act_id], -(remaining_of[act_id] - 1), wid
            )
            ls[act_id] = es[act_id]
            continue

        if dur == 0:
            ls[act_id] = lf[act_id]
        else:
            ls[act_id] = cal.add_days(lf[act_id], -(dur - 1), wid)

        if start_bw and min(start_bw) < ls[act_id]:
            ls[act_id] = min(start_bw)
            # Keep the late finish consistent with the tightened late start.
            if dur == 0:
                lf[act_id] = ls[act_id]
            else:
                lf[act_id] = cal.add_days(ls[act_id], dur - 1, wid)

    # ── Float Calculation ──
    for act_id in topo_order:
        cid = act_map[act_id].get("calendarId")
        wid = work_cal.get(act_id, cid)

        if act_id in pinned:
            # Done is done: zero float, and nothing left that could slip
            # into a successor either (D6). Criticality, though, is a
            # property of REMAINING work ("delaying this delays the
            # project"); a finished activity cannot be delayed, so it is
            # never flagged critical — otherwise every completed row would
            # paint red and inflate the critical count.
            result.total_float[act_id] = 0
            result.is_critical[act_id] = False
            result.free_float[act_id] = 0
            continue

        if act_id in remaining_of or act_id in finish_float:
            # D6: the start is historic, so float is measured on the finish.
            # Same for a legacy pin whose actual start was suspended: that
            # day did no work, so LS-ES no longer equals LF-EF. Float is
            # counted in the WORK calendar, where the two agree otherwise.
            tf = _signed_days(cal, ef[act_id], lf[act_id], wid)
        elif act_id in ls and act_id in es:
            tf = _signed_days(cal, es[act_id], ls[act_id], wid)
        else:
            tf = 0

        result.total_float[act_id] = tf
        result.is_critical[act_id] = tf <= 0

        # Free float = how long this activity can slip without pushing any
        # successor's early start/finish. Must account for dependency type
        # and lag, otherwise SS/FF/SF or FS-with-lag chains report wrong FF.
        # Mirrors postgres_cpm_service._run_cpm so the inline/preview engine
        # and the authoritative DB engine agree on FF. Same relationship
        # inverse as the backward pass, run against EARLY successor dates.
        ff_candidates: List[int] = []
        for _, succ_id, data in G.out_edges(act_id, data=True):
            if succ_id not in logic_driven:
                continue
            if succ_id not in es or succ_id not in ef:
                continue
            dep = data["dep"]
            lag = dep.get("lagDays", 0) or 0
            dep_type = (dep.get("type", "FS") or "FS").upper()
            succ_cid = act_map[succ_id].get("calendarId")

            if act_id in remaining_of and dep_type in ("SS", "SF"):
                # D6: this activity's start already happened — it cannot
                # slip, so a start-driven link gives it no free float.
                continue

            if dep_type in ("FS", "SS"):
                early = (
                    early_remaining_start[succ_id]
                    if succ_id in remaining_of
                    else es[succ_id]
                )
                origin = ef[act_id] if dep_type == "FS" else es[act_id]
            elif dep_type in ("FF", "SF"):
                early = ef[succ_id]
                origin = ef[act_id] if dep_type == "FF" else es[act_id]
            else:
                continue

            limit = _pred_limit(cal, dep_type, lag, early, succ_cid, wid)
            ff_candidates.append(_signed_days(cal, origin, limit, wid))

        if ff_candidates:
            ff = min(ff_candidates)
        else:
            ff = tf
        result.free_float[act_id] = max(ff, 0)

    result.early_start = es
    result.early_finish = ef
    result.late_start = ls
    result.late_finish = lf
    result.early_remaining_start = early_remaining_start
    result.late_remaining_start = late_remaining_start

    return result
