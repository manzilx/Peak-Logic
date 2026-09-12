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


def load_project_data(session: Session, project_id: str) -> dict:
    """Load all schedule data needed for TIA into plain dicts."""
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
            "percentComplete": getattr(a, "percentComplete", 0.0) or 0.0,
            "constraintType": a.constraintType,
            "constraintDate": a.constraintDate,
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
            "workDays": c.workDays or 63,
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
    if data_date is None:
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
        if latest_actual_finish is not None:
            data_date = latest_actual_finish + timedelta(days=1)
            data_date_source = "derived_actuals"
        elif latest_actual_start is not None:
            data_date = latest_actual_start
            data_date_source = "derived_actuals"
        else:
            data_date = date.today()
            data_date_source = "today"

    # ── Data date the CPM should actually schedule against ──
    # `data_date` above always resolves to SOMETHING (it falls back to
    # today) because the response shows it as provenance. Feeding that
    # fallback to the engine would re-schedule an as-planned project's
    # remaining work from today, quietly moving dates on a schedule that
    # has no progress recorded at all. So the engine only gets a data
    # date when progress justifies it: derived from actuals, or set on
    # the project AND backed by at least one actual start.
    has_actual_start = any(a.actualStart is not None for a in activities_orm)
    cpm_data_date = data_date if (
        data_date_source == "derived_actuals"
        or (data_date_source == "project" and has_actual_start)
    ) else None

    return {
        "project_start": project_start,
        "data_date": data_date,
        "data_date_source": data_date_source,
        "cpm_data_date": cpm_data_date,
        "activities": activities,
        "dependencies": dependencies,
        "calendars": calendars,
    }
