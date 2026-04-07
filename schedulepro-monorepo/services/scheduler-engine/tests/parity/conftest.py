"""Parity test fixtures — loads golden JSON into in-memory SQLite with legacy models."""

from __future__ import annotations

import json
import sys
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

# Ensure legacy project root is importable
_LEGACY_ROOT = Path(__file__).resolve().parents[5]  # schedulepro-monorepo -> Scheduling App TS
if str(_LEGACY_ROOT) not in sys.path:
    sys.path.insert(0, str(_LEGACY_ROOT))

from db.models import (
    Activity,
    Baseline,
    BaselineActivity,
    Base,
    Calendar,
    CalendarException,
    DelayEvent,
    DelayEventActivity,
    Dependency,
    Project,
    Resource,
    WBSNode,
)

FIXTURES_DIR = Path(__file__).parent / "fixtures"


def _parse_date(s: str | None) -> date | None:
    if not s:
        return None
    return date.fromisoformat(s)


def load_fixture(name: str) -> dict:
    """Load a fixture JSON by name (without extension)."""
    path = FIXTURES_DIR / f"{name}.json"
    with open(path) as f:
        return json.load(f)


def populate_session(session: Session, data: dict) -> None:
    """Populate a SQLAlchemy session from fixture data."""
    # Project
    p = data["project"]
    project = Project(
        id=p["id"],
        name=p["name"],
        start_date=_parse_date(p["start_date"]),
    )
    session.add(project)

    # Calendar
    c = data["calendar"]
    calendar = Calendar(
        id=c["id"],
        project_id=c["project_id"],
        name=c["name"],
        work_days=c["work_days"],
        hours_per_day=c["hours_per_day"],
        is_default=c["is_default"],
    )
    session.add(calendar)

    # Calendar exceptions
    for exc in data.get("calendar_exceptions", []):
        session.add(CalendarException(
            calendar_id=exc["calendar_id"],
            date=_parse_date(exc["date"]),
            is_working=exc.get("is_working", False),
            description=exc.get("description", ""),
        ))

    # WBS nodes
    for w in data.get("wbs_nodes", []):
        session.add(WBSNode(
            id=w["id"],
            project_id=w["project_id"],
            parent_id=w.get("parent_id"),
            code=w["code"],
            name=w["name"],
            sort_order=w.get("sort_order", 0),
        ))

    # Activities
    for a in data.get("activities", []):
        session.add(Activity(
            id=a["id"],
            wbs_id=a["wbs_id"],
            calendar_id=a.get("calendar_id"),
            activity_code=a["activity_code"],
            name=a["name"],
            duration=a.get("duration", 0),
            activity_type=a.get("activity_type", "Task"),
            status=a.get("status", "Not Started"),
            percent_complete=a.get("percent_complete", 0.0),
            planned_start=_parse_date(a.get("planned_start")),
            planned_finish=_parse_date(a.get("planned_finish")),
        ))

    # Dependencies
    for d in data.get("dependencies", []):
        session.add(Dependency(
            id=d["id"],
            predecessor_id=d["predecessor_id"],
            successor_id=d["successor_id"],
            dependency_type=d["dependency_type"],
            lag=d.get("lag", 0),
        ))

    # Baseline (if present)
    if "baseline" in data:
        bl = data["baseline"]
        session.add(Baseline(
            id=bl["id"],
            project_id=bl["project_id"],
            name=bl["name"],
        ))
        for ba in bl.get("activities", []):
            session.add(BaselineActivity(
                baseline_id=bl["id"],
                activity_id=ba["activity_id"],
                planned_start=_parse_date(ba["planned_start"]),
                planned_finish=_parse_date(ba["planned_finish"]),
                duration=ba["duration"],
                total_float=ba.get("total_float"),
                is_critical=ba.get("is_critical", False),
            ))

    # Delay events (if present)
    for de in data.get("delay_events", []):
        delay = DelayEvent(
            id=de["id"],
            project_id=de["project_id"],
            name=de["name"],
            description=de.get("description", ""),
            delay_type=de["delay_type"],
            responsibility=de["responsibility"],
            category=de.get("category", "other"),
            start_date=_parse_date(de["start_date"]),
            duration_days=de["duration_days"],
            status=de.get("status", "draft"),
        )
        session.add(delay)
        for aid in de.get("affected_activity_ids", []):
            session.add(DelayEventActivity(
                delay_event_id=de["id"],
                activity_id=aid,
            ))

    session.commit()


@pytest.fixture
def engine():
    """Create an in-memory SQLite engine with all tables."""
    eng = create_engine("sqlite:///:memory:", echo=False)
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
