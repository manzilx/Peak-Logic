"""The persisted CPM path is the in-memory engine — nothing more.

``postgres_cpm_service._run_cpm`` used to carry its own copy of the CPM
algorithm; it now loads the schedule through ``project_loader`` and hands
it to ``run_inmemory_cpm``, then writes the result back to Postgres. These
tests pin the delegation (same goldens, same maps, id-for-id) and the
behaviours the old DB copy got wrong: completed work keeping its float,
imported ``plannedStart`` staying descriptive, and a null ``calendarId``
falling back to the PROJECT's default calendar rather than a hard-coded
Mon–Sat.

They also pin the loader's ``cpm_data_date`` rule — the data date the
engine is allowed to schedule against, as opposed to the always-populated
``data_date`` the responses report as provenance.
"""

from __future__ import annotations

from datetime import date

import pytest

from app.adapters.postgres_models import Activity, Calendar, Dependency, Project
from app.schemas.tia import RunTiaRequest
from app.services import postgres_tia_service
from app.services.inmemory_cpm import run_inmemory_cpm
from app.services.postgres_cpm_service import _run_cpm
from app.services.postgres_tia_service import (
    CURRENT_SCHEDULE_SENTINEL,
    run_tia_postgres,
)
from app.services.project_loader import load_project_data
from tests.parity.conftest import fixture_as_dicts, load_fixture, populate_session

_FIXTURES = ("diamond_network", "all_dep_types", "milestone_constraints")

_MON_FRI = 31  # workDays bitmask: Mon–Fri

# Fixture ``expected`` key → the Activity column the CPM persists it to.
_EXPECTED_COLUMNS = {
    "early_start": "earlyStart",
    "early_finish": "earlyFinish",
    "late_start": "lateStart",
    "late_finish": "lateFinish",
    "total_float": "totalFloat",
    "is_critical": "isCritical",
}
_DATE_KEYS = ("early_start", "early_finish", "late_start", "late_finish")

# The seven per-activity maps the CPM result carries.
_RESULT_MAPS = (
    "early_start",
    "early_finish",
    "late_start",
    "late_finish",
    "total_float",
    "free_float",
    "is_critical",
)


def _build_project(
    session,
    activities: list[dict],
    dependencies: tuple[tuple[str, str], ...] = (),
    project_start: date = date(2026, 1, 5),
    data_date: date | None = None,
    project_id: str = "P1",
) -> str:
    """Build a small one-calendar project straight from the ORM models.

    Each entry in ``activities`` is Activity kwargs; ``code`` doubles as the
    row id and name. The single calendar is Mon–Fri and flagged default, so
    an activity passing ``calendarId=None`` exercises the project-default
    fallback. Dependencies are ``(predecessor_code, successor_code)`` FS
    links with no lag. Returns the project id. Every session from the test
    factory shares one in-memory database, so a test building more than one
    project must pass distinct ids.
    """
    calendar_id = f"CAL-{project_id}"
    session.add(Project(
        id=project_id,
        organizationId="test-org",
        name="Scenario",
        startDate=project_start,
        dataDate=data_date,
    ))
    session.add(Calendar(
        id=calendar_id,
        projectId=project_id,
        name="Mon-Fri",
        workDays=_MON_FRI,
        hoursPerDay=8.0,
        isDefault=True,
    ))
    for a in activities:
        fields = {"calendarId": calendar_id, "name": a["code"], **a}
        session.add(Activity(
            id=f"{project_id}-{fields['code']}",
            projectId=project_id,
            **fields,
        ))
    for n, (pred, succ) in enumerate(dependencies):
        session.add(Dependency(
            id=f"{project_id}-dep-{n}",
            predecessorId=f"{project_id}-{pred}",
            successorId=f"{project_id}-{succ}",
            type="FS",
            lagDays=0,
        ))
    session.commit()
    return project_id


def _rows_by_code(session, project_id: str) -> dict:
    return {
        a.code: a
        for a in session.query(Activity)
            .filter(Activity.projectId == project_id)
            .all()
    }


# ── Golden fixtures through the persisted path ──────────────────────


