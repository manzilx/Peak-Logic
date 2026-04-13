"""CPM service that runs against the Prisma-managed Postgres database.

This bypasses the legacy SQLite adapter and uses SQLAlchemy models
that map directly to the Prisma tables.  The core CPM algorithm
(forward pass, backward pass, float calculation) is inlined here
rather than importing from the legacy `engine/cpm.py`, to avoid
import-path conflicts between legacy and Postgres model namespaces.
"""

from __future__ import annotations

from datetime import date
from typing import Dict, List, Optional, Set, Tuple

import networkx as nx
from sqlalchemy.orm import Session

from app.adapters.postgres_runtime import postgres_session_factory
from app.adapters.postgres_models import (
    Activity,
    Calendar,
    CalendarException,
    Dependency,
    Project,
    WBSNode,
)
from app.schemas.cpm import RunCpmRequest, RunCpmResponse


# ── Calendar Utilities ──────────────────────────────────────────────


def _get_work_day_set(bitmask: int) -> Set[int]:
    """Convert bitmask to set of ISO weekday ints (Mon=0 .. Sun=6)."""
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
    start: date,
    days: int,
    work_days: Set[int],
    holidays: Set[date],
    extra_work: Set[date],
) -> date:
    if days == 0:
        return start
    step = 1 if days > 0 else -1
    remaining = abs(days)
    current = start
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
    start: date,
    end: date,
    work_days: Set[int],
    holidays: Set[date],
    extra_work: Set[date],
) -> int:
    if start >= end:
        return 0
    count = 0
    current = date.fromordinal(start.toordinal() + 1)
    while current <= end:
        if _is_working_day(current, work_days, holidays, extra_work):
            count += 1
        current = date.fromordinal(current.toordinal() + 1)
    return count


# ── Calendar Cache ──────────────────────────────────────────────────


class CalCache:
    def __init__(self, session: Session):
        self._cache: Dict[str, Tuple[Set[int], Set[date], Set[date]]] = {}
        self._default = (_get_work_day_set(63), set(), set())  # Mon-Sat
        for cal in session.query(Calendar).all():
            wd = _get_work_day_set(cal.work_days)
            hols: Set[date] = set()
            extra: Set[date] = set()
            for exc in cal.exceptions:
                (extra if exc.is_working else hols).add(exc.date)
            self._cache[cal.id] = (wd, hols, extra)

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


# ── CPM Algorithm ───────────────────────────────────────────────────


class CPMResult:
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


