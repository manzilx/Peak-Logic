"""In-memory CPM engine for Time Impact Analysis.

A lightweight CPM that operates on dataclass copies instead of ORM objects.
Identical scheduling logic to engine/cpm.py but:
  - Never touches the database
  - Can be called hundreds of times per analysis
  - Supports activity constraint types (SNET, SNLT, FNET, FNLT, MSO, MFO)
  - Returns results as dataclass instead of persisting

Used exclusively by the TIA engine (engine/tia.py).
"""

import copy
from dataclasses import dataclass, field
from datetime import date
from typing import Dict, List, Optional, Set, Tuple

import networkx as nx
from sqlalchemy.orm import Session

from db.models import Activity, BaselineActivity, Dependency, Project, WBSNode
from engine.scheduler import (
    CalendarCache,
    schedule_add_days,
    schedule_days_between,
    schedule_next_working_day,
)
from utils.date_utils import working_days_between


# ── Data Structures ──────────────────────────────────────────────────────

@dataclass
class MemActivity:
    """Lightweight activity for in-memory CPM."""
    id: int
    activity_code: str = ""
    name: str = ""
    calendar_id: Optional[int] = None
    duration: int = 0                    # working days
    planned_start: Optional[date] = None
    actual_start: Optional[date] = None
    actual_finish: Optional[date] = None
    constraint_type: Optional[str] = None  # SNET, SNLT, FNET, FNLT, MSO, MFO
    constraint_date: Optional[date] = None
    is_critical: bool = False
    # Computed by CPM
    early_start: Optional[date] = None
    early_finish: Optional[date] = None
    late_start: Optional[date] = None
    late_finish: Optional[date] = None
    total_float: Optional[int] = None
    free_float: Optional[int] = None


@dataclass
class MemDependency:
    """Lightweight dependency."""
    predecessor_id: int
    successor_id: int
    dependency_type: str = "FS"
    lag: int = 0


@dataclass
class MemCPMResult:
    """Result of an in-memory CPM run."""
    project_finish: Optional[date] = None
    activities: Dict[int, MemActivity] = field(default_factory=dict)
    critical_ids: List[int] = field(default_factory=list)
    errors: List[str] = field(default_factory=list)


# ── Snapshot Extraction ──────────────────────────────────────────────────

def snapshot_from_db(
    session: Session,
    project_id: int,
    baseline_id: Optional[int] = None,
) -> Tuple[Dict[int, MemActivity], List[MemDependency], date]:
    """Extract schedule into in-memory structures.

    If baseline_id is given, uses BaselineActivity dates/durations
    as the starting point (the 'as-planned' programme).
    Dependencies always come from the live table (baselines don't store them).

    Returns: (activities_dict, dependencies_list, project_start_date)
    """
    project = session.get(Project, project_id)
    project_start = project.start_date if project else date(2020, 1, 1)

    # Load live activities (for structure, codes, calendar, constraints)
    db_acts = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )

    act_ids = {a.id for a in db_acts}

    # Load baseline activity data if requested
    baseline_map: Dict[int, BaselineActivity] = {}
    if baseline_id:
        baseline_acts = (
            session.query(BaselineActivity)
            .filter(BaselineActivity.baseline_id == baseline_id)
            .all()
        )
        baseline_map = {ba.activity_id: ba for ba in baseline_acts}

    # Build MemActivity dict
    activities: Dict[int, MemActivity] = {}
    for a in db_acts:
        ba = baseline_map.get(a.id)
        if ba:
            # Use baseline dates/duration as the starting schedule
            ma = MemActivity(
                id=a.id,
                activity_code=a.activity_code,
                name=a.name,
                calendar_id=a.calendar_id,
                duration=ba.duration,
                planned_start=ba.planned_start,
                constraint_type=a.constraint_type,
                constraint_date=a.constraint_date,
            )
        else:
            ma = MemActivity(
                id=a.id,
                activity_code=a.activity_code,
                name=a.name,
                calendar_id=a.calendar_id,
                duration=a.duration or 0,
                planned_start=a.planned_start,
                actual_start=a.actual_start,
                actual_finish=a.actual_finish,
                constraint_type=a.constraint_type,
                constraint_date=a.constraint_date,
            )
        activities[a.id] = ma

    # Load dependencies
    db_deps = (
        session.query(Dependency)
        .filter(
            Dependency.predecessor_id.in_(act_ids),
            Dependency.successor_id.in_(act_ids),
        )
        .all()
    )
    dependencies = [
        MemDependency(
            predecessor_id=d.predecessor_id,
            successor_id=d.successor_id,
            dependency_type=d.dependency_type,
            lag=d.lag or 0,
        )
        for d in db_deps
    ]

    return activities, dependencies, project_start


