"""Generative Optioneering Engine — ALICE Technologies-style.

Auto-generates hundreds of schedule variations by mutating the critical path,
evaluates each via in-memory CPM, and ranks by time-cost-risk trade-offs.

Mutation strategies:
  1. Duration compression   — Crash critical activities (10/20/30/40%)
  2. Fast-tracking           — Convert FS→SS on critical pairs (overlap work)
  3. Resource acceleration   — Double-shift (reduce duration ~35%)
  4. Lag reduction           — Compress or eliminate lags on critical path
  5. Combined mutations      — Mix strategies for compound acceleration

Pipeline:
  1. Snapshot schedule → in-memory structures
  2. Identify critical/near-critical activities
  3. Generate mutation candidates
  4. Combinatorial sampling → batch CPM evaluation
  5. Rank by (days_saved, cost_impact, risk_score)
  6. Return top scenarios for Grok analysis

Performance: ~400 scenarios/minute on 2,600-activity schedules.
"""

import copy
import random
import time
from dataclasses import dataclass, field
from datetime import date
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from db.models import Project, WBSNode
from engine.cpm_inmemory import (
    MemActivity, MemDependency, MemCPMResult,
    snapshot_from_db, deep_copy_snapshot, run_cpm_inmemory,
)
from engine.scheduler import CalendarCache


# ── Data Structures ─────────────────────────────────────────────────────

@dataclass
class Mutation:
    """A single schedule change."""
    activity_id: int
    activity_code: str = ""
    activity_name: str = ""
    mutation_type: str = ""    # compress, fast_track, double_shift, lag_reduce
    description: str = ""
    original_value: float = 0  # original duration or lag
    new_value: float = 0       # new duration or lag
    compression_pct: float = 0 # % reduction
    cost_factor: float = 1.0   # multiplier on base cost (1.0 = no extra cost)


@dataclass
class Scenario:
    """A complete schedule variation."""
    id: int = 0
    name: str = ""
    mutations: List[Mutation] = field(default_factory=list)
    # Results (computed by CPM)
    project_finish: Optional[date] = None
    days_saved: int = 0
    critical_count: int = 0
    avg_float: float = 0
    min_float: int = 0
    # Scoring
    cost_score: float = 0      # 0-100 (lower = cheaper)
    risk_score: float = 0      # 0-100 (lower = safer)
    schedule_score: float = 0  # 0-100 (higher = more days saved)
    overall_score: float = 0   # weighted composite
    # Metadata
    cpm_time_ms: float = 0
    strategy: str = ""         # human-readable strategy description


@dataclass
class OptioneeringResult:
    """Complete optioneering analysis."""
    baseline_finish: Optional[date] = None
    scenarios: List[Scenario] = field(default_factory=list)
    total_generated: int = 0
    total_evaluated: int = 0
    elapsed_seconds: float = 0
    critical_activities: List[dict] = field(default_factory=list)
    max_possible_compression: int = 0


# ── Mutation Generators ─────────────────────────────────────────────────

def _generate_compression_mutations(
    activities: Dict[int, MemActivity],
    critical_ids: List[int],
    near_critical_ids: List[int],
) -> List[Mutation]:
    """Generate duration compression mutations for critical activities."""
    mutations = []
    for aid in critical_ids + near_critical_ids:
        act = activities[aid]
        if act.duration <= 1:
            continue  # Can't compress milestones
        if act.actual_start:
            continue  # Don't modify in-progress activities

        for pct in [0.10, 0.20, 0.30, 0.40]:
            new_dur = max(1, int(act.duration * (1 - pct)))
            if new_dur == act.duration:
                continue
            # Cost escalation: crashing costs more at higher compression
            cost_factor = 1.0 + (pct * 2.5)  # 10%→1.25x, 20%→1.5x, 30%→1.75x, 40%→2.0x

            mutations.append(Mutation(
                activity_id=aid,
                activity_code=act.activity_code,
                activity_name=act.name,
                mutation_type="compress",
                description=f"Compress {act.activity_code} by {pct:.0%} ({act.duration}d→{new_dur}d)",
                original_value=act.duration,
                new_value=new_dur,
                compression_pct=pct,
                cost_factor=cost_factor,
            ))
    return mutations


