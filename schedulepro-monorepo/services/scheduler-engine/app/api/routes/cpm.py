from fastapi import APIRouter, HTTPException

from app.schemas.cpm import (
    InlineActivityResult,
    RunCpmRequest,
    RunCpmResponse,
    RunInlineCpmRequest,
    RunInlineCpmResponse,
)
from app.services.inmemory_cpm import run_inmemory_cpm

router = APIRouter()


@router.post("/run", response_model=RunCpmResponse)
def run_cpm_endpoint(payload: RunCpmRequest) -> RunCpmResponse:
    """Run CPM calculation.

    Accepts either:
      - A Prisma CUID project ID (e.g. "demo-project") → runs against Postgres
      - A numeric legacy project ID (e.g. "4") → runs against SQLite
    """
    # Try numeric → legacy SQLite engine
    try:
        legacy_id = int(payload.project_id)  # noqa: F841
        from app.services.cpm_service import run_cpm as run_cpm_legacy
        return run_cpm_legacy(payload)
    except (ValueError, TypeError):
        pass

    # Non-numeric → Postgres engine
    try:
        from app.services.postgres_cpm_service import run_cpm_postgres
        return run_cpm_postgres(payload)
    except Exception as error:
        raise HTTPException(status_code=500, detail=str(error)) from error


@router.post("/run-inline", response_model=RunInlineCpmResponse)
def run_cpm_inline(payload: RunInlineCpmRequest) -> RunInlineCpmResponse:
    """Stateless CPM — accepts activities + dependencies as JSON and
    returns ES/EF/LS/LF/TF/FF/critical per activity, plus the
    project finish date.

    Used by the Build-from-Scratch wizard's edit step so the live
    preview matches the same engine that runs at commit time.
    No database access; pure in-memory pass over `run_inmemory_cpm`.
    """
    activities = [
        {
            "id": a.id,
            "duration": a.duration,
            "calendarId": a.calendar_id,
            "actualStart": a.actual_start,
            "actualFinish": a.actual_finish,
            "plannedStart": a.planned_start,
            "constraintType": a.constraint_type,
            "constraintDate": a.constraint_date,
            "status": a.status,
            "percentComplete": a.percent_complete,
        }
        for a in payload.activities
    ]
    dependencies = [
        {
            "predecessorId": d.predecessor_id,
            "successorId": d.successor_id,
            "type": d.type,
            "lagDays": d.lag_days,
        }
        for d in payload.dependencies
    ]
    calendars = [
        {
            "id": c.id,
            "workDays": c.work_days,
            # The in-memory engine reads calendar exceptions from a single
            # ``exceptions`` list of {date, isWorking} entries — it does NOT
            # look at ``holidays`` / ``extraWorkDays``. Translate the
            # request's two lists into that shape; without this the engine
            # silently ignored both, so the inline preview skipped no
            # holidays and diverged from the calendar-aware Postgres engine.
            "exceptions": [
                {"date": h, "isWorking": False} for h in c.holidays
            ]
            + [
                {"date": e, "isWorking": True} for e in c.extra_work_days
            ],
        }
        for c in payload.calendars
    ]

    try:
        result = run_inmemory_cpm(
            activities=activities,
            dependencies=dependencies,
            calendars=calendars,
            project_start=payload.project_start,
            data_date=payload.data_date,
        )
    except Exception as error:  # pragma: no cover — defensive
        raise HTTPException(status_code=500, detail=str(error)) from error

    if result.errors:
        return RunInlineCpmResponse(
            status="failed",
            project_finish=None,
            activities=[],
            errors=result.errors,
        )

    return RunInlineCpmResponse(
        status="completed",
        project_finish=result.project_finish,
        activities=[
            InlineActivityResult(
                id=act_id,
                early_start=result.early_start.get(act_id),
                early_finish=result.early_finish.get(act_id),
                late_start=result.late_start.get(act_id),
                late_finish=result.late_finish.get(act_id),
                total_float=result.total_float.get(act_id, 0),
                free_float=result.free_float.get(act_id, 0),
                is_critical=result.is_critical.get(act_id, False),
            )
            for act_id in [a.id for a in payload.activities]
        ],
        errors=[],
    )