def deep_copy_snapshot(
    activities: Dict[int, MemActivity],
    dependencies: List[MemDependency],
) -> Tuple[Dict[int, MemActivity], List[MemDependency]]:
    """Deep-copy a schedule snapshot for safe mutation."""
    return copy.deepcopy(activities), copy.deepcopy(dependencies)


# ── In-Memory CPM ────────────────────────────────────────────────────────

def run_cpm_inmemory(
    activities: Dict[int, MemActivity],
    dependencies: List[MemDependency],
    project_start: date,
    cal_cache: CalendarCache,
) -> MemCPMResult:
    """Full CPM on in-memory structures.

    Mirrors engine/cpm.py:run_cpm() exactly, plus constraint type support.
    """
    result = MemCPMResult()

    if not activities:
        result.errors.append("No activities")
        return result

    # ── Build directed graph ─────────────────────────────────────────
    G = nx.DiGraph()
    for a_id in activities:
        G.add_node(a_id)
    dep_lookup: Dict[Tuple[int, int], MemDependency] = {}
    for dep in dependencies:
        if dep.predecessor_id in activities and dep.successor_id in activities:
            G.add_edge(dep.predecessor_id, dep.successor_id)
            dep_lookup[(dep.predecessor_id, dep.successor_id)] = dep

    # Cycle check
    if not nx.is_directed_acyclic_graph(G):
        result.errors.append("Circular dependency detected")
        return result

    topo_order = list(nx.topological_sort(G))

    # ── Forward Pass ─────────────────────────────────────────────────
    es: Dict[int, date] = {}
    ef: Dict[int, date] = {}

    for act_id in topo_order:
        act = activities[act_id]
        cal_id = act.calendar_id
        dur = act.duration

        # If activity has actual dates, honour them
        if act.actual_start:
            es[act_id] = act.actual_start
            if act.actual_finish:
                ef[act_id] = act.actual_finish
            elif dur == 0:
                ef[act_id] = es[act_id]
            else:
                ef[act_id] = schedule_add_days(es[act_id], dur - 1, cal_id, cal_cache)
            continue

        # Collect predecessor constraints
        start_constraints: List[date] = []
        finish_constraints: List[date] = []

        for pred_id, _, _ in G.in_edges(act_id, data=True):
            dep = dep_lookup.get((pred_id, act_id))
            if not dep:
                continue
            p_es = es.get(pred_id)
            p_ef = ef.get(pred_id)
            if p_es is None or p_ef is None:
                continue

            lag = dep.lag

            if dep.dependency_type == "FS":
                base = schedule_add_days(p_ef, 1, cal_id, cal_cache)
                d = schedule_add_days(base, lag, cal_id, cal_cache) if lag else base
                start_constraints.append(d)
            elif dep.dependency_type == "SS":
                d = schedule_add_days(p_es, lag, cal_id, cal_cache) if lag else p_es
                start_constraints.append(d)
            elif dep.dependency_type == "FF":
                d = schedule_add_days(p_ef, lag, cal_id, cal_cache) if lag else p_ef
                finish_constraints.append(d)
            elif dep.dependency_type == "SF":
                d = schedule_add_days(p_es, lag, cal_id, cal_cache) if lag else p_es
                finish_constraints.append(d)

        # ES from start constraints
        es_from_start = max(start_constraints) if start_constraints else None

        # ES implied by finish constraints
        if finish_constraints:
            required_ef = max(finish_constraints)
            if dur > 0:
                es_from_finish = schedule_add_days(required_ef, -(dur - 1), cal_id, cal_cache)
            else:
                es_from_finish = required_ef
        else:
            es_from_finish = None

        # Take the latest ES
        candidates = [d for d in [es_from_start, es_from_finish] if d is not None]
        if candidates:
            computed_es = schedule_next_working_day(max(candidates), cal_id, cal_cache)
        else:
            start_ref = act.planned_start or project_start
            computed_es = schedule_next_working_day(start_ref, cal_id, cal_cache)

        # ── Apply constraint types ───────────────────────────────────
        ct = act.constraint_type
        cd = act.constraint_date
        if ct and cd:
            if ct == "SNET":
                # Start No Earlier Than
                cd_wd = schedule_next_working_day(cd, cal_id, cal_cache)
                if computed_es < cd_wd:
                    computed_es = cd_wd
            elif ct == "MSO":
                # Must Start On — hard constraint
                computed_es = schedule_next_working_day(cd, cal_id, cal_cache)
            elif ct == "FNET":
                # Finish No Earlier Than
                min_ef = schedule_next_working_day(cd, cal_id, cal_cache)
                projected_ef = schedule_add_days(computed_es, max(dur - 1, 0), cal_id, cal_cache)
                if projected_ef < min_ef:
                    if dur > 0:
                        computed_es = schedule_add_days(min_ef, -(dur - 1), cal_id, cal_cache)
                    else:
                        computed_es = min_ef
            elif ct == "MFO":
                # Must Finish On — hard constraint
                if dur > 0:
                    computed_es = schedule_add_days(cd, -(dur - 1), cal_id, cal_cache)
                else:
                    computed_es = cd

        es[act_id] = computed_es

        # Compute Early Finish
        if dur == 0:
            ef_candidate = es[act_id]
            if finish_constraints:
                required_ef = max(finish_constraints)
                if required_ef > ef_candidate:
                    ef_candidate = required_ef
                    es[act_id] = ef_candidate
            ef[act_id] = ef_candidate
        else:
            ef[act_id] = schedule_add_days(es[act_id], dur - 1, cal_id, cal_cache)

    # Project finish
    result.project_finish = max(ef.values()) if ef else project_start

    # ── Backward Pass ────────────────────────────────────────────────
    ls: Dict[int, date] = {}
    lf: Dict[int, date] = {}
    project_end = result.project_finish

    for act_id in reversed(topo_order):
        act = activities[act_id]
        cal_id = act.calendar_id
        dur = act.duration

        finish_constraints_bw: List[date] = []
        start_constraints_bw: List[date] = []

        for _, succ_id, _ in G.out_edges(act_id, data=True):
            dep = dep_lookup.get((act_id, succ_id))
            if not dep:
                continue
            s_ls = ls.get(succ_id)
            s_lf = lf.get(succ_id)
            if s_ls is None or s_lf is None:
                continue

            lag = dep.lag

            if dep.dependency_type == "FS":
                d = schedule_add_days(s_ls, -1, cal_id, cal_cache)
                d = schedule_add_days(d, -lag, cal_id, cal_cache) if lag else d
                finish_constraints_bw.append(d)
            elif dep.dependency_type == "SS":
                d = schedule_add_days(s_ls, -lag, cal_id, cal_cache) if lag else s_ls
                start_constraints_bw.append(d)
            elif dep.dependency_type == "FF":
                d = schedule_add_days(s_lf, -lag, cal_id, cal_cache) if lag else s_lf
                finish_constraints_bw.append(d)
            elif dep.dependency_type == "SF":
                d = schedule_add_days(s_lf, -lag, cal_id, cal_cache) if lag else s_lf
                start_constraints_bw.append(d)

        # LF from finish constraints
        lf_candidates = [project_end]
        if finish_constraints_bw:
            lf_candidates.append(min(finish_constraints_bw))

        # Apply backward constraint types
        ct = act.constraint_type
        cd = act.constraint_date
        if ct and cd:
            if ct == "FNLT":
                lf_candidates.append(cd)
            elif ct == "SNLT":
                if dur > 0:
                    lf_candidates.append(schedule_add_days(cd, dur - 1, cal_id, cal_cache))
                else:
                    lf_candidates.append(cd)
            elif ct == "MFO":
                lf_candidates = [cd]  # hard constraint

        lf[act_id] = min(lf_candidates)

        # LS
        required_ls = min(start_constraints_bw) if start_constraints_bw else None

        if dur == 0:
            ls[act_id] = lf[act_id]
        else:
            ls[act_id] = schedule_add_days(lf[act_id], -(dur - 1), cal_id, cal_cache)

        if required_ls is not None and required_ls < ls[act_id]:
            ls[act_id] = required_ls

        # Backward SNLT constraint on LS
        if ct == "SNLT" and cd:
            if ls[act_id] > cd:
                ls[act_id] = cd

    # ── Float Calculation ────────────────────────────────────────────
    for act_id in topo_order:
        act = activities[act_id]
        cal_id = act.calendar_id
        work_days, holidays, extra_work = cal_cache.get(cal_id)

        # Total float
        if act_id in ls and act_id in es:
            if ls[act_id] >= es[act_id]:
                tf = working_days_between(es[act_id], ls[act_id], work_days, holidays, extra_work)
            else:
                tf = -working_days_between(ls[act_id], es[act_id], work_days, holidays, extra_work)
        else:
            tf = 0

        act.total_float = tf
        act.is_critical = tf <= 0

        # Free float
        succ_es_list = []
        for _, succ_id, _ in G.out_edges(act_id, data=True):
            if succ_id in es:
                succ_es_list.append(es[succ_id])
        if succ_es_list:
            min_succ_es = min(succ_es_list)
            if min_succ_es > ef[act_id]:
                ff = working_days_between(ef[act_id], min_succ_es, work_days, holidays, extra_work) - 1
            else:
                ff = 0
        else:
            ff = tf
        act.free_float = max(ff, 0)

        # Store computed dates on the activity
        act.early_start = es.get(act_id)
        act.early_finish = ef.get(act_id)
        act.late_start = ls.get(act_id)
        act.late_finish = lf.get(act_id)

    # Build result
    result.activities = activities
    result.critical_ids = [aid for aid in topo_order if activities[aid].is_critical]

    return result
