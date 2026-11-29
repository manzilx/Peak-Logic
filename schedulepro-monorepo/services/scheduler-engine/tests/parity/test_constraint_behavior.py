"""Characterization tests for the backend's constraint handling.

These pin a deliberate, easy-to-misread split. The engine itself reads
exactly one start anchor: the internal ``startNotBefore`` key.
``plannedStart`` is descriptive imported metadata, and ``constraintType``
/ ``constraintDate`` are accepted on the activity payload but never read
by ``run_inmemory_cpm``.

The Primavera hard constraints are honoured by TRANSLATION instead, at
the two places an activity dict is built: ``project_loader`` (every
Postgres-backed path — CPM run, TIA, schedule quality) and the inline
route (the wizard's preview). Both call
``start_not_before_for_constraint``, so SNET and MSO become a start
floor — pushed forward by a later predecessor or data date, never a pin.
MSO's "not later than" half, and SNLT/FNET/FNLT/MFO entirely, remain
unmodelled; only the in-browser preview engine
(packages/domain/.../cpm.ts) implements those today.

Locking the behaviour here means a future change that starts honouring
the rest — which would shift TIA, the inline preview and the committed
schedule — has to update these tests on purpose, making the cross-engine
impact visible rather than silent.

Mostly pure-engine tests; the loader tests use the in-memory SQLite
session factory. 7-day calendar so working-day math equals calendar-day
math; inclusive-end convention (EF = ES + dur - 1).
"""

from __future__ import annotations

from datetime import date

import pytest

from app.adapters.postgres_models import Activity, Calendar, Project
from app.services.inmemory_cpm import run_inmemory_cpm
from app.services.project_loader import (
    load_project_data,
    start_not_before_for_constraint,
)

_CAL7 = [{"id": "c", "workDays": 127, "isDefault": True, "exceptions": []}]
_START = date(2026, 1, 1)

_MON_FRI = 31  # workDays bitmask: Mon–Fri


def _act(act_id: str, duration: int, calendar_id: str = "c", **overrides) -> dict:
    base = {
        "id": act_id,
        "calendarId": calendar_id,
        "duration": duration,
        "actualStart": None,
        "actualFinish": None,
        "plannedStart": None,
        "constraintType": None,
        "constraintDate": None,
        "status": "NOT_STARTED",
        "percentComplete": None,
    }
    base.update(overrides)
    return base


