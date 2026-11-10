"""Constraint behavior for the shared CPM kernel.

Dates use an inclusive finish convention and a seven-day calendar.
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


def test_planned_start_acts_as_snet():
    # plannedStart 2026-01-10 holds the activity back even though it has no
    # predecessors and could otherwise start on the project start date.
    r = run_inmemory_cpm(
        [_act("A", 5, plannedStart=date(2026, 1, 10))],
        [],
        _CAL7,
        _START,
    )
    assert r.early_start["A"] == date(2026, 1, 10)
    assert r.early_finish["A"] == date(2026, 1, 14)


def test_planned_start_does_not_pull_earlier_than_predecessor():
    # plannedStart is a floor, never a pin: a later predecessor still wins.
    # A (dur 12) finishes 2026-01-12, so B can't start until 2026-01-13
    # despite its earlier plannedStart of 2026-01-05.
    r = run_inmemory_cpm(
        [_act("A", 12), _act("B", 3, plannedStart=date(2026, 1, 5))],
        [{"predecessorId": "A", "successorId": "B", "type": "FS", "lagDays": 0}],
        _CAL7,
        _START,
    )
    assert r.early_start["B"] == date(2026, 1, 13)


def test_constraint_type_mso_pins_start():
    constrained = run_inmemory_cpm(
        [_act("A", 5, constraintType="MSO", constraintDate=date(2026, 2, 1))],
        [],
        _CAL7,
        _START,
    )
    assert not constrained.errors
    assert constrained.early_start["A"] == constrained.late_start["A"] == date(2026, 2, 1)


def test_constraint_type_snet_holds_start():
    r = run_inmemory_cpm(
        [_act("A", 5, constraintType="SNET", constraintDate=date(2026, 2, 1))],
        [],
        _CAL7,
        _START,
    )
    assert not r.errors
    assert r.early_start["A"] == date(2026, 2, 1)


def test_constraint_date_without_type_is_inert():
    # A bare constraintDate with no plannedStart has no effect.
    r = run_inmemory_cpm(
        [_act("A", 5, constraintDate=date(2026, 3, 1))],
        [],
        _CAL7,
        _START,
    )
    assert r.early_start["A"] == _START
