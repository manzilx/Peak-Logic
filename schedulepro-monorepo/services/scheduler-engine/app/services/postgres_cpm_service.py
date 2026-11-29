"""CPM service that runs against the Prisma-managed Postgres database.

This bypasses the legacy SQLite adapter and uses SQLAlchemy models that map
directly to the Prisma tables.  The schedule is loaded through the shared
``project_loader`` and scheduled by ``run_inmemory_cpm`` — the one CPM
implementation the TIA and the schedule-quality diagnostics also use — so
the committed schedule can't drift from what those engines report.  This
service only persists the computed dates back to Postgres.
"""

from __future__ import annotations

from sqlalchemy.orm import Session

from app.adapters.postgres_runtime import postgres_session_factory
from app.adapters.postgres_models import Activity
from app.schemas.cpm import RunCpmRequest, RunCpmResponse
from app.services.inmemory_cpm import InMemoryCPMResult, run_inmemory_cpm
from app.services.project_loader import load_project_data


# ── CPM Run + Persist ───────────────────────────────────────────────


def _run_cpm(session: Session, project_id: str) -> InMemoryCPMResult:
    try:
        data = load_project_data(session, project_id)
    except ValueError as e:
        result = InMemoryCPMResult()
        result.errors.append(str(e))
        return result

    if not data["activities"]:
        result = InMemoryCPMResult()
        result.errors.append("No activities found in project")
        return result

    # `cpm_data_date` is derived only from recorded actuals, never from the
    # worker-stamped Project.dataDate or today. It floors remaining work on
    # progressed schedules while leaving as-planned schedules date-less.
    result = run_inmemory_cpm(
        data["activities"],
        data["dependencies"],
        data["calendars"],
        data["project_start"],
        data_date=data["cpm_data_date"],
    )

    if result.errors:
        return result

    # ── Persist computed dates back to Postgres ──
    activities = (
        session.query(Activity)
        .filter(Activity.projectId == project_id)
        .all()
    )
    for act in activities:
        act.earlyStart = result.early_start.get(act.id)
        act.earlyFinish = result.early_finish.get(act.id)
        act.lateStart = result.late_start.get(act.id)
        act.lateFinish = result.late_finish.get(act.id)
        act.totalFloat = result.total_float.get(act.id)
        act.freeFloat = result.free_float.get(act.id)
        act.isCritical = result.is_critical.get(act.id, False)

    session.commit()
    return result


# ── Public Service API ──────────────────────────────────────────────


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
