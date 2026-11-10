from __future__ import annotations

from app.adapters.legacy_runtime import legacy_session_factory
from app.schemas.optioneering import (
    CriticalActivityResponse,
    MutationResponse,
    RunOptioneeringRequest,
    RunOptioneeringResponse,
    ScenarioResponse,
)


def _run_legacy_optioneering(
    project_id: int,
    baseline_id: int | None,
    max_scenarios: int,
    weights: dict[str, float] | None,
):
    session_factory = legacy_session_factory("optioneering")
    from engine.optioneering import run_optioneering as legacy_run_optioneering

    session = session_factory()
    try:
        return legacy_run_optioneering(session, project_id, baseline_id, max_scenarios, weights)
    finally:
        session.close()


def run_optioneering(payload: RunOptioneeringRequest) -> RunOptioneeringResponse:
    try:
        legacy_project_id = int(payload.project_id)
    except ValueError as error:
        raise ValueError("project_id must be a numeric legacy project id") from error

    legacy_baseline_id = None
    if payload.baseline_id:
        legacy_baseline_id = int(payload.baseline_id)

    weights = {
        "schedule": payload.weight_schedule,
        "cost": payload.weight_cost,
        "risk": payload.weight_risk,
    }

    result = _run_legacy_optioneering(
        legacy_project_id,
        legacy_baseline_id,
        payload.max_scenarios,
        weights,
    )

    if hasattr(result, "errors") and result.errors:
        return RunOptioneeringResponse(
            project_id=payload.project_id,
            status="failed",
            errors=result.errors if hasattr(result, "errors") else [],
        )

    scenarios = [
        ScenarioResponse(
            id=s.id,
            name=s.name,
            mutations=[
                MutationResponse(
                    activity_id=m.activity_id,
                    activity_code=m.activity_code,
                    activity_name=m.activity_name,
                    mutation_type=m.mutation_type,
                    description=m.description,
                    original_value=m.original_value,
                    new_value=m.new_value,
                    compression_pct=m.compression_pct,
                    cost_factor=m.cost_factor,
                )
                for m in s.mutations
            ],
            project_finish=s.project_finish.isoformat() if s.project_finish else None,
            days_saved=s.days_saved,
            critical_count=s.critical_count,
            avg_float=round(s.avg_float, 2),
            min_float=s.min_float,
            cost_score=round(s.cost_score, 2),
            risk_score=round(s.risk_score, 2),
            schedule_score=round(s.schedule_score, 2),
            overall_score=round(s.overall_score, 2),
            strategy=s.strategy,
        )
        for s in result.scenarios
    ]

    critical_activities = [
        CriticalActivityResponse(
            id=ca["id"],
            code=ca["code"],
            name=ca["name"],
            duration=ca["duration"],
            total_float=ca.get("float"),
        )
        for ca in result.critical_activities
    ]

    return RunOptioneeringResponse(
        project_id=payload.project_id,
        status="completed",
        baseline_finish=result.baseline_finish.isoformat() if result.baseline_finish else None,
        total_generated=result.total_generated,
        total_evaluated=result.total_evaluated,
        elapsed_seconds=round(result.elapsed_seconds, 2),
        max_possible_compression=result.max_possible_compression,
        scenarios=scenarios,
        critical_activities=critical_activities,
    )
