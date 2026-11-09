from __future__ import annotations

from app.adapters.legacy_runtime import legacy_session_factory
from app.schemas.optimizer import (
    AffectedActivity,
    ChangeDetail,
    CrashOptionResponse,
    GetCrashOptionsRequest,
    GetCrashOptionsResponse,
    RunWhatIfRequest,
    RunWhatIfResponse,
)


# ── What-If ─────────────────────────────────────

def _run_legacy_what_if(
    project_id: int,
    duration_changes: dict[int, int] | None,
    delay_activity_id: int | None,
    delay_days: int,
):
    session_factory = legacy_session_factory("optimizer")
    from engine.optimizer import run_what_if as legacy_run_what_if

    session = session_factory()
    try:
        return legacy_run_what_if(session, project_id, duration_changes, delay_activity_id, delay_days)
    finally:
        session.close()


def run_what_if(payload: RunWhatIfRequest) -> RunWhatIfResponse:
    try:
        legacy_project_id = int(payload.project_id)
    except ValueError as error:
        raise ValueError("project_id must be a numeric legacy project id") from error

    duration_changes = None
    if payload.duration_changes:
        duration_changes = {int(dc.activity_id): dc.new_duration for dc in payload.duration_changes}

    delay_activity_id = None
    if payload.delay_activity_id:
        delay_activity_id = int(payload.delay_activity_id)

    result = _run_legacy_what_if(
        legacy_project_id,
        duration_changes,
        delay_activity_id,
        payload.delay_days,
    )

    if result.errors:
        return RunWhatIfResponse(
            project_id=payload.project_id,
            status="failed",
            errors=result.errors,
        )

    changes = [
        ChangeDetail(
            type=c["type"],
            activity_id=c["activity_id"],
            code=c["code"],
            name=c["name"],
            old_value=c["old_value"],
            new_value=c["new_value"],
        )
        for c in result.changes
    ]

    affected = [
        AffectedActivity(
            code=a["code"],
            name=a["name"],
            original_finish=a["original_finish"],
            new_finish=a["new_finish"],
            delta_days=a["delta_days"],
            is_critical=a["is_critical"],
        )
        for a in result.affected_activities
    ]

    return RunWhatIfResponse(
        project_id=payload.project_id,
        status="completed",
        scenario_name=result.scenario_name,
        original_finish=result.original_finish.isoformat() if result.original_finish else None,
        new_finish=result.new_finish.isoformat() if result.new_finish else None,
        finish_delta_days=result.finish_delta_days,
        critical_path_changed=result.critical_path_changed,
        new_critical_count=result.new_critical_count,
        changes=changes,
        affected_activities=affected,
    )


# ── Crash Analysis ──────────────────────────────

def _get_legacy_crash_options(project_id: int, max_crash_pct: float):
    session_factory = legacy_session_factory("optimizer")
    from engine.optimizer import get_crash_options as legacy_get_crash_options

    session = session_factory()
    try:
        return legacy_get_crash_options(session, project_id, max_crash_pct)
    finally:
        session.close()


def get_crash_options(payload: GetCrashOptionsRequest) -> GetCrashOptionsResponse:
    try:
        legacy_project_id = int(payload.project_id)
    except ValueError as error:
        raise ValueError("project_id must be a numeric legacy project id") from error

    options = _get_legacy_crash_options(legacy_project_id, payload.max_crash_pct)

    return GetCrashOptionsResponse(
        project_id=payload.project_id,
        status="completed",
        options=[
            CrashOptionResponse(
                activity_id=o.activity_id,
                activity_code=o.activity_code,
                activity_name=o.activity_name,
                current_duration=o.current_duration,
                crashed_duration=o.crashed_duration,
                days_saved=o.days_saved,
                cost_per_day=round(o.cost_per_day, 2),
                total_crash_cost=round(o.total_crash_cost, 2),
                is_critical=o.is_critical,
                successors=o.successors,
            )
            for o in options
        ],
    )