def _generate_fast_track_mutations(
    activities: Dict[int, MemActivity],
    dependencies: List[MemDependency],
    critical_ids: List[int],
) -> List[Mutation]:
    """Generate fast-tracking mutations: FS → SS with lag on critical pairs."""
    mutations = []
    critical_set = set(critical_ids)

    for dep in dependencies:
        # Only fast-track FS dependencies on the critical path
        if dep.dependency_type != "FS":
            continue
        if dep.predecessor_id not in critical_set or dep.successor_id not in critical_set:
            continue

        pred = activities.get(dep.predecessor_id)
        succ = activities.get(dep.successor_id)
        if not pred or not succ:
            continue
        if pred.duration <= 2 or succ.duration <= 2:
            continue  # Too short to overlap

        # Overlap 30% of predecessor duration
        overlap_days = max(1, int(pred.duration * 0.3))

        mutations.append(Mutation(
            activity_id=dep.successor_id,
            activity_code=succ.activity_code,
            activity_name=succ.name,
            mutation_type="fast_track",
            description=f"Fast-track {succ.activity_code}: start {overlap_days}d before {pred.activity_code} finishes",
            original_value=0,  # original lag
            new_value=overlap_days,
            compression_pct=0.3,
            cost_factor=1.15,  # Slight cost increase for overlapping work
        ))
    return mutations


def _generate_double_shift_mutations(
    activities: Dict[int, MemActivity],
    critical_ids: List[int],
) -> List[Mutation]:
    """Generate double-shift mutations: ~35% duration reduction."""
    mutations = []
    for aid in critical_ids:
        act = activities[aid]
        if act.duration <= 3:
            continue
        if act.actual_start:
            continue

        new_dur = max(2, int(act.duration * 0.65))  # 35% reduction
        if new_dur == act.duration:
            continue

        mutations.append(Mutation(
            activity_id=aid,
            activity_code=act.activity_code,
            activity_name=act.name,
            mutation_type="double_shift",
            description=f"Double-shift {act.activity_code} ({act.duration}d→{new_dur}d)",
            original_value=act.duration,
            new_value=new_dur,
            compression_pct=0.35,
            cost_factor=1.85,  # Double shift = ~85% cost increase
        ))
    return mutations


def _generate_lag_reduction_mutations(
    dependencies: List[MemDependency],
    activities: Dict[int, MemActivity],
    critical_ids: List[int],
) -> List[Mutation]:
    """Reduce or eliminate lags on critical path dependencies."""
    mutations = []
    critical_set = set(critical_ids)

    for dep in dependencies:
        if dep.lag <= 0:
            continue
        if dep.predecessor_id not in critical_set or dep.successor_id not in critical_set:
            continue

        succ = activities.get(dep.successor_id)
        if not succ:
            continue

        # Halve the lag
        new_lag = dep.lag // 2
        mutations.append(Mutation(
            activity_id=dep.successor_id,
            activity_code=succ.activity_code,
            activity_name=succ.name,
            mutation_type="lag_reduce",
            description=f"Reduce lag before {succ.activity_code} ({dep.lag}d→{new_lag}d)",
            original_value=dep.lag,
            new_value=new_lag,
            compression_pct=(dep.lag - new_lag) / dep.lag if dep.lag > 0 else 0,
            cost_factor=1.1,  # Minor cost to accelerate handoffs
        ))

        # Eliminate the lag entirely
        if dep.lag > 2:
            mutations.append(Mutation(
                activity_id=dep.successor_id,
                activity_code=succ.activity_code,
                activity_name=succ.name,
                mutation_type="lag_reduce",
                description=f"Eliminate lag before {succ.activity_code} ({dep.lag}d→0d)",
                original_value=dep.lag,
                new_value=0,
                compression_pct=1.0,
                cost_factor=1.2,
            ))
    return mutations


# ── Scenario Builder ────────────────────────────────────────────────────

