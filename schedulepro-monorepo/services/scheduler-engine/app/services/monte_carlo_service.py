from __future__ import annotations

from app.adapters.legacy_runtime import legacy_session_factory
from app.schemas.monte_carlo import (
    CriticalityEntry,
    RunMonteCarloRequest,
    RunMonteCarloResponse,
)


def _run_legacy_monte_carlo(
    project_id: int,
    iterations: int,
    uncertainty: float,
    seed: int | None,
):
    session_factory = legacy_session_factory("monte_carlo")
    from engine.monte_carlo import run_monte_carlo as legacy_run_monte_carlo

    session = session_factory()
    try:
        return legacy_run_monte_carlo(session, project_id, iterations, uncertainty, seed)
    finally:
        session.close()


def run_monte_carlo(payload: RunMonteCarloRequest) -> RunMonteCarloResponse:
    try:
        legacy_project_id = int(payload.project_id)
    except ValueError as error:
        raise ValueError("project_id must be a numeric legacy project id") from error

    result = _run_legacy_monte_carlo(
        legacy_project_id,
        payload.iterations,
        payload.uncertainty,
        payload.seed,
    )

    if result.errors:
        return RunMonteCarloResponse(
            project_id=payload.project_id,
            status="failed",
            errors=result.errors,
        )

    # Build criticality entries sorted by criticality_index descending
    criticality = []
    for act_id, ci in sorted(result.criticality_index.items(), key=lambda x: x[1], reverse=True):
        criticality.append(
            CriticalityEntry(
                activity_id=act_id,
                activity_code=result.activity_codes.get(act_id, ""),
                activity_name=result.activity_names.get(act_id, ""),
                criticality_index=round(ci, 2),
                sensitivity_index=round(result.sensitivity_index.get(act_id, 0.0), 2),
            )
        )

    return RunMonteCarloResponse(
        project_id=payload.project_id,
        status="completed",
        iterations=result.iterations,
        deterministic_finish=result.deterministic_finish.isoformat() if result.deterministic_finish else None,
        p50_finish=result.p50_finish.isoformat() if result.p50_finish else None,
        p80_finish=result.p80_finish.isoformat() if result.p80_finish else None,
        p95_finish=result.p95_finish.isoformat() if result.p95_finish else None,
        mean_finish=result.mean_finish.isoformat() if result.mean_finish else None,
        std_dev_days=round(result.std_dev_days, 2),
        criticality=criticality,
    )