def _run_cpm(session: Session, project_id: str) -> CPMResult:
    result = CPMResult()

    project = session.query(Project).filter(Project.id == project_id).first()
    if not project:
        result.errors.append(f"Project {project_id} not found")
        return result

    cal = CalCache(session)

    # Load activities for this project
    activities = (
        session.query(Activity)
        .filter(Activity.projectId == project_id)
        .all()
    )

    if not activities:
        result.errors.append("No activities found in project")
        return result

    act_map: Dict[str, Activity] = {a.id: a for a in activities}

    # Load dependencies between project activities
    act_ids = set(act_map.keys())
    dependencies = (
        session.query(Dependency)
        .filter(
            Dependency.predecessorId.in_(act_ids),
            Dependency.successorId.in_(act_ids),
        )
        .all()
    )

    # Build directed graph
    G = nx.DiGraph()
    for a in activities:
        G.add_node(a.id)
    for dep in dependencies:
        G.add_edge(dep.predecessor_id, dep.successor_id, dep=dep)

    if not nx.is_directed_acyclic_graph(G):
        cycles = list(nx.simple_cycles(G))
        cycle_str = ", ".join(
            " -> ".join(act_map[n].code for n in c) for c in cycles[:3]
        )
        result.errors.append(f"Circular dependencies detected: {cycle_str}")
        return result

    topo_order = list(nx.topological_sort(G))

    # ── Forward Pass ──
    project_start = project.start_date or date.today()
    es: Dict[str, date] = {}
    ef: Dict[str, date] = {}

    for act_id in topo_order:
        act = act_map[act_id]
        cid = act.calendarId
        dur = act.duration or 0

        if act.actual_start:
            es[act_id] = act.actual_start
            if act.actual_finish:
                ef[act_id] = act.actual_finish
            elif dur == 0:
                ef[act_id] = es[act_id]
            else:
                ef[act_id] = cal.add_days(es[act_id], dur - 1, cid)
            continue

        start_constraints: List[date] = []
        finish_constraints: List[date] = []

        for pred_id, _, data in G.in_edges(act_id, data=True):
            dep: Dependency = data["dep"]
            p_es = es.get(pred_id)
            p_ef = ef.get(pred_id)
            if p_es is None or p_ef is None:
                continue
            lag = dep.lag

            if dep.dependency_type == "FS":
                base = cal.add_days(p_ef, 1, cid)
                d = cal.add_days(base, lag, cid) if lag else base
                start_constraints.append(d)
            elif dep.dependency_type == "SS":
                d = cal.add_days(p_es, lag, cid) if lag else p_es
                start_constraints.append(d)
            elif dep.dependency_type == "FF":
                d = cal.add_days(p_ef, lag, cid) if lag else p_ef
                finish_constraints.append(d)
            elif dep.dependency_type == "SF":
                d = cal.add_days(p_es, lag, cid) if lag else p_es
                finish_constraints.append(d)

        es_from_start = max(start_constraints) if start_constraints else None

        if finish_constraints:
            required_ef = max(finish_constraints)
            es_from_finish = (
                cal.add_days(required_ef, -(dur - 1), cid) if dur > 0 else required_ef
            )
        else:
            es_from_finish = None

        candidates = [d for d in [es_from_start, es_from_finish] if d is not None]
        if candidates:
            es[act_id] = cal.next_working(max(candidates), cid)
        else:
            start_constraint = act.planned_start or project_start
            es[act_id] = cal.next_working(start_constraint, cid)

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
        cid = act.calendarId
        dur = act.duration or 0

        finish_bw: List[date] = []
        start_bw: List[date] = []

        for _, succ_id, data in G.out_edges(act_id, data=True):
            dep: Dependency = data["dep"]
            s_ls = ls.get(succ_id)
            s_lf = lf.get(succ_id)
            if s_ls is None or s_lf is None:
                continue
            lag = dep.lag

            if dep.dependency_type == "FS":
                d = cal.add_days(s_ls, -1, cid)
                d = cal.add_days(d, -lag, cid) if lag else d
                finish_bw.append(d)
            elif dep.dependency_type == "SS":
                d = cal.add_days(s_ls, -lag, cid) if lag else s_ls
                start_bw.append(d)
            elif dep.dependency_type == "FF":
                d = cal.add_days(s_lf, -lag, cid) if lag else s_lf
                finish_bw.append(d)
            elif dep.dependency_type == "SF":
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
        cid = act_map[act_id].calendarId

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
        ff_candidates: List[int] = []
        for _, succ_id, data in G.out_edges(act_id, data=True):
            if succ_id not in es or succ_id not in ef:
                continue
            dep: Dependency = data["dep"]
            lag = dep.lag
            if dep.dependency_type == "FS":
                # succ.es >= pred.ef + 1wd + lag
                slack = cal.days_between(ef[act_id], es[succ_id], cid) - 1 - lag
            elif dep.dependency_type == "SS":
                # succ.es >= pred.es + lag
                slack = cal.days_between(es[act_id], es[succ_id], cid) - lag
            elif dep.dependency_type == "FF":
                # succ.ef >= pred.ef + lag
                slack = cal.days_between(ef[act_id], ef[succ_id], cid) - lag
            elif dep.dependency_type == "SF":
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

    # ── Persist computed dates back to Postgres ──
    for act_id, act in act_map.items():
        act.earlyStart = es.get(act_id)
        act.earlyFinish = ef.get(act_id)
        act.lateStart = ls.get(act_id)
        act.lateFinish = lf.get(act_id)
        act.totalFloat = result.total_float.get(act_id)
        act.freeFloat = result.free_float.get(act_id)
        act.isCritical = result.is_critical.get(act_id, False)

    session.commit()
    return result


# ── Public Service API ──────────────────────────────────────────────


def run_cpm_postgres(payload: RunCpmRequest) -> RunCpmResponse:
    """Run CPM against Postgres for a project identified by its CUID."""
    factory = postgres_session_factory()
    session = factory()
    try:
        result = _run_cpm(session, payload.project_id)

        if result.errors:
            return RunCpmResponse(
                project_id=payload.project_id,
                status="failed",
                project_finish=None,
                errors=result.errors,
            )

        return RunCpmResponse(
            project_id=payload.project_id,
            status="completed",
            project_finish=(
                result.project_finish.isoformat() if result.project_finish else None
            ),
        )
    finally:
        session.close()
