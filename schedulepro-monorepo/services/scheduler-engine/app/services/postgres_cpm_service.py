"""Load Prisma schedule inputs and persist the shared CPM results."""

from __future__ import annotations

from datetime import date

from sqlalchemy.orm import Session, selectinload

from app.adapters.postgres_runtime import postgres_session_factory
from app.adapters.postgres_models import Activity, Calendar, Dependency, Project
from app.schemas.cpm import RunCpmRequest, RunCpmResponse
from app.services.inmemory_cpm import InMemoryCPMResult, run_inmemory_cpm


def _run_cpm(session: Session, project_id: str) -> InMemoryCPMResult:
    project = session.get(Project, project_id)
    if not project:
        result = InMemoryCPMResult()
        result.errors.append(f"Project {project_id} not found")
        return result

    activities = session.query(Activity).filter(Activity.projectId == project_id).all()
    if not activities:
        result = InMemoryCPMResult()
        result.errors.append("No activities found in project")
        return result

    activity_ids = session.query(Activity.id).filter(Activity.projectId == project_id)
    dependencies = session.query(Dependency).filter(
        Dependency.predecessorId.in_(activity_ids),
        Dependency.successorId.in_(activity_ids),
    ).all()
    calendars = session.query(Calendar).filter(Calendar.projectId == project_id).options(
        selectinload(Calendar.exceptions)
    ).order_by(Calendar.id).all()

    result = run_inmemory_cpm(
        [
            {
                "id": act.id,
                "calendarId": act.calendarId,
                "duration": act.duration,
                "percentComplete": act.percentComplete,
                "actualStart": act.actualStart,
                "actualFinish": act.actualFinish,
                "plannedStart": act.plannedStart,
                "constraintType": act.constraintType,
                "constraintDate": act.constraintDate,
            }
            for act in activities
        ],
        [
            {
                "predecessorId": dep.predecessorId,
                "successorId": dep.successorId,
                "type": dep.type,
                "lagDays": dep.lagDays,
            }
            for dep in dependencies
        ],
        [
            {
                "id": cal.id,
                "isDefault": cal.isDefault,
                "workDays": cal.workDays,
                "exceptions": [
                    {"date": exc.date, "isWorking": exc.isWorking} for exc in cal.exceptions
                ],
            }
            for cal in calendars
        ],
        project.startDate or date.today(),
        data_date=project.dataDate,
    )
    if result.errors:
        return result

    for act in activities:
        act.earlyStart = result.early_start[act.id]
        act.earlyFinish = result.early_finish[act.id]
        act.lateStart = result.late_start[act.id]
        act.lateFinish = result.late_finish[act.id]
        act.totalFloat = result.total_float[act.id]
        act.freeFloat = result.free_float[act.id]
        act.isCritical = result.is_critical[act.id]

    session.commit()
    return result


def run_cpm_postgres(payload: RunCpmRequest) -> RunCpmResponse:
    """Run CPM against Postgres for a project identified by its CUID."""
    factory = postgres_session_factory()
    session = factory()
    try:
        result = _run_cpm(session, payload.project_id)

        if result.errors:
            return RunCpmResponse(
                project_id=payload.project_id,
                status="failed",
                project_finish=None,
                errors=result.errors,
            )

        return RunCpmResponse(
            project_id=payload.project_id,
            status="completed",
            project_finish=(
                result.project_finish.isoformat() if result.project_finish else None
            ),
        )
    finally:
        session.close()