def _build_project(
    session,
    activities: list[dict],
    project_start: date = date(2026, 1, 5),
    project_id: str = "P1",
) -> str:
    """Build a small one-calendar project straight from the ORM models.

    A local copy of the same helper in test_postgres_engine_delegation.py —
    the parity tests don't import across test modules. Each entry in
    ``activities`` is Activity kwargs; ``code`` doubles as the row id
    suffix and name. The single calendar is Mon–Fri and flagged default.
    """
    calendar_id = f"CAL-{project_id}"
    session.add(Project(
        id=project_id,
        organizationId="test-org",
        name="Scenario",
        startDate=project_start,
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
    session.commit()
    return project_id


def test_planned_start_is_descriptive_metadata_with_or_without_data_date():
    # The inline route no longer carries plannedStart (see
    # test_inline_route_honours_snet_and_mso_as_floors), but the loader still
    # puts it on every activity dict, and imported dates alone must never
    # affect any CPM result map.
    for data_date in (None, date(2026, 1, 20)):
        plain = run_inmemory_cpm([_act("A", 5)], [], _CAL7, _START, data_date)
        imported = run_inmemory_cpm(
            [_act("A", 5, plannedStart=date(2030, 1, 10))],
            [],
            _CAL7,
            _START,
            data_date,
        )
        for name in (
            "early_start", "early_finish", "late_start", "late_finish",
            "total_float", "free_float", "is_critical",
        ):
            assert getattr(imported, name) == getattr(plain, name), name


def test_start_not_before_floor_yields_to_later_dependency_and_data_date():
    r = run_inmemory_cpm(
        [_act("A", 3, startNotBefore=date(2026, 1, 10))],
        [],
        _CAL7,
        _START,
    )
    assert r.early_start["A"] == date(2026, 1, 10)

    # startNotBefore is a floor, never a pin: a later predecessor or data date
    # still wins. A (dur 12) finishes 2026-01-12, so B starts 2026-01-13
    # despite its earlier internal floor.
    r = run_inmemory_cpm(
        [_act("A", 12), _act("B", 3, startNotBefore="2026-01-05")],
        [{"predecessorId": "A", "successorId": "B", "type": "FS", "lagDays": 0}],
        _CAL7,
        _START,
    )
    assert r.early_start["B"] == date(2026, 1, 13)

    r = run_inmemory_cpm(
        [_act("A", 3, startNotBefore=date(2026, 1, 10))],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_start["A"] == date(2026, 1, 20)


def test_start_not_before_moves_inprogress_remaining_work_not_actual_start():
    r = run_inmemory_cpm(
        [_act(
            "A", 10, actualStart=date(2026, 1, 1), status="IN_PROGRESS",
            percentComplete=50, plannedStart=date(2030, 1, 1),
            startNotBefore=date(2026, 1, 24),
        )],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_start["A"] == date(2026, 1, 1)
    assert r.early_finish["A"] == date(2026, 1, 28)


def test_inline_fraction_one_remains_fully_progressed():
    r = run_inmemory_cpm(
        [_act(
            "A", 10, actualStart=date(2026, 1, 1), status="IN_PROGRESS",
            percentComplete=1,
        )],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    # Fully progressed work finished the working day before the data date.
    assert r.early_finish["A"] == date(2026, 1, 19)


def test_inline_route_floors_at_data_date_and_keeps_progress_fractional():
    from app.api.routes.cpm import run_cpm_inline
    from app.schemas.cpm import RunInlineCpmRequest

    result = run_cpm_inline(RunInlineCpmRequest.model_validate({
        "activities": [
            {"id": "A", "duration": 5, "calendar_id": "c"},
            {"id": "B", "duration": 10, "calendar_id": "c", "actual_start": "2026-01-01",
             "percent_complete": 1, "status": "IN_PROGRESS"},
        ],
        "dependencies": [],
        "calendars": [{"id": "c", "work_days": 127}],
        "project_start": "2026-01-01",
        "data_date": "2026-01-20",
    }))
    rows = {a.id: a for a in result.activities}
    assert result.status == "completed"
    assert rows["A"].early_start == date(2026, 1, 20)
    assert rows["B"].early_start == date(2026, 1, 1)
    assert rows["B"].early_finish == date(2026, 1, 19)


@pytest.mark.parametrize("constraint_type", ("SNET", "MSO"))
def test_engine_itself_reads_only_start_not_before(constraint_type):
    """The engine has exactly one start anchor: ``startNotBefore``.

    SNET and MSO are honoured by translating them into that key at the
    one translation point (``start_not_before_for_constraint``, called by
    the loader and the inline route). Handed the raw constraint pair with
    no ``startNotBefore``, the engine must still ignore it — this pins
    that it did not grow a second translation point of its own.
    """
    r = run_inmemory_cpm(
        [_act("A", 5, constraintType=constraint_type, constraintDate=date(2026, 2, 1))],
        [],
        _CAL7,
        _START,
    )
    assert r.early_start["A"] == _START


@pytest.mark.parametrize(
    "constraint_type,constraint_date,expected",
    [
        ("SNET", date(2026, 2, 2), date(2026, 2, 2)),
        # The inline route accepts free-form strings; the DB enum is uppercase.
        ("snet", date(2026, 2, 2), date(2026, 2, 2)),
        ("MSO", date(2026, 2, 2), date(2026, 2, 2)),
        # Ceilings and finish constraints are not modelled (deferred).
        ("SNLT", date(2026, 2, 2), None),
        ("FNET", date(2026, 2, 2), None),
        ("FNLT", date(2026, 2, 2), None),
        ("MFO", date(2026, 2, 2), None),
        (None, date(2026, 2, 2), None),
        ("SNET", None, None),
    ],
)
def test_start_not_before_helper(constraint_type, constraint_date, expected):
    assert start_not_before_for_constraint(constraint_type, constraint_date) == expected


@pytest.mark.parametrize("constraint_type", ["SNET", "MSO"])
def test_started_work_yields_no_start_floor(constraint_type):
    """A start-not-earlier-than cannot constrain a start that has happened.

    This matters because the engine applies ``startNotBefore`` to the
    REMAINING work of an in-progress activity — that is how a delay event
    pushes work in flight. Without the guard an imported constraint dated
    after the data date would shove remaining work forward for free.
    """
    constrained = date(2026, 3, 1)
    assert start_not_before_for_constraint(constraint_type, constrained) == constrained
    assert (
        start_not_before_for_constraint(
            constraint_type, constrained, date(2026, 1, 10)
        )
        is None
    )


def test_constraint_on_started_activity_does_not_move_remaining_work(
    session_factory,
):
    """End to end through the loader: the phantom push this guard prevents.

    A and B are identical in-progress activities, half of 20d done; only A
    carries an SNET dated after the data date. The loader must emit no
    floor for it, so its remaining work runs from the data date exactly
    like B's.
    """
    session = session_factory()
    inprogress = {
        "duration": 20,
        "status": "IN_PROGRESS",
        "percentComplete": 50.0,
        "actualStart": date(2026, 1, 12),
    }
    project_id = _build_project(
        session,
        [
            {"code": "A", "constraintType": "SNET",
             "constraintDate": date(2026, 3, 2), **inprogress},
            {"code": "B", **inprogress},
        ],
        project_id="CIP",
    )

    data = load_project_data(session, project_id)
    data_date = data["cpm_data_date"]
    assert data_date is not None and data_date < date(2026, 3, 2)
    floors = {a["code"]: a["startNotBefore"] for a in data["activities"]}
    assert floors == {"A": None, "B": None}

    def _run(activities):
        return run_inmemory_cpm(
            activities, data["dependencies"], data["calendars"],
            data["project_start"], data_date=data_date,
        )

    ids = {a["code"]: a["id"] for a in data["activities"]}
    result = _run(data["activities"])
    assert result.early_remaining_start[ids["A"]] == data_date
    assert result.early_finish[ids["A"]] == result.early_finish[ids["B"]]

    # Unguarded, the same constraint would have pushed the finish out.
    unguarded = [
        {**a, "startNotBefore": a["constraintDate"]} if a["code"] == "A" else a
        for a in data["activities"]
    ]
    assert _run(unguarded).early_finish[ids["A"]] > result.early_finish[ids["A"]]


def test_loader_emits_start_not_before_for_snet_and_mso(session_factory):
    """Every Postgres-backed path reads constraints through the loader."""
    session = session_factory()
    constrained = date(2026, 2, 2)
    project_id = _build_project(
        session,
        [
            {"code": "A", "duration": 5, "constraintType": "SNET", "constraintDate": constrained},
            {"code": "B", "duration": 5, "constraintType": "MSO", "constraintDate": constrained},
            {"code": "C", "duration": 5, "constraintType": "SNLT", "constraintDate": constrained},
            {"code": "D", "duration": 5, "constraintType": "FNET", "constraintDate": constrained},
            {"code": "E", "duration": 5, "constraintType": "FNLT", "constraintDate": constrained},
            {"code": "F", "duration": 5, "constraintType": "MFO", "constraintDate": constrained},
            {"code": "G", "duration": 5, "constraintType": None, "constraintDate": constrained},
            {"code": "H", "duration": 5, "constraintType": "SNET", "constraintDate": None},
        ],
        project_id="CST",
    )

    data = load_project_data(session, project_id)
    floors = {a["code"]: a["startNotBefore"] for a in data["activities"]}
    assert floors["A"] == floors["B"] == constrained
    for code in ("C", "D", "E", "F", "G", "H"):
        assert floors[code] is None, code

    result = run_inmemory_cpm(
        data["activities"], data["dependencies"], data["calendars"],
        data["project_start"], data_date=data["cpm_data_date"],
    )
    early_start = {a["code"]: result.early_start[a["id"]] for a in data["activities"]}
    assert early_start["A"] == early_start["B"] == constrained
    for code in ("C", "D", "E", "F", "G", "H"):
        assert early_start[code] == date(2026, 1, 5), code


def test_inline_route_honours_snet_and_mso_as_floors():
    """The wizard's preview applies the same translation as the loader."""
    from app.api.routes.cpm import run_cpm_inline
    from app.schemas.cpm import InlineActivity, RunInlineCpmRequest

    result = run_cpm_inline(RunInlineCpmRequest.model_validate({
        "activities": [
            {"id": "S", "duration": 5, "calendar_id": "c",
             "constraint_type": "SNET", "constraint_date": "2026-02-02"},
            {"id": "M", "duration": 5, "calendar_id": "c",
             "constraint_type": "MSO", "constraint_date": "2026-02-02"},
            {"id": "L", "duration": 5, "calendar_id": "c",
             "constraint_type": "SNLT", "constraint_date": "2026-02-02"},
            {"id": "P", "duration": 5, "calendar_id": "c"},
        ],
        "dependencies": [],
        "calendars": [{"id": "c", "work_days": 127}],
        "project_start": "2026-01-05",
    }))
    rows = {a.id: a for a in result.activities}
    assert result.status == "completed"
    assert rows["S"].early_start == rows["M"].early_start == date(2026, 2, 2)
    assert rows["L"].early_start == rows["P"].early_start == date(2026, 1, 5)

    # plannedStart was dead on the wire — the engine reads it nowhere — so
    # the inline schema no longer carries it, and the TypeScript contract
    # and its callers have dropped it too. An older client still sending it
    # is harmless: pydantic ignores unknown keys here (no extra="forbid").
    assert "planned_start" not in InlineActivity.model_fields


def test_constraint_date_without_type_is_inert():
    # A bare constraintDate with no plannedStart has no effect.
    r = run_inmemory_cpm(
        [_act("A", 5, constraintDate=date(2026, 3, 1))],
        [],
        _CAL7,
        _START,
    )
    assert r.early_start["A"] == _START
