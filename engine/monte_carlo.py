"""Monte Carlo Simulation Engine for Schedule Risk Analysis.

Runs N iterations of the CPM forward pass with randomized activity durations
drawn from triangular/PERT distributions. Produces:
- Project finish date probability distribution (P50, P80, P95)
- Per-activity criticality index (% of iterations on critical path)
- Sensitivity analysis (tornado chart data)
- Risk-adjusted schedule dates
"""

import math
import random
from collections import defaultdict
from datetime import date, timedelta
from typing import Dict, List, Optional, Tuple

import numpy as np
from sqlalchemy.orm import Session

from db.models import Activity, Dependency, Project, WBSNode
from engine.scheduler import CalendarCache, schedule_add_days, schedule_next_working_day


class MonteCarloResult:
    """Holds Monte Carlo simulation results."""

    def __init__(self):
        self.iterations: int = 0
        self.finish_dates: List[date] = []
        self.finish_days: List[int] = []  # Working days from project start
        self.p50_finish: Optional[date] = None
        self.p80_finish: Optional[date] = None
        self.p95_finish: Optional[date] = None
        self.deterministic_finish: Optional[date] = None
        self.mean_finish: Optional[date] = None
        self.std_dev_days: float = 0.0

        # Per-activity results
        self.criticality_index: Dict[int, float] = {}  # activity_id -> % on critical path
        self.sensitivity_index: Dict[int, float] = {}  # activity_id -> correlation to finish
        self.avg_early_finish: Dict[int, date] = {}
        self.p80_early_finish: Dict[int, date] = {}

        # Metadata
        self.activity_names: Dict[int, str] = {}
        self.activity_codes: Dict[int, str] = {}
        self.errors: List[str] = []


def _pert_sample(optimistic: float, most_likely: float, pessimistic: float) -> float:
    """Sample from a PERT (modified beta) distribution.

    PERT gives more weight to the most_likely value than a simple triangular.
    Uses the 4-point weighting: mean = (o + 4*m + p) / 6
    """
    if optimistic >= pessimistic:
        return most_likely

    # PERT uses Beta distribution parameters derived from the three-point estimate
    # Lambda = 4 (standard PERT weighting)
    lam = 4
    mu = (optimistic + lam * most_likely + pessimistic) / (lam + 2)

    # Prevent division by zero
    if pessimistic == optimistic:
        return most_likely

    # Alpha and beta for the Beta distribution
    a1 = (mu - optimistic) / (pessimistic - optimistic)
    if a1 <= 0 or a1 >= 1:
        # Fallback to triangular
        return random.triangular(optimistic, pessimistic, most_likely)

    alpha = a1 * (2 * most_likely - optimistic - pessimistic) / (most_likely - mu)
    if alpha <= 0:
        return random.triangular(optimistic, pessimistic, most_likely)

    beta = alpha * (pessimistic - mu) / (mu - optimistic)
    if beta <= 0:
        return random.triangular(optimistic, pessimistic, most_likely)

    sample = np.random.beta(alpha, beta)
    return optimistic + sample * (pessimistic - optimistic)


def _estimate_three_point(duration: int, uncertainty: float = 0.3) -> Tuple[float, float, float]:
    """Generate three-point estimate from a single duration.

    Args:
        duration: Original (most likely) duration in working days
        uncertainty: Uncertainty factor (0.0 to 1.0). Default 0.3 = ±30%.

    Returns:
        (optimistic, most_likely, pessimistic) tuple
    """
    if duration <= 0:
        return (0, 0, 0)

    d = float(duration)
    # Optimistic: compress by uncertainty factor (activities can finish early)
    optimistic = max(1, d * (1 - uncertainty * 0.7))  # Less room to be early than late
    # Pessimistic: expand by uncertainty factor (more room to be late — asymmetric)
    pessimistic = d * (1 + uncertainty * 1.3)

    return (optimistic, d, pessimistic)


