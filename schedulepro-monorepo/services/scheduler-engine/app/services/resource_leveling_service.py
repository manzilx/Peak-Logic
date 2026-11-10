from __future__ import annotations

from app.adapters.legacy_runtime import legacy_session_factory
from app.schemas.resource_leveling import (
    RunResourceLevelingRequest,
    RunResourceLevelingResponse,
    ShiftResponse,
)


def _run_legacy_resource_leveling(
    project_id: int,
    max_shift_days: int,
    apply_shifts: bool,
):
    session_factory = legacy_session_factory("resource_leveling")
    from engine.resource_leveling import run_resource_leveling as legacy_run_resource_leveling

    session = session_factory()
    try:
        return legacy_run_resource_leveling(session, project_id, max_shift_days, apply_shifts)
    finally:
        session.close()


def run_resource_leveling(payload: RunResourceLevelingRequest) -> RunResourceLevelingResponse:
    try:
        legacy_project_id = int(payload.project_id)
    except ValueError as error:
        raise ValueError("project_id must be a numeric legacy project id") from error

    result = _run_legacy_resource_leveling(
        legacy_project_id,
        payload.max_shift_days,
        payload.apply_shifts,
    )

    if result.errors:
        return RunResourceLevelingResponse(
            project_id=payload.project_id,
            status="failed",
            errors=result.errors,
        )

    shifts = [
        ShiftResponse(
            activity_id=s["activity_id"],
            activity_code=s["activity_code"],
            activity_name=s["activity_name"],
            shift_days=s["shift_days"],
            available_float=s.get("available_float"),
            original_start=s["original_start"],
            new_start=s["new_start"],
            original_finish=s["original_finish"],
            new_finish=s["new_finish"],
            reason=s["reason"],
        )
        for s in result.shifts
    ]

    return RunResourceLevelingResponse(
        project_id=payload.project_id,
        status="completed",
        before_overallocations=result.before_overallocations,
        after_overallocations=result.after_overallocations,
        before_peak=result.before_peak,
        after_peak=result.after_peak,
        project_finish_before=result.project_finish_before.isoformat() if result.project_finish_before else None,
        project_finish_after=result.project_finish_after.isoformat() if result.project_finish_after else None,
        activities_shifted=result.activities_shifted,
        total_shift_days=result.total_shift_days,
        shifts=shifts,
    )