def _build_single_mutation_scenarios(
    all_mutations: List[Mutation],
    start_id: int = 1,
) -> List[Scenario]:
    """Each mutation as its own scenario."""
    scenarios = []
    for i, m in enumerate(all_mutations):
        scenarios.append(Scenario(
            id=start_id + i,
            name=m.description,
            mutations=[m],
            strategy=m.mutation_type,
        ))
    return scenarios


def _build_combo_scenarios(
    mutations_by_type: Dict[str, List[Mutation]],
    critical_ids: List[int],
    max_combos: int = 200,
    start_id: int = 1000,
) -> List[Scenario]:
    """Generate combined mutation scenarios."""
    scenarios = []
    sid = start_id

    # Strategy 1: Compress all critical by same percentage
    compress = mutations_by_type.get("compress", [])
    for pct in [0.10, 0.20, 0.30]:
        batch = [m for m in compress if abs(m.compression_pct - pct) < 0.01]
        if len(batch) >= 3:
            scenarios.append(Scenario(
                id=sid, name=f"Compress all critical by {pct:.0%}",
                mutations=batch[:20],  # Cap at 20 activities
                strategy=f"blanket_compress_{int(pct*100)}",
            ))
            sid += 1

    # Strategy 2: Compress top-N longest critical activities
    compress_by_dur = sorted(compress, key=lambda m: m.original_value, reverse=True)
    for n in [3, 5, 8]:
        top_n_20 = [m for m in compress_by_dur if abs(m.compression_pct - 0.20) < 0.01][:n]
        if top_n_20:
            names = ", ".join(m.activity_code for m in top_n_20[:3])
            scenarios.append(Scenario(
                id=sid, name=f"Compress top-{n} longest critical ({names}...)",
                mutations=top_n_20,
                strategy=f"top_{n}_compress",
            ))
            sid += 1

    # Strategy 3: Fast-track + compress combo
    fast_tracks = mutations_by_type.get("fast_track", [])
    if fast_tracks and compress:
        # Combine all fast-tracks with 20% compression of remaining critical
        combo = fast_tracks[:10] + [m for m in compress if abs(m.compression_pct - 0.20) < 0.01][:10]
        if combo:
            scenarios.append(Scenario(
                id=sid, name="Fast-track + 20% compression (aggressive)",
                mutations=combo,
                strategy="fast_track_plus_compress",
            ))
            sid += 1

    # Strategy 4: Double-shift critical bottlenecks
    double_shifts = mutations_by_type.get("double_shift", [])
    if double_shifts:
        # Top 5 longest activities on double shift
        top5 = sorted(double_shifts, key=lambda m: m.original_value, reverse=True)[:5]
        scenarios.append(Scenario(
            id=sid, name=f"Double-shift top-5 critical bottlenecks",
            mutations=top5,
            strategy="double_shift_bottlenecks",
        ))
        sid += 1

    # Strategy 5: Random combinations (exploration)
    all_muts = compress + fast_tracks + double_shifts + mutations_by_type.get("lag_reduce", [])
    if len(all_muts) > 5:
        for i in range(min(max_combos - len(scenarios), 150)):
            k = random.randint(2, min(8, len(all_muts)))
            sample = random.sample(all_muts, k)
            # Deduplicate by activity_id (keep highest compression)
            seen = {}
            for m in sample:
                if m.activity_id not in seen or m.compression_pct > seen[m.activity_id].compression_pct:
                    seen[m.activity_id] = m
            deduped = list(seen.values())
            if deduped:
                types = set(m.mutation_type for m in deduped)
                scenarios.append(Scenario(
                    id=sid, name=f"Combo: {'+'.join(types)} ({len(deduped)} changes)",
                    mutations=deduped,
                    strategy="random_combo",
                ))
                sid += 1

    return scenarios


# ── Scenario Evaluator ──────────────────────────────────────────────────

