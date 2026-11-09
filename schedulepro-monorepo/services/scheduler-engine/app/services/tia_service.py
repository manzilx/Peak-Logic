from __future__ import annotations

from app.adapters.legacy_runtime import legacy_session_factory
from app.schemas.tia import (
    DelayImpactResponse,
    RunTiaRequest,
    RunTiaResponse,
    WaterfallStep,
)


def _run_legacy_tia(project_id: int, baseline_id: int, delay_event_ids: list[int] | None):
    session_factory = legacy_session_factory("tia")
    from engine.tia import run_tia as legacy_run_tia

    session = session_factory()
    try:
        return legacy_run_tia(session, project_id, baseline_id, delay_event_ids)
    finally:
        session.close()


def run_tia(payload: RunTiaRequest) -> RunTiaResponse:
    if payload.baseline_id is None:
        raise ValueError("baseline_id is required for legacy TIA")

    try:
        legacy_project_id = int(payload.project_id)
        legacy_baseline_id = int(payload.baseline_id)
    except ValueError as error:
        raise ValueError("project_id and baseline_id must be numeric legacy ids") from error

    legacy_delay_ids = None
    if payload.delay_event_ids:
        legacy_delay_ids = [int(d) for d in payload.delay_event_ids]

    result = _run_legacy_tia(legacy_project_id, legacy_baseline_id, legacy_delay_ids)

    if result.errors:
        return RunTiaResponse(
            project_id=payload.project_id,
            status="failed",
            errors=result.errors,
        )

    delay_impacts = [
        DelayImpactResponse(
            delay_event_id=di.delay_event_id,
            delay_event_name=di.delay_event_name,
            responsibility=di.responsibility,
            category=di.category,
            delay_type=di.delay_type,
            start_date=di.start_date.isoformat() if di.start_date else "",
            duration_days=di.duration_days,
            affected_activity_codes=di.affected_activity_codes,
            project_finish_before=di.project_finish_before.isoformat() if di.project_finish_before else None,
            project_finish_after=di.project_finish_after.isoformat() if di.project_finish_after else None,
            impact_days=di.impact_days,
            was_critical=di.was_critical,
            float_before=di.float_before,
            float_after=di.float_after,
            float_consumed=di.float_consumed,
            eot_entitled=di.eot_entitled,
            eot_reason=di.eot_reason,
            concurrent_with=di.concurrent_with,
            concurrency_note=di.concurrency_note,
            narrative=di.narrative,
        )
        for di in result.delay_impacts
    ]

    waterfall_steps = [
        WaterfallStep(event_name=name, delta_days=delta, responsibility=resp)
        for name, delta, resp in result.waterfall_steps
    ]

    return RunTiaResponse(
        project_id=payload.project_id,
        status="completed",
        baseline_finish=result.baseline_finish.isoformat() if result.baseline_finish else None,
        impacted_finish=result.impacted_finish.isoformat() if result.impacted_finish else None,
        total_employer_delay=result.total_employer_delay,
        total_contractor_delay=result.total_contractor_delay,
        total_neutral_delay=result.total_neutral_delay,
        net_eot=result.net_eot,
        delay_impacts=delay_impacts,
        waterfall_steps=waterfall_steps,
    )
