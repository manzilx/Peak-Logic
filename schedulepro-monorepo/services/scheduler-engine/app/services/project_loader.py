"""Shared loader that turns a Postgres project into the plain-dict payload
the in-memory CPM consumes.

Every Postgres-backed engine entry point (CPM run, TIA, schedule quality)
reads its schedule through this one function, so they can't drift apart on
calendar scoping, activity field mapping or data-date derivation.
"""

from __future__ import annotations

from datetime import date, timedelta
from typing import Optional

from sqlalchemy.orm import Session

from app.adapters.postgres_models import (
    Activity,
    Calendar,
    Dependency,
    Project,
)

# Primavera hard constraints that translate into the engine's internal
# Start-Not-Earlier-Than floor. Everything else on the constraint pair is
# still accepted on the activity and still ignored.
START_FLOOR_CONSTRAINTS = frozenset({"SNET", "MSO"})


def start_not_before_for_constraint(
    constraint_type: Optional[str],
    constraint_date: Optional[date],
    actual_start: Optional[date] = None,
) -> Optional[date]:
    """Translate a hard constraint into a ``startNotBefore`` floor.

    SNET and MSO are honoured as start floors only: they push the early
    start forward and yield to a later predecessor or data date. MSO's
    "not later than" half — and SNLT/FNET/FNLT/MFO entirely — are not
    modelled (deferred).

    A constraint on an activity that has ALREADY STARTED yields nothing.
    A start-not-earlier-than date cannot constrain a start that has
    happened, and the engine applies ``startNotBefore`` to the REMAINING
    work of an in-progress activity (deliberately — that is how a delay
    event pushes work in flight). Without this guard an imported SNET
    dated after the data date would shove remaining work forward: on a
    20-day activity half done at the data date, an SNET a month out moved
    the finish by 28 days of pure fiction, and every delay downstream of
    it would then be measured against an inflated baseline.

    The type is upper-cased because the inline route accepts free-form
    strings while the database enum is already uppercase.
    """
    if actual_start is not None:
        return None
    if constraint_date is None:
        return None
    if (constraint_type or "").upper() not in START_FLOOR_CONSTRAINTS:
        return None
    return constraint_date


def load_project_data(session: Session, project_id: str) -> dict:
    """Load a project into the plain-dict shape ``run_inmemory_cpm`` consumes.

    Shared by the persisted CPM run, TIA and schedule quality.
    """
    project = session.query(Project).filter(Project.id == project_id).first()
    if not project:
        raise ValueError(f"Project {project_id} not found")

    activities_orm = (
        session.query(Activity)
        .filter(Activity.projectId == project_id)
        .all()
    )
    act_ids = {a.id for a in activities_orm}

    dependencies_orm = (
        session.query(Dependency)
        .filter(
            Dependency.predecessorId.in_(act_ids),
            Dependency.successorId.in_(act_ids),
        )
        .all()
    )

    calendars_orm = (
        session.query(Calendar)
        .filter(Calendar.projectId == project_id)
        .order_by(Calendar.id)
        .all()
    )

    activities = []
    for a in activities_orm:
        activities.append({
            "id": a.id,
            "code": a.code,
            "name": a.name,
            "calendarId": a.calendarId,
            "duration": a.duration or 0,
            "actualStart": a.actualStart,
            "actualFinish": a.actualFinish,
            "plannedStart": a.plannedStart,
            "plannedFinish": a.plannedFinish,
            "earlyStart": a.earlyStart,
            "earlyFinish": a.earlyFinish,
            "totalFloat": a.totalFloat,
            "isCritical": a.isCritical or False,
            "status": a.status or "NOT_STARTED",
            # Persisted progress is a percentage; the engine also accepts fractions.
            # Normalize here so stored 1% cannot be mistaken for fully complete.
            "percentComplete": min(100.0, max(0.0, a.percentComplete or 0.0)) / 100.0,
            "constraintType": a.constraintType,
            "constraintDate": a.constraintDate,
            # SNET and MSO are honoured as start floors only; MSO's ceiling
            # half and SNLT/FNET/FNLT/MFO are not modelled (deferred).
            "startNotBefore": start_not_before_for_constraint(
                a.constraintType, a.constraintDate, a.actualStart
            ),
        })

    dependencies = []
    for d in dependencies_orm:
        dependencies.append({
            "id": d.id,
            "predecessorId": d.predecessorId,
            "successorId": d.successorId,
            "type": d.type or "FS",
            "lagDays": d.lagDays or 0,
        })

    calendars = []
    for c in calendars_orm:
        exceptions = []
        for exc in c.exceptions:
            exceptions.append({
                "date": exc.date,
                "isWorking": exc.isWorking or False,
            })
        calendars.append({
            "id": c.id,
            "workDays": 63 if c.workDays is None else c.workDays,
            "isDefault": bool(getattr(c, "isDefault", False)),
            "exceptions": exceptions,
        })

    project_start = project.startDate or date.today()
    data_date = getattr(project, "dataDate", None)
    # Provenance for the response: the user should see WHICH data date
    # the TIA ran with when it wasn't the one they set on the project.
    data_date_source = "project" if data_date is not None else "today"
    # ── Auto-derive data_date when it's missing ──
    # Without `data_date` the in-memory CPM falls back to its legacy
    # "pin every in-progress activity to actualStart" branch
    # (inmemory_cpm.py around line 274). That makes a delay applied to
    # an in-progress activity look no-impact even when the underlying
    # float-driven math says otherwise — the user's hydro_power case
    # showed +100d on EM-PRO-05 collapsing to 0d for exactly this
    # reason. Auto-derive a sensible "as-of" date so in-progress work
    # rejoins the schedule:
    #   1. Latest actualFinish + 1 calendar day (work has clearly
    #      progressed past that date).
    #   2. Latest actualStart (something is in flight as of this date).
    #   3. Today (best guess; better than None).
    latest_actual_finish: Optional[date] = None
    latest_actual_start: Optional[date] = None
    for a in activities_orm:
        af = a.actualFinish
        if af is not None:
            if latest_actual_finish is None or af > latest_actual_finish:
                latest_actual_finish = af
        asd = a.actualStart
        if asd is not None:
            if latest_actual_start is None or asd > latest_actual_start:
                latest_actual_start = asd
    # Every recorded actual is evidence of progress. An older completion
    # must not move the status date behind a more recent actual start.
    actual_dates = [d for d in (
        latest_actual_finish + timedelta(days=1) if latest_actual_finish else None,
        latest_actual_start,
    ) if d is not None]
    cpm_data_date = max(actual_dates, default=None)
    if data_date is None:
        data_date = cpm_data_date or date.today()
        data_date_source = "derived_actuals" if cpm_data_date else "today"

    # ── Data date the CPM should actually schedule against ──
    # `data_date` above is provenance for the response and always resolves
    # to SOMETHING. The engine must not schedule against either fallback:
    #   * "today" would re-schedule an as-planned project's remaining work
    #     from today although no progress is recorded at all;
    #   * `Project.dataDate` is overwritten with the compute timestamp by
    #     the worker after every CPM run (compute-queue.worker.ts), so on a
    #     progressed project it is "last compute time", not the status
    #     date, and flooring remaining work at it would move dates on
    #     every recompute.
    # So the engine's data date is derived from recorded progress only —
    # the later of the day after the latest actual finish and the latest
    # actual start. Without any actuals it stays None.

    return {
        "project_start": project_start,
        "data_date": data_date,
        "data_date_source": data_date_source,
        "cpm_data_date": cpm_data_date,
        "activities": activities,
        "dependencies": dependencies,
        "calendars": calendars,
    }