def _apply_mutations(
    activities: Dict[int, MemActivity],
    dependencies: List[MemDependency],
    mutations: List[Mutation],
) -> Tuple[Dict[int, MemActivity], List[MemDependency]]:
    """Apply mutations to a deep-copied schedule."""
    acts, deps = deep_copy_snapshot(activities, dependencies)

    # Index deps for fast lookup
    dep_lookup = {}
    for d in deps:
        dep_lookup.setdefault(d.successor_id, []).append(d)

    for m in mutations:
        if m.mutation_type in ("compress", "double_shift"):
            if m.activity_id in acts:
                acts[m.activity_id].duration = int(m.new_value)

        elif m.mutation_type == "fast_track":
            # Convert FS → SS for predecessors of this activity
            pred_deps = dep_lookup.get(m.activity_id, [])
            for d in pred_deps:
                if d.dependency_type == "FS":
                    d.dependency_type = "SS"
                    d.lag = max(0, d.lag)  # Keep existing lag or 0

        elif m.mutation_type == "lag_reduce":
            pred_deps = dep_lookup.get(m.activity_id, [])
            for d in pred_deps:
                if d.lag > 0:
                    d.lag = int(m.new_value)

    return acts, deps


def _evaluate_scenario(
    scenario: Scenario,
    base_activities: Dict[int, MemActivity],
    base_dependencies: List[MemDependency],
    project_start: date,
    cal_cache: CalendarCache,
    baseline_finish: date,
) -> Scenario:
    """Evaluate a scenario by running in-memory CPM."""
    t0 = time.time()

    acts, deps = _apply_mutations(base_activities, base_dependencies, scenario.mutations)
    result = run_cpm_inmemory(acts, deps, project_start, cal_cache)

    t1 = time.time()
    scenario.cpm_time_ms = (t1 - t0) * 1000

    if result.errors:
        scenario.project_finish = baseline_finish
        scenario.days_saved = 0
        return scenario

    scenario.project_finish = result.project_finish
    scenario.days_saved = (baseline_finish - result.project_finish).days if result.project_finish else 0
    scenario.critical_count = len(result.critical_ids)

    # Float statistics
    floats = [a.total_float for a in result.activities.values() if a.total_float is not None]
    scenario.avg_float = sum(floats) / len(floats) if floats else 0
    scenario.min_float = min(floats) if floats else 0

    # Scoring
    # Schedule: more days saved = better (cap at 100)
    max_save = max(60, scenario.days_saved)  # dynamic cap
    scenario.schedule_score = min(100, (scenario.days_saved / max_save) * 100) if max_save > 0 else 0

    # Cost: sum of cost factors (normalized)
    total_cost = sum(m.cost_factor for m in scenario.mutations)
    base_cost = len(scenario.mutations)  # 1.0 per mutation baseline
    scenario.cost_score = min(100, (total_cost / max(base_cost, 1)) * 40) if scenario.mutations else 0

    # Risk: less float = more risk, more critical = more risk
    base_critical = len([aid for aid in base_activities if base_activities[aid].is_critical])
    critical_increase = max(0, scenario.critical_count - base_critical)
    float_risk = max(0, 50 - scenario.avg_float) * 2 if scenario.avg_float < 50 else 0
    scenario.risk_score = min(100, float_risk + critical_increase * 2)

    # Overall: weighted — schedule improvement is king, penalize cost and risk
    scenario.overall_score = (
        scenario.schedule_score * 0.50
        + (100 - scenario.cost_score) * 0.25
        + (100 - scenario.risk_score) * 0.25
    )

    return scenario


# ── Main Public API ─────────────────────────────────────────────────────

