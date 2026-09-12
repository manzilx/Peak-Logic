"""Parity test fixtures — loads golden JSON into in-memory SQLite with the Postgres models."""

from __future__ import annotations

import json
from datetime import date, datetime
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.adapters.postgres_models import (
    Activity,
    Base,
    Baseline,
    BaselineActivity,
    Calendar,
    CalendarException,
    DelayEvent,
    DelayEventActivity,
    Dependency,
    Project,
    WBSNode,
)

FIXTURES_DIR = Path(__file__).parent / "fixtures"

# The fixtures carry the legacy title-case status wording; Postgres stores
# the Prisma enum spelling.
_STATUS_MAP = {
    "Not Started": "NOT_STARTED",
    "In Progress": "IN_PROGRESS",
    "Complete": "COMPLETE",
    "Completed": "COMPLETE",
}


def _parse_date(s: str | None) -> date | None:
    if not s:
        return None
    return date.fromisoformat(s)


def _status(raw: str | None) -> str:
    """Map a fixture status onto the Prisma enum, defaulting to NOT_STARTED."""
    return _STATUS_MAP.get(raw or "", "NOT_STARTED")


def load_fixture(name: str) -> dict:
    """Load a fixture JSON by name (without extension)."""
    path = FIXTURES_DIR / f"{name}.json"
    with open(path) as f:
        return json.load(f)


def populate_session(session: Session, data: dict) -> None:
    """Populate a SQLAlchemy session from fixture data.

    The fixtures are snake_case with integer ids (the shape the retired
    SQLite engine used); the Postgres models use camelCase columns and
    string ids, so every id is stringified on the way in.
    """
    # Project
    p = data["project"]
    project_id = str(p["id"])
    session.add(Project(
        id=project_id,
        organizationId="test-org",
        name=p["name"],
        startDate=_parse_date(p["start_date"]),
    ))

    # Calendar
    c = data["calendar"]
    session.add(Calendar(
        id=str(c["id"]),
        projectId=str(c["project_id"]),
        name=c["name"],
        workDays=c["work_days"],
        hoursPerDay=c["hours_per_day"],
        isDefault=c["is_default"],
    ))

    # Calendar exceptions — the fixtures carry no id, so synthesise one.
    for n, exc in enumerate(data.get("calendar_exceptions", [])):
        session.add(CalendarException(
            id=f"exc-{n}",
            calendarId=str(exc["calendar_id"]),
            date=_parse_date(exc["date"]),
            isWorking=exc.get("is_working", False),
            description=exc.get("description", ""),
        ))

    # WBS nodes
    for w in data.get("wbs_nodes", []):
        session.add(WBSNode(
            id=str(w["id"]),
            projectId=str(w["project_id"]),
            parentId=str(w["parent_id"]) if w.get("parent_id") else None,
            code=w["code"],
            name=w["name"],
            sortOrder=w.get("sort_order", 0),
        ))

    # Activities
    for a in data.get("activities", []):
        session.add(Activity(
            id=str(a["id"]),
            projectId=project_id,
            wbsId=str(a["wbs_id"]) if a.get("wbs_id") else None,
            calendarId=str(a["calendar_id"]) if a.get("calendar_id") else None,
            code=a["activity_code"],
            name=a["name"],
            activityType=a.get("activity_type", "Task").upper(),
            duration=a.get("duration", 0),
            status=_status(a.get("status")),
            percentComplete=a.get("percent_complete", 0.0),
            plannedStart=_parse_date(a.get("planned_start")),
            plannedFinish=_parse_date(a.get("planned_finish")),
            actualStart=_parse_date(a.get("actual_start")),
            actualFinish=_parse_date(a.get("actual_finish")),
        ))

    # Dependencies
    for d in data.get("dependencies", []):
        session.add(Dependency(
            id=str(d["id"]),
            predecessorId=str(d["predecessor_id"]),
            successorId=str(d["successor_id"]),
            type=d["dependency_type"],
            lagDays=d.get("lag", 0),
        ))

    # Baseline (if present)
    if "baseline" in data:
        bl = data["baseline"]
        baseline_id = str(bl["id"])
        session.add(Baseline(
            id=baseline_id,
            projectId=str(bl["project_id"]),
            name=bl["name"],
            baselineType="ORIGINAL",
            isActive=True,
            createdAt=datetime(2026, 1, 1),
        ))
        for n, ba in enumerate(bl.get("activities", [])):
            session.add(BaselineActivity(
                id=f"ba-{n}",
                baselineId=baseline_id,
                activityId=str(ba["activity_id"]),
                plannedStart=_parse_date(ba["planned_start"]),
                plannedFinish=_parse_date(ba["planned_finish"]),
                duration=ba["duration"],
                totalFloat=ba.get("total_float"),
                isCritical=ba.get("is_critical", False),
            ))

    # Delay events (if present)
    dea_n = 0
    for de in data.get("delay_events", []):
        delay_event_id = str(de["id"])
        session.add(DelayEvent(
            id=delay_event_id,
            projectId=str(de["project_id"]),
            name=de["name"],
            description=de.get("description", ""),
            delayType=de["delay_type"].upper(),
            responsibility=de["responsibility"].upper(),
            category=de.get("category", "other").upper(),
            startDate=_parse_date(de["start_date"]),
            durationDays=de["duration_days"],
            status=(de.get("status") or "APPROVED").upper(),
        ))
        for aid in de.get("affected_activity_ids", []):
            session.add(DelayEventActivity(
                id=f"dea-{dea_n}",
                delayEventId=delay_event_id,
                activityId=str(aid),
            ))
            dea_n += 1

    session.commit()