@pytest.mark.parametrize("fixture_name", _FIXTURES)
def test_golden_fixtures_persisted(session_factory, fixture_name):
    """Every expectation the golden pins must land in the Activity rows."""
    session = session_factory()
    data = load_fixture(fixture_name)
    populate_session(session, data)
    project_id = str(data["project"]["id"])

    result = _run_cpm(session, project_id)
    assert result.errors == []

    rows = _rows_by_code(session, project_id)
    expected = data["expected"]
    for code, exp in expected["activities"].items():
        act = rows[code]
        for key, column in _EXPECTED_COLUMNS.items():
            if key not in exp:
                continue
            want = date.fromisoformat(exp[key]) if key in _DATE_KEYS else exp[key]
            got = getattr(act, column)
            assert got == want, f"{code} {key}: got {got}, expected {want}"

    assert result.project_finish == date.fromisoformat(expected["project_finish"])


@pytest.mark.parametrize("fixture_name", _FIXTURES)
def test_db_engine_equals_inmemory(session_factory, fixture_name):
    """The DB engine IS the in-memory engine — same maps, id for id."""
    session = session_factory()
    populate_session(session, load_fixture(fixture_name))
    d = fixture_as_dicts(fixture_name)

    db_result = _run_cpm(session, d["project_id"])
    assert db_result.errors == []

    pure = run_inmemory_cpm(
        d["activities"],
        d["dependencies"],
        d["calendars"],
        d["project_start"],
    )

    for name in _RESULT_MAPS:
        assert getattr(db_result, name) == getattr(pure, name), name
    assert db_result.project_finish == pure.project_finish


# ── Behaviours the old inlined DB algorithm got wrong ───────────────


def test_completed_activity_persists_zero_float(session_factory):
    """Completed work is pinned to its actuals: float 0, critical."""
    session = session_factory()
    project_id = _build_project(session, [
        {
            "code": "A",
            "duration": 3,
            "status": "COMPLETE",
            "actualStart": date(2026, 1, 5),
            "actualFinish": date(2026, 1, 7),
        },
        {"code": "G", "duration": 20, "status": "NOT_STARTED"},
    ])

    result = _run_cpm(session, project_id)
    assert result.errors == []

    rows = _rows_by_code(session, project_id)
    assert rows["A"].totalFloat == 0
    assert rows["A"].lateStart == date(2026, 1, 5)
    assert rows["A"].lateFinish == date(2026, 1, 7)
    # Zero float is persisted, but a finished activity is never critical.
    assert rows["A"].isCritical is False
    # The 20d driving activity still sets the finish.
    assert rows["G"].totalFloat == 0


def test_planned_start_is_descriptive_in_db_engine(session_factory):
    """Imported ``plannedStart`` does not constrain the persisted engine."""
    session = session_factory()
    project_id = _build_project(
        session,
        [
            {"code": "A", "duration": 5, "status": "NOT_STARTED"},
            {
                "code": "B",
                "duration": 3,
                "status": "NOT_STARTED",
                "plannedStart": date(2026, 1, 20),
            },
        ],
        dependencies=(("A", "B"),),
    )

    result = _run_cpm(session, project_id)
    assert result.errors == []

    rows = _rows_by_code(session, project_id)
    assert rows["A"].earlyFinish == date(2026, 1, 9)
    assert rows["B"].earlyStart == date(2026, 1, 12)


def test_progressed_persisted_run_matches_direct_and_keeps_imported_dates(session_factory):
    """Actuals-derived data dates floor work without mutating imported dates."""
    session = session_factory()
    project_id = _build_project(
        session,
        [
            {
                "code": "A", "duration": 5, "status": "COMPLETE",
                "actualStart": date(2026, 1, 5), "actualFinish": date(2026, 1, 9),
            },
            {"code": "OLD", "duration": 3, "status": "NOT_STARTED", "plannedStart": date(2025, 1, 1)},
            {"code": "FUTURE", "duration": 3, "status": "NOT_STARTED", "plannedStart": date(2030, 1, 1)},
        ],
        project_id="PP",
    )
    data = load_project_data(session, project_id)
    direct = run_inmemory_cpm(
        data["activities"], data["dependencies"], data["calendars"],
        data["project_start"], data_date=data["cpm_data_date"],
    )

    persisted = _run_cpm(session, project_id)
    assert data["cpm_data_date"] == date(2026, 1, 10)
    for name in _RESULT_MAPS:
        assert getattr(persisted, name) == getattr(direct, name), name
    assert persisted.project_finish == direct.project_finish

    rows = _rows_by_code(session, project_id)
    assert rows["OLD"].earlyStart == rows["FUTURE"].earlyStart == date(2026, 1, 12)
    assert rows["OLD"].plannedStart == date(2025, 1, 1)
    assert rows["FUTURE"].plannedStart == date(2030, 1, 1)

    repeated = _run_cpm(session, project_id)
    for name in _RESULT_MAPS:
        assert getattr(repeated, name) == getattr(persisted, name), name
    assert rows["OLD"].plannedStart == date(2025, 1, 1)
    assert rows["FUTURE"].plannedStart == date(2030, 1, 1)


