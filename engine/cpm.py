"""Critical Path Method (CPM) scheduling engine.

Implements forward pass, backward pass, float calculation,
and critical path identification for all four dependency types
(FS, SS, FF, SF) with lag support.
"""

from datetime import date, timedelta
from typing import Dict, List, Optional, Tuple

import networkx as nx
from sqlalchemy.orm import Session

from db.models import Activity, Dependency, Project
from engine.scheduler import CalendarCache, schedule_add_days, schedule_next_working_day


class CPMError(Exception):
    """Raised when CPM calculation encounters an error."""
    pass


class CPMResult:
    """Holds the results of a CPM calculation."""

    def __init__(self):
        self.early_start: Dict[int, date] = {}
        self.early_finish: Dict[int, date] = {}
        self.late_start: Dict[int, date] = {}
        self.late_finish: Dict[int, date] = {}
        self.total_float: Dict[int, int] = {}
        self.free_float: Dict[int, int] = {}
        self.is_critical: Dict[int, bool] = {}
        self.critical_path: List[int] = []
        self.project_finish: Optional[date] = None
        self.errors: List[str] = []


def run_cpm(session: Session, project_id: int) -> CPMResult:
    """Run the full CPM calculation for a project.

    Steps:
    1. Build dependency graph
    2. Check for circular dependencies
    3. Forward pass (Early Start / Early Finish)
    4. Backward pass (Late Start / Late Finish)
    5. Float calculation
    6. Identify critical path
    7. Persist computed dates back to Activity rows
    """
    result = CPMResult()
    project = session.get(Project, project_id)
    if not project:
        result.errors.append(f"Project {project_id} not found")
        return result

    # Load calendar cache
    cal_cache = CalendarCache(session)

    # Load activities and dependencies
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(Activity.wbs_node.has(project_id=project_id))
        .all()
    )

    if not activities:
        result.errors.append("No activities found in project")
        return result

    act_map: Dict[int, Activity] = {a.id: a for a in activities}
    dependencies = (
        session.query(Dependency)
        .filter(
            Dependency.predecessor_id.in_(act_map.keys()),
            Dependency.successor_id.in_(act_map.keys()),
        )
        .all()
    )

    # Build directed graph
    G = nx.DiGraph()
    for a in activities:
        G.add_node(a.id)
    for dep in dependencies:
        G.add_edge(dep.predecessor_id, dep.successor_id, dep=dep)

    # Check for cycles
    if not nx.is_directed_acyclic_graph(G):
        cycles = list(nx.simple_cycles(G))
        cycle_str = ", ".join(
            " -> ".join(act_map[n].activity_code for n in c) for c in cycles[:3]
        )
        result.errors.append(f"Circular dependencies detected: {cycle_str}")
        return result

    # Topological sort
    topo_order = list(nx.topological_sort(G))

    # --- Forward Pass ---
    project_start = project.start_date
    es: Dict[int, date] = {}
    ef: Dict[int, date] = {}

    for act_id in topo_order:
        act = act_map[act_id]
        cal_id = act.calendar_id
        dur = act.duration or 0

        # If activity has actual start/finish, use them
        if act.actual_start:
            es[act_id] = act.actual_start
            if act.actual_finish:
                ef[act_id] = act.actual_finish
            elif dur == 0:
                ef[act_id] = es[act_id]
            else:
                ef[act_id] = schedule_add_days(es[act_id], dur - 1, cal_id, cal_cache)
            continue

        # Collect constraints from predecessors
        start_constraints = []  # dates that constrain ES directly (FS, SS)
        finish_constraints = []  # dates that constrain EF directly (FF, SF)

        for pred_id, _, data in G.in_edges(act_id, data=True):
            dep: Dependency = data["dep"]
            p_es = es.get(pred_id)
            p_ef = ef.get(pred_id)
            if p_es is None or p_ef is None:
                continue

            lag = dep.lag or 0

            if dep.dependency_type == "FS":
                # Successor starts after predecessor finishes + lag
                base = schedule_add_days(p_ef, 1, cal_id, cal_cache)
                d = schedule_add_days(base, lag, cal_id, cal_cache) if lag else base
                start_constraints.append(d)

            elif dep.dependency_type == "SS":
                # Successor starts when predecessor starts + lag
                d = schedule_add_days(p_es, lag, cal_id, cal_cache) if lag else p_es
                start_constraints.append(d)

            elif dep.dependency_type == "FF":
                # Successor finishes when predecessor finishes + lag
                d = schedule_add_days(p_ef, lag, cal_id, cal_cache) if lag else p_ef
                finish_constraints.append(d)

            elif dep.dependency_type == "SF":
                # Successor finishes when predecessor starts + lag
                d = schedule_add_days(p_es, lag, cal_id, cal_cache) if lag else p_es
                finish_constraints.append(d)

        # Compute ES from start constraints
        if start_constraints:
            es_from_start = max(start_constraints)
        else:
            es_from_start = None

        # Compute ES implied by finish constraints: ES = constrained_EF - duration + 1
        if finish_constraints:
            required_ef = max(finish_constraints)
            if dur > 0:
                es_from_finish = schedule_add_days(required_ef, -(dur - 1), cal_id, cal_cache)
            else:
                es_from_finish = required_ef  # Milestone: ES = EF
        else:
            es_from_finish = None

        # Take the latest ES from all constraints
        candidates = [d for d in [es_from_start, es_from_finish] if d is not None]
        if candidates:
            es[act_id] = schedule_next_working_day(max(candidates), cal_id, cal_cache)
        else:
            # No predecessors: use planned_start as constraint if available
            start_constraint = act.planned_start or project_start
            es[act_id] = schedule_next_working_day(start_constraint, cal_id, cal_cache)

        # Compute Early Finish
        if dur == 0:
            # Milestone: EF = ES, but also honor finish constraints
            ef_candidate = es[act_id]
            if finish_constraints:
                required_ef = max(finish_constraints)
                if required_ef > ef_candidate:
                    ef_candidate = required_ef
                    es[act_id] = ef_candidate  # milestone ES = EF
            ef[act_id] = ef_candidate
        else:
            ef[act_id] = schedule_add_days(es[act_id], dur - 1, cal_id, cal_cache)

    # Project finish = max of all early finishes
    result.project_finish = max(ef.values()) if ef else project_start

    # --- Backward Pass ---
    ls: Dict[int, date] = {}
    lf: Dict[int, date] = {}
    project_end = result.project_finish

    for act_id in reversed(topo_order):
        act = act_map[act_id]
        cal_id = act.calendar_id
        dur = act.duration or 0

        # Collect constraints from successors
        finish_constraints_bw = []  # constrain LF directly (FS, FF)
        start_constraints_bw = []   # constrain LS directly (SS, SF)

        for _, succ_id, data in G.out_edges(act_id, data=True):
            dep: Dependency = data["dep"]
            s_ls = ls.get(succ_id)
            s_lf = lf.get(succ_id)
            if s_ls is None or s_lf is None:
                continue

            lag = dep.lag or 0

            if dep.dependency_type == "FS":
                # Pred must finish before succ starts: LF <= succ_LS - 1 - lag
                d = schedule_add_days(s_ls, -1, cal_id, cal_cache)
                d = schedule_add_days(d, -lag, cal_id, cal_cache) if lag else d
                finish_constraints_bw.append(d)

            elif dep.dependency_type == "SS":
                # Pred must start when/before succ starts: LS <= succ_LS - lag
                d = schedule_add_days(s_ls, -lag, cal_id, cal_cache) if lag else s_ls
                start_constraints_bw.append(d)

            elif dep.dependency_type == "FF":
                # Pred must finish when/before succ finishes: LF <= succ_LF - lag
                d = schedule_add_days(s_lf, -lag, cal_id, cal_cache) if lag else s_lf
                finish_constraints_bw.append(d)

            elif dep.dependency_type == "SF":
                # Pred must start when/before succ finishes: LS <= succ_LF - lag
                d = schedule_add_days(s_lf, -lag, cal_id, cal_cache) if lag else s_lf
                start_constraints_bw.append(d)

        # Compute LF from finish constraints
        if finish_constraints_bw:
            lf_from_finish = min(finish_constraints_bw)
        else:
            lf_from_finish = None

        # Compute LF implied by start constraints: LF = constrained_LS + duration - 1
        if start_constraints_bw:
            required_ls = min(start_constraints_bw)
            if dur > 0:
                lf_from_start = schedule_add_days(required_ls, dur - 1, cal_id, cal_cache)
            else:
                lf_from_start = required_ls
        else:
            lf_from_start = None

        # Compute LF: take earliest of finish constraints and project_end
        lf_candidates = [project_end]
        if lf_from_finish is not None:
            lf_candidates.append(lf_from_finish)
        # For start-constrained: compute LF from LS, but also constrain LS by project logic
        if start_constraints_bw:
            required_ls = min(start_constraints_bw)
        else:
            required_ls = None

        lf[act_id] = min(lf_candidates)

        # Compute Late Start
        if dur == 0:
            ls[act_id] = lf[act_id]
        else:
            ls[act_id] = schedule_add_days(lf[act_id], -(dur - 1), cal_id, cal_cache)

        # If SS/SF constrains our start, take the earlier of computed LS and required LS
        if required_ls is not None and required_ls < ls[act_id]:
            ls[act_id] = required_ls

    # --- Float Calculation ---
    from utils.date_utils import get_work_day_set, working_days_between

    for act_id in topo_order:
        act = act_map[act_id]
        cal_id = act.calendar_id
        work_days, holidays, extra_work = cal_cache.get(cal_id)

        # Total float = LS - ES in working days
        if act_id in ls and act_id in es:
            if ls[act_id] >= es[act_id]:
                tf = working_days_between(es[act_id], ls[act_id], work_days, holidays, extra_work)
            else:
                tf = -working_days_between(ls[act_id], es[act_id], work_days, holidays, extra_work)
        else:
            tf = 0

        result.total_float[act_id] = tf
        result.is_critical[act_id] = tf <= 0

        # Free float = min(ES of successors) - EF - 1 working day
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
            ff = result.total_float[act_id]
        result.free_float[act_id] = max(ff, 0)

    # Store results
    result.early_start = es
    result.early_finish = ef
    result.late_start = ls
    result.late_finish = lf

    # Critical path: all activities with zero total float, in topological order
    result.critical_path = [aid for aid in topo_order if result.is_critical.get(aid, False)]

    # --- Persist to DB ---
    for act_id, act in act_map.items():
        act.early_start = es.get(act_id)
        act.early_finish = ef.get(act_id)
        act.late_start = ls.get(act_id)
        act.late_finish = lf.get(act_id)
        act.total_float = result.total_float.get(act_id)
        act.free_float = result.free_float.get(act_id)
        act.is_critical = result.is_critical.get(act_id, False)

    session.commit()
    return result


