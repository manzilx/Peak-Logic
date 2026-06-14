"""Characterization tests for in-progress / data-date rescheduling.

The in-memory CPM engine (`run_inmemory_cpm`) is what TIA uses to
re-run CPM after each delay event, and what the inline preview
(`/cpm/run-inline`) uses. Its handling of in-progress activities and
the project data date is the single most TIA-critical behavior in the
engine, and previously had NO test coverage.

These lock in the current, verified-correct behavior so future engine
work cannot silently regress it:

  - With a data_date, an IN_PROGRESS activity keeps its historic
    early-start (actualStart) but reschedules its REMAINING duration
    forward from the data date, subject to predecessor + plannedStart
    constraints. This is what lets a delay event pushing an upstream
    activity also push in-progress remaining work (the core of an
    honest TIA).
  - Without a data_date, IN_PROGRESS activities are pinned to actuals
    over their full original duration (legacy behavior).
  - COMPLETE activities are pinned to their actual dates with zero
    total float.

Pure-engine tests: they call `run_inmemory_cpm` directly with dict
inputs and need no database, so they are independent of the
sqlalchemy-backed parity fixtures. A 7-day working calendar makes
working-day arithmetic equal calendar-day arithmetic, so the expected
dates are exact. Dates use the engine's inclusive-end convention
(EF = ES + duration - 1).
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


def _dep(pred: str, succ: str, dep_type: str = "FS", lag: int = 0) -> dict:
    return {
        "predecessorId": pred,
        "successorId": succ,
        "type": dep_type,
        "lagDays": lag,
    }


def test_inprogress_reschedules_remaining_from_data_date():
    # 40% of a 10-day activity is done; 6 days remain. With data_date
    # 2026-01-20, the remaining 6 days run from the data date, so
    # EF = 2026-01-25, while ES stays at the historic actualStart.
    r = run_inmemory_cpm(
        [
            _act(
                "A",
                10,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=40,
            )
        ],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_start["A"] == date(2026, 1, 1)
    assert r.early_finish["A"] == date(2026, 1, 25)


def test_percent_complete_accepts_both_conventions():
    # percentComplete may arrive as 0-1 (0.4) or 0-100 (40); both mean
    # 40% done, so both schedule identically.
    def ef_for(pct):
        r = run_inmemory_cpm(
            [
                _act(
                    "A",
                    10,
                    actualStart=date(2026, 1, 1),
                    status="IN_PROGRESS",
                    percentComplete=pct,
                )
            ],
            [],
            _CAL7,
            _START,
            date(2026, 1, 20),
        )
        return r.early_finish["A"]

    assert ef_for(0.4) == ef_for(40) == date(2026, 1, 25)


def test_fully_progressed_finishes_on_data_date():
    # 100% progressed but not marked COMPLETE: no remaining work, so it
    # finishes on the data date.
    r = run_inmemory_cpm(
        [
            _act(
                "A",
                10,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=100,
            )
        ],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_finish["A"] == date(2026, 1, 20)


def test_delayed_predecessor_pushes_inprogress_remaining_work():
    # The TIA-critical case: an upstream activity finishing after the
    # data date pushes the in-progress activity's remaining work.
    # P (dur 5) is planned to start 2026-01-25 -> finishes 2026-01-29.
    # Q is 50% of dur 10 (5 days remain) and FS-succeeds P. Its remaining
    # work cannot start until the day after P finishes (2026-01-30),
    # which is past the data date, so Q.EF = 2026-02-03 -- the delay has
    # propagated into in-progress work. Q.ES stays historic.
    r = run_inmemory_cpm(
        [
            _act("P", 5, plannedStart=date(2026, 1, 25)),
            _act(
                "Q",
                10,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=50,
            ),
        ],
        [_dep("P", "Q")],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_finish["P"] == date(2026, 1, 29)
    assert r.early_start["Q"] == date(2026, 1, 1)
    assert r.early_finish["Q"] == date(2026, 2, 3)


def test_legacy_pin_ignores_percent_without_data_date():
    # Without a data_date, an in-progress activity is pinned over its
    # FULL original duration from actualStart (percentComplete ignored).
    # dur 10 from 2026-01-01 -> EF = 2026-01-10, regardless of the 40%.
    r = run_inmemory_cpm(
        [
            _act(
                "A",
                10,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=40,
            )
        ],
        [],
        _CAL7,
        _START,
        None,
    )
    assert r.early_start["A"] == date(2026, 1, 1)
    assert r.early_finish["A"] == date(2026, 1, 10)


def test_completed_activity_pinned_with_zero_float():
    # A COMPLETE activity is pinned to its actual dates and carries zero
    # total float (it cannot move), even when a long parallel activity
    # would otherwise give it float in the backward pass.
    r = run_inmemory_cpm(
        [
            _act(
                "F",
                5,
                actualStart=date(2026, 1, 1),
                actualFinish=date(2026, 1, 3),
                status="COMPLETE",
            ),
            _act("G", 20),
        ],
        [],
        _CAL7,
        _START,
    )
    assert r.early_start["F"] == date(2026, 1, 1)
    assert r.early_finish["F"] == date(2026, 1, 3)
    assert r.total_float["F"] == 0
    assert r.is_critical["F"] is True


def test_inprogress_remaining_skips_holiday():
    # Remaining-work scheduling respects calendar exceptions. With a
    # holiday on 2026-01-22, the 5 remaining days run
    # 01-20, 01-21, (skip 01-22), 01-23, 01-24, 01-25 -> EF = 2026-01-25,
    # one day later than the 2026-01-24 a holiday-free calendar gives.
    cal_h = [
        {
            "id": "h",
            "workDays": 127,
            "isDefault": True,
            "exceptions": [{"date": date(2026, 1, 22), "isWorking": False}],
        }
    ]
    r = run_inmemory_cpm(
        [
            _act(
                "H",
                10,
                calendar_id="h",
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=50,
            )
        ],
        [],
        cal_h,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_finish["H"] == date(2026, 1, 25)