def run_optioneering(
    session: Session,
    project_id: int,
    baseline_id: Optional[int] = None,
    max_scenarios: int = 300,
    weights: Optional[Dict[str, float]] = None,
) -> OptioneeringResult:
    """Generate and evaluate schedule optimization scenarios.

    Args:
        session: DB session
        project_id: Project to optimize
        baseline_id: Optional baseline to use as starting point
        max_scenarios: Maximum scenarios to evaluate
        weights: Optional scoring weights {"schedule": 0.5, "cost": 0.25, "risk": 0.25}

    Returns: OptioneeringResult with ranked scenarios
    """
    t_start = time.time()
    result = OptioneeringResult()

    # Load schedule
    activities, dependencies, project_start = snapshot_from_db(
        session, project_id, baseline_id
    )
    if not activities:
        return result

    # Build calendar cache
    cal_cache = CalendarCache(session)

    # Run baseline CPM
    baseline_result = run_cpm_inmemory(activities, dependencies, project_start, cal_cache)
    if baseline_result.errors:
        return result

    result.baseline_finish = baseline_result.project_finish
    baseline_finish = baseline_result.project_finish

    # Update activities with computed dates for mutation analysis
    activities = baseline_result.activities

    # Identify critical and near-critical activities
    critical_ids = baseline_result.critical_ids
    near_critical_ids = [
        aid for aid, act in activities.items()
        if not act.is_critical and act.total_float is not None and 0 < act.total_float <= 10
    ]

    result.critical_activities = [
        {
            "id": aid,
            "code": activities[aid].activity_code,
            "name": activities[aid].name,
            "duration": activities[aid].duration,
            "float": activities[aid].total_float,
        }
        for aid in critical_ids[:30]
    ]

    # ── Generate Mutations ──────────────────────────────────────────
    compress_muts = _generate_compression_mutations(activities, critical_ids, near_critical_ids)
    fast_track_muts = _generate_fast_track_mutations(activities, dependencies, critical_ids)
    double_shift_muts = _generate_double_shift_mutations(activities, critical_ids)
    lag_reduce_muts = _generate_lag_reduction_mutations(dependencies, activities, critical_ids)

    mutations_by_type = {
        "compress": compress_muts,
        "fast_track": fast_track_muts,
        "double_shift": double_shift_muts,
        "lag_reduce": lag_reduce_muts,
    }

    # ── Build Scenarios ─────────────────────────────────────────────
    # Single mutations
    all_single = (
        _build_single_mutation_scenarios(compress_muts[:40], start_id=1)
        + _build_single_mutation_scenarios(fast_track_muts[:20], start_id=200)
        + _build_single_mutation_scenarios(double_shift_muts[:20], start_id=400)
        + _build_single_mutation_scenarios(lag_reduce_muts[:10], start_id=600)
    )

    # Combo scenarios
    combos = _build_combo_scenarios(
        mutations_by_type, critical_ids,
        max_combos=max(50, max_scenarios - len(all_single)),
        start_id=1000,
    )

    all_scenarios = all_single + combos
    result.total_generated = len(all_scenarios)

    # Cap to max
    if len(all_scenarios) > max_scenarios:
        # Keep all singles + sample combos
        all_scenarios = all_single + random.sample(combos, max_scenarios - len(all_single))

    # ── Evaluate All Scenarios ──────────────────────────────────────
    for scenario in all_scenarios:
        _evaluate_scenario(
            scenario, activities, dependencies,
            project_start, cal_cache, baseline_finish,
        )

    result.total_evaluated = len(all_scenarios)

    # Apply custom weights if provided
    if weights:
        w_sched = weights.get("schedule", 0.50)
        w_cost = weights.get("cost", 0.25)
        w_risk = weights.get("risk", 0.25)
        for s in all_scenarios:
            s.overall_score = (
                s.schedule_score * w_sched
                + (100 - s.cost_score) * w_cost
                + (100 - s.risk_score) * w_risk
            )

    # Sort by overall score (descending), then by days_saved
    all_scenarios.sort(key=lambda s: (s.overall_score, s.days_saved), reverse=True)

    # Filter out scenarios with 0 days saved
    positive = [s for s in all_scenarios if s.days_saved > 0]

    # Deduplicate by project_finish + strategy
    seen = set()
    deduped = []
    for s in positive:
        key = (s.project_finish, s.strategy)
        if key not in seen:
            seen.add(key)
            deduped.append(s)

    result.scenarios = deduped[:50]  # Top 50
    result.max_possible_compression = max((s.days_saved for s in positive), default=0)
    result.elapsed_seconds = time.time() - t_start

    return result


# ── Grok Analysis of Top Scenarios ──────────────────────────────────────