@pytest.mark.parametrize(
    ("stored_percent", "normalized_percent"),
    [(0.5, 0.005), (1, 0.01), (50, 0.5), (100, 1.0)],
)
def test_loader_normalizes_persisted_percent_complete_for_cpm(
    session_factory, stored_percent, normalized_percent
):
    session = session_factory()
    project_id = _build_project(
        session,
        [{
            "code": "A", "duration": 100, "status": "IN_PROGRESS",
            "actualStart": date(2026, 1, 5), "percentComplete": stored_percent,
        }],
        project_id="PCT",
    )
    data = load_project_data(session, project_id)
    direct_activities = [
        dict(a, percentComplete=normalized_percent) for a in data["activities"]
    ]
    direct = run_inmemory_cpm(
        direct_activities, data["dependencies"], data["calendars"],
        data["project_start"], data_date=data["cpm_data_date"],
    )

    assert data["activities"][0]["percentComplete"] == normalized_percent
    persisted = _run_cpm(session, project_id)
    assert persisted.early_finish[f"{project_id}-A"] == direct.early_finish[f"{project_id}-A"]
    if stored_percent == 1:
        # 99 remaining weekdays, inclusive of Monday January 5.
        assert persisted.early_finish[f"{project_id}-A"] == date(2026, 5, 21)
        assert persisted.is_critical[f"{project_id}-A"] is True
    if normalized_percent < 1:
        assert persisted.early_finish[f"{project_id}-A"] > data["cpm_data_date"]
    else:
        assert persisted.early_finish[f"{project_id}-A"] == data["cpm_data_date"]


def test_null_calendar_uses_project_default(session_factory):
    """A calendar-less activity follows the project default, not Mon–Sat.

    6 days from Mon Jan 5 is Mon Jan 12 on Mon–Fri; the old hard-coded
    Mon–Sat fallback finished it on Sat Jan 10.
    """
    session = session_factory()
    project_id = _build_project(session, [
        {"code": "A", "duration": 6, "status": "NOT_STARTED", "calendarId": None},
    ])

    result = _run_cpm(session, project_id)
    assert result.errors == []

    rows = _rows_by_code(session, project_id)
    assert rows["A"].earlyFinish == date(2026, 1, 12)


def test_cycle_returns_error_and_persists_nothing(session_factory):
    """A cycle fails the run and leaves the stored dates untouched."""
    session = session_factory()
    project_id = _build_project(
        session,
        [
            {"code": "A", "duration": 5, "status": "NOT_STARTED"},
            {"code": "B", "duration": 5, "status": "NOT_STARTED"},
        ],
        dependencies=(("A", "B"), ("B", "A")),
    )

    result = _run_cpm(session, project_id)
    assert result.errors
    assert result.errors[0].startswith("Circular dependencies detected")

    rows = _rows_by_code(session, project_id)
    assert rows["A"].earlyStart is None
    assert rows["B"].earlyStart is None


def test_missing_project_error(session_factory):
    """The loader's ValueError becomes a plain CPM error."""
    session = session_factory()
    result = _run_cpm(session, "nope")
    assert result.errors == ["Project nope not found"]


# ── Loader: which data date the engine is allowed to use ────────────