def _calc_forward_date(
    dep: Dependency,
    pred_es: Optional[date],
    pred_ef: Optional[date],
    cal_id: Optional[int],
    cache: CalendarCache,
) -> Optional[date]:
    """Calculate the constraint date a predecessor imposes on successor's early start.

    Returns the earliest date the successor can begin based on this dependency.
    """
    if pred_es is None or pred_ef is None:
        return None

    lag = dep.lag or 0

    if dep.dependency_type == "FS":
        # Successor starts after predecessor finishes + lag
        # Go forward 1 working day from predecessor's early finish
        base = schedule_add_days(pred_ef, 1, cal_id, cache)
        return schedule_add_days(base, lag, cal_id, cache) if lag else base

    elif dep.dependency_type == "SS":
        # Successor starts when predecessor starts + lag
        base = pred_es
        return schedule_add_days(base, lag, cal_id, cache) if lag else base

    elif dep.dependency_type == "FF":
        # Successor finishes when predecessor finishes + lag
        # This constrains the successor's finish, so we return pred_ef + lag
        # The caller uses this as ES, but for FF we need the engine to handle finish constraint
        # For forward pass: successor EF >= pred_ef + lag => successor ES >= pred_ef + lag - duration + 1
        base = pred_ef
        return schedule_add_days(base, lag, cal_id, cache) if lag else base

    elif dep.dependency_type == "SF":
        # Successor finishes when predecessor starts + lag
        base = pred_es
        return schedule_add_days(base, lag, cal_id, cache) if lag else base

    return None