def fixture_as_dicts(name: str) -> dict:
    """Load a fixture into the plain-dict shape ``run_inmemory_cpm`` consumes.

    Mirrors the payload ``postgres_tia_service._load_project_data`` builds
    from the database, so the pure-engine parity tests exercise exactly the
    keys the production path feeds the engine.
    """
    data = load_fixture(name)
    p = data["project"]

    activities = [
        {
            "id": str(a["id"]),
            "code": a["activity_code"],
            "name": a["name"],
            "calendarId": str(a["calendar_id"]) if a.get("calendar_id") else None,
            "duration": a.get("duration", 0),
            "actualStart": _parse_date(a.get("actual_start")),
            "actualFinish": _parse_date(a.get("actual_finish")),
            "plannedStart": _parse_date(a.get("planned_start")),
            "constraintType": a.get("constraint_type"),
            "constraintDate": _parse_date(a.get("constraint_date")),
            "status": _status(a.get("status")),
            "percentComplete": a.get("percent_complete", 0.0),
        }
        for a in data.get("activities", [])
    ]

    dependencies = [
        {
            "predecessorId": str(d["predecessor_id"]),
            "successorId": str(d["successor_id"]),
            "type": d["dependency_type"],
            "lagDays": d.get("lag", 0),
        }
        for d in data.get("dependencies", [])
    ]

    c = data["calendar"]
    calendars = [
        {
            "id": str(c["id"]),
            "workDays": c["work_days"],
            "isDefault": c["is_default"],
            "exceptions": [
                {
                    "date": _parse_date(exc["date"]),
                    "isWorking": exc.get("is_working", False),
                }
                for exc in data.get("calendar_exceptions", [])
                if str(exc["calendar_id"]) == str(c["id"])
            ],
        }
    ]

    return {
        "project_id": str(p["id"]),
        "project_start": _parse_date(p["start_date"]),
        "activities": activities,
        "dependencies": dependencies,
        "calendars": calendars,
        "code_by_id": {a["id"]: a["code"] for a in activities},
        "expected": data["expected"],
    }


@pytest.fixture
def engine():
    """Create an in-memory SQLite engine with all tables.

    StaticPool + check_same_thread=False so every session created from the
    factory — including one a service opens for itself — shares the SAME
    in-memory database rather than getting a fresh empty one.
    """
    eng = create_engine(
        "sqlite:///:memory:",
        echo=False,
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(eng)
    return eng


@pytest.fixture
def session_factory(engine):
    """Session factory bound to the in-memory engine."""
    return sessionmaker(bind=engine)


@pytest.fixture
def diamond_session(session_factory) -> Session:
    """Session pre-loaded with the diamond network fixture."""
    session = session_factory()
    populate_session(session, load_fixture("diamond_network"))
    return session


@pytest.fixture
def all_dep_types_session(session_factory) -> Session:
    """Session pre-loaded with all dependency types fixture."""
    session = session_factory()
    populate_session(session, load_fixture("all_dep_types"))
    return session


@pytest.fixture
def milestone_session(session_factory) -> Session:
    """Session pre-loaded with milestone/constraint fixture."""
    session = session_factory()
    populate_session(session, load_fixture("milestone_constraints"))
    return session


@pytest.fixture
def tia_session(session_factory) -> Session:
    """Session pre-loaded with TIA scenario fixture."""
    session = session_factory()
    populate_session(session, load_fixture("tia_scenario"))
    return session