def run_monte_carlo(
    session: Session,
    project_id: int,
    iterations: int = 1000,
    uncertainty: float = 0.3,
    seed: Optional[int] = None,
) -> MonteCarloResult:
    """Run Monte Carlo simulation on a project schedule.

    Args:
        session: Database session
        project_id: Project to simulate
        iterations: Number of simulation iterations (500-10000)
        uncertainty: Duration uncertainty factor (0.1=low, 0.3=medium, 0.5=high)
        seed: Random seed for reproducibility

    Returns:
        MonteCarloResult with probability distributions and sensitivity data
    """
    result = MonteCarloResult()
    result.iterations = iterations

    if seed is not None:
        random.seed(seed)
        np.random.seed(seed)

    # Load project
    project = session.get(Project, project_id)
    if not project:
        result.errors.append(f"Project {project_id} not found")
        return result

    # Load activities
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )

    if not activities:
        result.errors.append("No activities found")
        return result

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

    # Build lookup structures
    act_map = {a.id: a for a in activities}
    for a in activities:
        result.activity_names[a.id] = a.name
        result.activity_codes[a.id] = a.activity_code

    # Build predecessor map: successor_id -> [(pred_id, type, lag)]
    pred_map: Dict[int, List[Tuple[int, str, int]]] = defaultdict(list)
    succ_map: Dict[int, List[int]] = defaultdict(list)
    for dep in dependencies:
        pred_map[dep.successor_id].append(
            (dep.predecessor_id, dep.dependency_type, dep.lag or 0)
        )
        succ_map[dep.predecessor_id].append(dep.successor_id)

    # Topological sort
    import networkx as nx
    G = nx.DiGraph()
    for a in activities:
        G.add_node(a.id)
    for dep in dependencies:
        G.add_edge(dep.predecessor_id, dep.successor_id)

    try:
        topo_order = list(nx.topological_sort(G))
    except nx.NetworkXUnfeasible:
        result.errors.append("Circular dependency detected — cannot simulate")
        return result

    # Calendar cache for date arithmetic
    cal_cache = CalendarCache(session)

    # Determine project start
    project_start = project.start_date or min(
        a.planned_start or a.early_start or date(2020, 1, 1) for a in activities
    )

    # Deterministic finish (from current CPM)
    result.deterministic_finish = max(
        (a.early_finish or a.planned_finish or project_start for a in activities),
        default=project_start,
    )

    # Pre-compute three-point estimates for each activity
    three_point = {}
    for a in activities:
        dur = a.duration or 0
        three_point[a.id] = _estimate_three_point(dur, uncertainty)

    # ── Run Simulations ──────────────────────────────────────────────────
    all_finish_dates = []
    all_finish_days = []
    critical_counts = defaultdict(int)  # activity_id -> times on critical path
    activity_finish_days = defaultdict(list)  # activity_id -> [finish_day per iteration]

    for iteration in range(iterations):
        # Sample durations
        sampled_durations = {}
        for a_id, (opt, ml, pess) in three_point.items():
            if ml <= 0:
                sampled_durations[a_id] = 0
            else:
                sampled_durations[a_id] = max(0, round(_pert_sample(opt, ml, pess)))

        # Forward pass (simplified — uses working days arithmetic)
        es = {}  # early start (working days from project_start)
        ef = {}  # early finish

        for a_id in topo_order:
            dur = sampled_durations.get(a_id, act_map[a_id].duration or 0)

            # Find earliest start from predecessors
            candidates = []
            for pred_id, dep_type, lag in pred_map.get(a_id, []):
                p_ef = ef.get(pred_id, 0)
                p_es = es.get(pred_id, 0)

                if dep_type == "FS":
                    candidates.append(p_ef + lag + 1)
                elif dep_type == "SS":
                    candidates.append(p_es + lag)
                elif dep_type == "FF":
                    # FF constrains finish, derive start
                    constrained_ef = p_ef + lag
                    if dur > 0:
                        candidates.append(constrained_ef - dur + 1)
                    else:
                        candidates.append(constrained_ef)
                elif dep_type == "SF":
                    constrained_ef = p_es + lag
                    if dur > 0:
                        candidates.append(constrained_ef - dur + 1)
                    else:
                        candidates.append(constrained_ef)

            if candidates:
                es[a_id] = max(candidates)
            else:
                es[a_id] = 0  # Start at project start

            ef[a_id] = es[a_id] + max(0, dur - 1) if dur > 0 else es[a_id]

        # Project finish = max EF
        project_finish_day = max(ef.values()) if ef else 0
        all_finish_days.append(project_finish_day)

        # Convert to actual date
        finish_date = schedule_add_days(
            project_start, project_finish_day,
            activities[0].calendar_id, cal_cache,
        ) if project_finish_day > 0 else project_start
        all_finish_dates.append(finish_date)

        # Track per-activity finish days for sensitivity
        for a_id in act_ids:
            activity_finish_days[a_id].append(ef.get(a_id, 0))

        # Identify critical path for this iteration (zero float activities)
        # Simple heuristic: activities whose EF == project_finish_day
        # or that are on the longest path
        _identify_iteration_critical(
            topo_order, es, ef, project_finish_day,
            pred_map, sampled_durations, act_map, critical_counts,
        )

    # ── Compute Statistics ────────────────────────────────────────────────
    result.finish_dates = sorted(all_finish_dates)
    result.finish_days = sorted(all_finish_days)

    n = len(result.finish_dates)
    result.p50_finish = result.finish_dates[int(n * 0.50)]
    result.p80_finish = result.finish_dates[int(min(n - 1, n * 0.80))]
    result.p95_finish = result.finish_dates[int(min(n - 1, n * 0.95))]
    result.mean_finish = result.finish_dates[int(n * 0.50)]  # Approximate

    day_values = np.array(all_finish_days)
    result.std_dev_days = float(np.std(day_values))

    # Criticality index: % of iterations each activity was on critical path
    for a_id in act_ids:
        result.criticality_index[a_id] = round(
            critical_counts[a_id] / iterations * 100, 1
        )

    # Sensitivity index: correlation between activity duration and project finish
    finish_arr = np.array(all_finish_days, dtype=float)
    for a_id in act_ids:
        af_arr = np.array(activity_finish_days[a_id], dtype=float)
        if np.std(af_arr) > 0 and np.std(finish_arr) > 0:
            corr = np.corrcoef(af_arr, finish_arr)[0, 1]
            result.sensitivity_index[a_id] = round(abs(corr) * 100, 1)
        else:
            result.sensitivity_index[a_id] = 0.0

    return result