def _calc_backward_date(
    dep: Dependency,
    succ_ls: Optional[date],
    succ_lf: Optional[date],
    cal_id: Optional[int],
    cache: CalendarCache,
) -> Optional[date]:
    """Calculate the constraint date a successor imposes on predecessor's late finish.

    Returns the latest date the predecessor can finish based on this dependency.
    """
    if succ_ls is None or succ_lf is None:
        return None

    lag = dep.lag or 0

    if dep.dependency_type == "FS":
        # Predecessor must finish before successor starts - lag
        # Go back 1 working day from successor's late start
        base = schedule_add_days(succ_ls, -1, cal_id, cache)
        return schedule_add_days(base, -lag, cal_id, cache) if lag else base

    elif dep.dependency_type == "SS":
        # Predecessor must start before successor starts - lag
        # This constrains predecessor's start => LF = succ_ls - lag + duration - 1
        base = succ_ls
        return schedule_add_days(base, -lag, cal_id, cache) if lag else base

    elif dep.dependency_type == "FF":
        # Predecessor must finish before successor finishes - lag
        base = succ_lf
        return schedule_add_days(base, -lag, cal_id, cache) if lag else base

    elif dep.dependency_type == "SF":
        # Predecessor must start before successor finishes - lag
        base = succ_lf
        return schedule_add_days(base, -lag, cal_id, cache) if lag else base

    return None