def analyze_scenarios_with_grok(
    session: Session,
    project_id: int,
    optioneering_result: OptioneeringResult,
    top_n: int = 5,
    model: str = "grok-3-fast",
) -> dict:
    """Use Grok to analyze and explain top optioneering scenarios.

    Returns:
    {
        "recommendation": "...",
        "scenarios": [
            {
                "id": int,
                "name": "...",
                "days_saved": int,
                "grok_analysis": "...",
                "feasibility": "high|medium|low",
                "trade_offs": "...",
                "implementation_steps": ["..."],
            }
        ],
        "overall_insight": "...",
    }
    """
    from engine.llm_analyzer import _get_grok_client

    top_scenarios = optioneering_result.scenarios[:top_n]
    if not top_scenarios:
        return {"recommendation": "No viable scenarios found.", "scenarios": [], "overall_insight": ""}

    # Build context
    baseline = optioneering_result.baseline_finish
    scenario_texts = []
    for s in top_scenarios:
        mutations_desc = "\n".join(f"    - {m.description} (cost factor: {m.cost_factor:.2f}x)" for m in s.mutations[:10])
        scenario_texts.append(
            f"  Scenario {s.id}: \"{s.name}\"\n"
            f"    Days saved: {s.days_saved}\n"
            f"    New finish: {s.project_finish}\n"
            f"    Schedule score: {s.schedule_score:.0f}/100\n"
            f"    Cost score: {s.cost_score:.0f}/100 (lower=cheaper)\n"
            f"    Risk score: {s.risk_score:.0f}/100 (lower=safer)\n"
            f"    Overall: {s.overall_score:.0f}/100\n"
            f"    Critical activities: {s.critical_count}\n"
            f"    Avg float: {s.avg_float:.0f}d | Min float: {s.min_float}d\n"
            f"    Mutations:\n{mutations_desc}"
        )

    prompt = f"""You are an EPC project controls expert providing OBJECTIVE analysis of schedule optimization scenarios for management review.

BASELINE:
- Project finish: {baseline}
- Max possible compression found: {optioneering_result.max_possible_compression} days
- Total scenarios evaluated: {optioneering_result.total_evaluated}

TOP {len(top_scenarios)} SCENARIOS:
{"".join(scenario_texts)}

IMPORTANT: Be OBJECTIVE and SPECIFIC. Reference activity codes directly. Explain WHY each strategy works or doesn't for those specific activities. Quantify trade-offs in days and cost multipliers. No vague language.

For each scenario:
1. grok_analysis: 2-3 sentences citing specific activity codes, explaining WHY compression/fast-tracking/double-shift works for those activities (e.g. "FIN-03 is a finishing activity with no resource constraints, making 30% compression achievable via additional crews")
2. feasibility: high/medium/low — based on the mutation types and real EPC constraints for those specific activities
3. trade_offs: Quantified — cite cost factor totals, risk score, and which activities become new bottlenecks
4. implementation_steps: Specific actionable steps referencing activity codes

Also provide:
- recommendation: Which scenario to pursue, citing activity codes and quantified reasoning
- overall_insight: What the data tells us about this project's compression potential — which activities are the leverage points and why

Return as JSON:
{{
  "recommendation": "<specific recommendation with activity codes and numbers>",
  "scenarios": [
    {{
      "id": <int>,
      "grok_analysis": "<objective analysis referencing activity codes>",
      "feasibility": "high|medium|low",
      "trade_offs": "<quantified trade-offs>",
      "implementation_steps": ["<step referencing specific activities>"]
    }}
  ],
  "overall_insight": "<data-driven insight about project leverage points>"
}}"""

    client = _get_grok_client()
    response = client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": "You are an expert EPC project controls specialist. Provide practical, actionable analysis."},
            {"role": "user", "content": prompt},
        ],
        temperature=0.2,
        max_tokens=3000,
    )

    raw = response.choices[0].message.content

    # Parse JSON
    from engine.llm_analyzer import _parse_llm_response
    analysis = _parse_llm_response(raw)
    analysis["model_used"] = model

    # Merge scenario data
    scenario_map = {s.id: s for s in top_scenarios}
    for sa in analysis.get("scenarios", []):
        sid = sa.get("id")
        if sid and sid in scenario_map:
            s = scenario_map[sid]
            sa["name"] = s.name
            sa["days_saved"] = s.days_saved
            sa["project_finish"] = str(s.project_finish) if s.project_finish else ""
            sa["overall_score"] = round(s.overall_score, 1)
            sa["mutations_count"] = len(s.mutations)

    return analysis