def test_cpm_data_date_rule(session_factory):
    """``cpm_data_date`` is None until actual progress justifies one.

    ``data_date`` always resolves (it falls back to today) because the
    responses report it as provenance; the engine only gets a date when
    the project has progress, so an as-planned schedule is never
    re-scheduled from today.
    """
    # (a) No data date, no actuals → nothing for the engine to use.
    session = session_factory()
    project_id = _build_project(
        session,
        [{"code": "A", "duration": 5, "status": "NOT_STARTED"}],
        project_id="PA",
    )
    data = load_project_data(session, project_id)
    assert data["data_date_source"] == "today"
    assert data["cpm_data_date"] is None

    # (b) Project data date but no actuals → still inert (as-planned).
    project_id = _build_project(
        session,
        [{"code": "A", "duration": 5, "status": "NOT_STARTED"}],
        data_date=date(2026, 2, 1),
        project_id="PB",
    )
    data = load_project_data(session, project_id)
    assert data["data_date_source"] == "project"
    assert data["cpm_data_date"] is None

    # (c) Project data date + progress → the engine uses the date the
    #     actuals imply (latest actual start here), NOT Project.dataDate:
    #     the worker overwrites that column with the compute timestamp
    #     after every CPM run, so it is not a status date.
    project_id = _build_project(
        session,
        [{
            "code": "A",
            "duration": 5,
            "status": "IN_PROGRESS",
            "actualStart": date(2026, 1, 5),
        }],
        data_date=date(2026, 2, 1),
        project_id="PC",
    )
    data = load_project_data(session, project_id)
    assert data["data_date_source"] == "project"
    assert data["cpm_data_date"] == date(2026, 1, 5)

    # (d) No data date but actuals → derived, and the engine uses it.
    project_id = _build_project(
        session,
        [{
            "code": "A",
            "duration": 5,
            "status": "COMPLETE",
            "actualStart": date(2026, 1, 15),
            "actualFinish": date(2026, 1, 20),
        }],
        project_id="PD",
    )
    data = load_project_data(session, project_id)
    assert data["data_date_source"] == "derived_actuals"
    assert data["cpm_data_date"] == date(2026, 1, 21)

    # (e) Project data date AND a recorded finish → provenance still says
    #     "project", but the engine schedules from the day after the
    #     latest actual finish.
    project_id = _build_project(
        session,
        [{
            "code": "A",
            "duration": 5,
            "status": "COMPLETE",
            "actualStart": date(2026, 1, 15),
            "actualFinish": date(2026, 1, 20),
        }],
        data_date=date(2026, 2, 1),
        project_id="PE",
    )
    data = load_project_data(session, project_id)
    assert data["data_date_source"] == "project"
    assert data["data_date"] == date(2026, 2, 1)
    assert data["cpm_data_date"] == date(2026, 1, 21)


def test_tia_forces_none_under_baseline_overlay(
    monkeypatch, session_factory, tia_session
):
    """A baseline overlay wipes the actuals, so its CPM runs date-less.

    Contemporaneous TIA (``__CURRENT__``, no overlay) schedules from the
    data date the actuals imply (the latest actual start here), not from
    the worker-stamped ``Project.dataDate``.
    """
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )

    project = tia_session.query(Project).filter(Project.id == "4").first()
    project.dataDate = date(2026, 2, 1)
    d100 = tia_session.query(Activity).filter(Activity.id == "30").first()
    d100.actualStart = date(2026, 1, 5)
    tia_session.commit()

    seen: list = []
    real_cpm = postgres_tia_service.run_inmemory_cpm

    def recording_cpm(*args, **kwargs):
        seen.append(kwargs.get("data_date"))
        return real_cpm(*args, **kwargs)

    monkeypatch.setattr(postgres_tia_service, "run_inmemory_cpm", recording_cpm)

    overlaid = run_tia_postgres(RunTiaRequest(project_id="4"))
    assert overlaid.status == "completed"
    assert seen and all(dd is None for dd in seen), seen

    seen.clear()
    contemporaneous = run_tia_postgres(
        RunTiaRequest(project_id="4", baseline_id=CURRENT_SCHEDULE_SENTINEL)
    )
    assert contemporaneous.status == "completed"
    assert seen and all(dd == date(2026, 1, 5) for dd in seen), seen


@pytest.mark.parametrize("project_date", [None, date(2026, 1, 20)])
def test_derived_date_includes_actual_starts_after_latest_finish(session_factory, project_date):
    session = session_factory()
    pid = _build_project(session, [
        {"code": "A", "duration": 1, "actualStart": date(2026, 1, 5),
         "actualFinish": date(2026, 1, 5), "status": "COMPLETE"},
        {"code": "B", "duration": 10, "actualStart": date(2026, 1, 20),
         "percentComplete": 50, "status": "IN_PROGRESS"},
    ], data_date=project_date)
    data = load_project_data(session, pid)
    result = run_inmemory_cpm(data["activities"], data["dependencies"],
        data["calendars"], data["project_start"], data_date=data["cpm_data_date"])
    assert result.early_finish[f"{pid}-B"] == date(2026, 1, 26)
    assert data["cpm_data_date"] == date(2026, 1, 20)