def find_critical_paths(session: Session, project_id: int) -> List[List[int]]:
    """Find all distinct critical paths through the network.

    Returns list of paths, where each path is a list of activity IDs.
    """
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(Activity.wbs_node.has(project_id=project_id))
        .filter(Activity.is_critical == True)
        .all()
    )

    if not activities:
        return []

    act_ids = {a.id for a in activities}
    dependencies = (
        session.query(Dependency)
        .filter(
            Dependency.predecessor_id.in_(act_ids),
            Dependency.successor_id.in_(act_ids),
        )
        .all()
    )

    # Build subgraph of critical activities
    G = nx.DiGraph()
    for a in activities:
        G.add_node(a.id)
    for dep in dependencies:
        G.add_edge(dep.predecessor_id, dep.successor_id)

    # Find start nodes (no predecessors in critical subgraph) and end nodes
    start_nodes = [n for n in G.nodes() if G.in_degree(n) == 0]
    end_nodes = [n for n in G.nodes() if G.out_degree(n) == 0]

    # Find all paths from any start to any end
    all_paths = []
    for s in start_nodes:
        for e in end_nodes:
            for path in nx.all_simple_paths(G, s, e):
                all_paths.append(path)

    return all_paths


def get_bottlenecks(session: Session, project_id: int, top_n: int = 10) -> List[dict]:
    """Identify scheduling bottlenecks.

    Bottleneck score is based on:
    - Fan-out (number of successors)
    - Being on critical path
    - Low or negative float
    - Resource loading
    """
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(Activity.wbs_node.has(project_id=project_id))
        .all()
    )

    act_map = {a.id: a for a in activities}
    dependencies = (
        session.query(Dependency)
        .filter(Dependency.predecessor_id.in_(act_map.keys()))
        .all()
    )

    # Count successors per activity
    succ_count: Dict[int, int] = {}
    for dep in dependencies:
        succ_count[dep.predecessor_id] = succ_count.get(dep.predecessor_id, 0) + 1

    # Map successor names for detail display
    succ_names: Dict[int, list] = {}
    for dep in dependencies:
        s = act_map.get(dep.successor_id)
        if s:
            succ_names.setdefault(dep.predecessor_id, []).append(
                f"{s.activity_code} — {s.name}"
            )

    bottlenecks = []
    for act in activities:
        score = 0.0
        reasons = []
        score_breakdown = {}

        # Fan-out score
        fan_out = succ_count.get(act.id, 0)
        if fan_out >= 3:
            pts = fan_out * 2
            score += pts
            reasons.append(f"High fan-out ({fan_out} successors)")
            score_breakdown["Fan-out"] = pts

        # Critical path
        if act.is_critical:
            score += 10
            reasons.append("On critical path")
            score_breakdown["Critical path"] = 10

        # Float
        if act.total_float is not None:
            if act.total_float < 0:
                pts = abs(act.total_float) * 3
                score += pts
                reasons.append(f"Negative float ({act.total_float}d)")
                score_breakdown["Negative float"] = pts
            elif act.total_float == 0:
                score += 5
                reasons.append("Zero float")
                score_breakdown["Zero float"] = 5

        # Long duration on critical path
        if act.is_critical and act.duration and act.duration >= 10:
            pts = act.duration * 0.5
            score += pts
            reasons.append(f"Long critical activity ({act.duration}d)")
            score_breakdown["Long duration"] = pts

        # Resource overloading (count assignments)
        num_resources = len(act.resource_assignments)
        if num_resources >= 3:
            pts = num_resources * 1.5
            score += pts
            reasons.append(f"Heavy resource use ({num_resources} resources)")
            score_breakdown["Resource load"] = pts

        if score > 0:
            # Build plain-English explanation
            explanation = _build_bottleneck_explanation(
                act, fan_out, succ_names.get(act.id, []), score_breakdown,
            )
            bottlenecks.append({
                "activity_id": act.id,
                "activity_code": act.activity_code,
                "activity_name": act.name,
                "score": round(score, 1),
                "reasons": reasons,
                "score_breakdown": score_breakdown,
                "total_float": act.total_float,
                "is_critical": act.is_critical,
                "fan_out": fan_out,
                "duration": act.duration,
                "early_start": act.early_start or act.planned_start,
                "early_finish": act.early_finish or act.planned_finish,
                "successor_names": succ_names.get(act.id, []),
                "explanation": explanation,
            })

    bottlenecks.sort(key=lambda x: x["score"], reverse=True)
    return bottlenecks[:top_n]


