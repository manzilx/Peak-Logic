"""Characterization tests for the in-memory engine's constraint handling.

These pin a deliberate, easy-to-misread aspect of the Python CPM
backend: ``plannedStart`` is descriptive imported metadata. Only the
internal ``startNotBefore`` key is enforced as a Start-Not-Earlier-Than
anchor. The ``constraintType`` / ``constraintDate`` fields are accepted
on the activity payload — they flow in from the DB model and the inline
request schema — but are NOT applied by ``run_inmemory_cpm`` (nor by
postgres_cpm_service). Hard
constraints (MSO/MFO/SNET/SNLT/FNET/FNLT) are thus a backend gap; only
the in-browser preview engine (packages/domain/.../cpm.ts) implements
them today.

This matters because the docstring previously listed constraintType /
constraintDate among the required keys, which reads as "these are
honoured". They are not. Locking the behaviour here means a future change
that starts honouring them — which would shift TIA, the inline preview
and the committed schedule — has to update these tests on purpose,
making the cross-engine impact visible rather than silent.

Pure-engine tests (no database). 7-day calendar so working-day math
equals calendar-day math; inclusive-end convention (EF = ES + dur - 1).
"""

from __future__ import annotations

from datetime import date

from app.services.inmemory_cpm import run_inmemory_cpm

_CAL7 = [{"id": "c", "workDays": 127, "isDefault": True, "exceptions": []}]
_START = date(2026, 1, 1)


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


def test_planned_start_is_descriptive_metadata_with_or_without_data_date():
    # The inline activity shape still accepts plannedStart, but imported dates
    # alone must never affect any CPM result map.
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
    assert r.early_finish["A"] == date(2026, 1, 20)


def test_inline_route_keeps_planned_dates_descriptive_and_progress_fractional():
    from app.api.routes.cpm import run_cpm_inline
    from app.schemas.cpm import RunInlineCpmRequest

    result = run_cpm_inline(RunInlineCpmRequest.model_validate({
        "activities": [
            {"id": "A", "duration": 5, "calendar_id": "c", "planned_start": "2030-01-01"},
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
    assert rows["B"].early_finish == date(2026, 1, 20)


def test_constraint_type_mso_is_ignored():
    # A "MSO" (Must Start On) 2026-02-01 constraint is NOT applied: the
    # activity starts on the project start date, exactly as if unconstrained.
    constrained = run_inmemory_cpm(
        [_act("A", 5, constraintType="MSO", constraintDate=date(2026, 2, 1))],
        [],
        _CAL7,
        _START,
    )
    plain = run_inmemory_cpm([_act("A", 5)], [], _CAL7, _START)
    assert constrained.early_start["A"] == plain.early_start["A"] == _START


def test_constraint_type_snet_is_ignored():
    # A "SNET" constraint with a far-future date is also ignored — proof
    # the engine reads neither constraintType nor constraintDate.
    r = run_inmemory_cpm(
        [_act("A", 5, constraintType="SNET", constraintDate=date(2026, 2, 1))],
        [],
        _CAL7,
        _START,
    )
    assert r.early_start["A"] == _START


def test_constraint_date_without_type_is_inert():
    # A bare constraintDate with no plannedStart has no effect.
    r = run_inmemory_cpm(
        [_act("A", 5, constraintDate=date(2026, 3, 1))],
        [],
        _CAL7,
        _START,
    )
    assert r.early_start["A"] == _START