def _identify_iteration_critical(
    topo_order, es, ef, project_finish_day,
    pred_map, durations, act_map, critical_counts,
):
    """Backward pass to identify critical activities in one iteration."""
    ls = {}
    lf = {}

    for a_id in reversed(topo_order):
        dur = durations.get(a_id, act_map[a_id].duration or 0)

        # Find successors' constraints
        # We need succ_map — reconstruct from pred_map
        # LF = min(successor LS - lag) for FS deps
        lf[a_id] = project_finish_day  # default

        for a_id_s, preds in pred_map.items():
            for pred_id, dep_type, lag in preds:
                if pred_id == a_id:
                    s_ls = ls.get(a_id_s, project_finish_day)
                    s_lf = lf.get(a_id_s, project_finish_day)

                    if dep_type == "FS":
                        constraint = s_ls - lag - 1
                    elif dep_type == "SS":
                        constraint = s_ls - lag + (dur - 1) if dur > 0 else s_ls - lag
                    elif dep_type == "FF":
                        constraint = s_lf - lag
                    elif dep_type == "SF":
                        constraint = s_lf - lag + (dur - 1) if dur > 0 else s_lf - lag
                    else:
                        constraint = project_finish_day

                    lf[a_id] = min(lf[a_id], constraint)

        ls[a_id] = lf[a_id] - max(0, dur - 1) if dur > 0 else lf[a_id]

    # Activities with zero total float are critical
    for a_id in topo_order:
        total_float = ls[a_id] - es.get(a_id, 0)
        if total_float <= 0:
            critical_counts[a_id] += 1
