from fastapi import APIRouter, HTTPException

from app.schemas.cpm import (
    InlineActivityResult,
    RunCpmRequest,
    RunCpmResponse,
    RunInlineCpmRequest,
    RunInlineCpmResponse,
)
from app.services.inmemory_cpm import run_inmemory_cpm
from app.services.project_loader import start_not_before_for_constraint

router = APIRouter()


@router.post("/run", response_model=RunCpmResponse)
def run_cpm_endpoint(payload: RunCpmRequest) -> RunCpmResponse:
    """Run CPM calculation against Postgres.

    Project IDs are Prisma CUIDs (e.g. "demo-project"). Numeric IDs belonged
    to the retired legacy SQLite engine and are rejected up front — raised
    OUTSIDE the try below so the broad handler can't turn this 400 into a 500.
    """
    if payload.project_id.isdigit():
        raise HTTPException(
            status_code=400,
            detail="Legacy numeric project ids are no longer supported",
        )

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
            "constraintType": a.constraint_type,
            "constraintDate": a.constraint_date,
            # Same translation the loader applies, so the wizard's preview
            # and the commit-time engine read constraints identically.
            "startNotBefore": start_not_before_for_constraint(
                a.constraint_type, a.constraint_date, a.actual_start
            ),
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