def _build_bottleneck_explanation(act, fan_out, succ_list, breakdown):
    """Generate a human-readable explanation for why an activity is a bottleneck."""
    code = act.activity_code
    name = act.name
    dur = act.duration or 0
    tf = act.total_float
    parts = []

    # Opening line
    if act.is_critical and tf is not None and tf <= 0:
        parts.append(
            f"**{code}** \"{name}\" sits on the **critical path** with "
            f"{'**negative' if tf < 0 else '**zero'} float ({tf}d)**. "
            f"Any delay to this activity will directly push out the project finish date."
        )
    elif act.is_critical:
        parts.append(
            f"**{code}** \"{name}\" is on the **critical path**. "
            f"Delays here risk extending the overall project duration."
        )
    else:
        parts.append(
            f"**{code}** \"{name}\" is a near-critical activity with "
            f"only **{tf}d** of float remaining."
        )

    # Duration risk
    if dur >= 30:
        parts.append(
            f"At **{dur} working days**, this is a long-duration activity — "
            f"the longer an activity runs, the more exposure it has to delays from "
            f"weather, material shortages, labour issues, or scope changes."
        )
    elif dur >= 10:
        parts.append(
            f"With a **{dur}-day duration**, this activity has moderate schedule exposure."
        )

    # Fan-out / cascade risk
    if fan_out >= 3:
        succ_preview = succ_list[:4]
        succ_text = ", ".join(f"*{s}*" for s in succ_preview)
        if len(succ_list) > 4:
            succ_text += f", and {len(succ_list) - 4} more"
        parts.append(
            f"**{fan_out} downstream activities** depend on this one completing on time: "
            f"{succ_text}. A slip here cascades to all of them."
        )
    elif fan_out == 2:
        parts.append(
            f"Two successor activities depend on this one. "
            f"A delay will propagate downstream."
        )
    elif fan_out == 1:
        parts.append(
            f"One successor activity directly depends on this completing on time."
        )

    # Negative float warning
    if tf is not None and tf < 0:
        parts.append(
            f"**Already behind schedule** — the negative float of **{tf}d** means the project "
            f"finish date has already been impacted. Recovery actions (crashing, fast-tracking, "
            f"or scope reduction) should be evaluated immediately."
        )

    # Recommendation
    recs = []
    if dur >= 20 and act.is_critical:
        recs.append("consider breaking this into shorter sub-activities for tighter monitoring")
    if fan_out >= 3:
        recs.append("ensure all predecessor hand-offs are confirmed before this activity starts")
    if act.is_critical and (tf is not None and tf == 0):
        recs.append("assign experienced resources and maintain a daily progress check")
    if tf is not None and tf < 0:
        recs.append("evaluate crashing (adding resources) or fast-tracking (overlapping with successors)")

    if recs:
        rec_text = "; ".join(recs)
        parts.append(f"**Recommendation:** {rec_text}.")

    return "\n\n".join(parts)
