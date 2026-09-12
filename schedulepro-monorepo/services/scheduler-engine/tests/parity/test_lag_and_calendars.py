"""Characterization tests for lag (lead) and per-activity calendars.

Two engine behaviors the audit flagged as untested:

  - Negative lag (a lead): FS-2 lets the successor start two working
    days earlier than a plain FS+0 would allow. Leads are common in
    EPC logic (e.g. start commissioning prep before erection fully
    finishes), so a regression here would silently shift schedules.
  - Per-activity calendars: each activity resolves its own working
    days, so the same duration spans different calendar dates on a
    5-day vs a 7-day calendar.

Pure-engine tests (no database). Dates use the inclusive-end
convention (EF = ES + duration - 1). 2026-01-01 is a Thursday;
2026-01-05 is a Monday (used so weekend math is easy to follow).
"""

from __future__ import annotations

from datetime import date

from app.services.inmemory_cpm import run_inmemory_cpm

_CAL7 = [{"id": "c", "workDays": 127, "isDefault": True, "exceptions": []}]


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


def test_negative_lag_lead_pulls_successor_earlier():
    # A (dur 5) on a 7-day calendar from 2026-01-01 finishes 2026-01-05.
    # B follows FS-2 (a 2-day lead): instead of starting the day after A
    # finishes (2026-01-06 for FS+0), it starts two working days earlier,
    # on 2026-01-04.
    r = run_inmemory_cpm(
        [_act("A", 5), _act("B", 4)],
        [_dep("A", "B", "FS", -2)],
        _CAL7,
        date(2026, 1, 1),
    )
    assert r.early_finish["A"] == date(2026, 1, 5)
    assert r.early_start["B"] == date(2026, 1, 4)
    assert r.early_finish["B"] == date(2026, 1, 7)


def test_positive_fs_lag_pushes_successor_later():
    # FS+3: B starts three working days after the FS+0 start. A finishes
    # 2026-01-05, FS+0 start would be 2026-01-06, so FS+3 start = 2026-01-09.
    r = run_inmemory_cpm(
        [_act("A", 5), _act("B", 2)],
        [_dep("A", "B", "FS", 3)],
        _CAL7,
        date(2026, 1, 1),
    )
    assert r.early_start["B"] == date(2026, 1, 9)
    assert r.early_finish["B"] == date(2026, 1, 10)


def test_per_activity_calendars_resolve_independently():
    # A uses a Mon-Fri calendar (bitmask 31), B uses a 7-day calendar
    # (127). Both are dur 6 starting Monday 2026-01-05. A skips the
    # weekend (Sat 01-10, Sun 01-11) and finishes 2026-01-12; B counts
    # every day and finishes 2026-01-10. Same duration, different dates.
    cals = [
        {"id": "wd", "workDays": 31, "isDefault": True, "exceptions": []},
        {"id": "all", "workDays": 127, "isDefault": False, "exceptions": []},
    ]
    r = run_inmemory_cpm(
        [_act("A", 6, calendar_id="wd"), _act("B", 6, calendar_id="all")],
        [],
        cals,
        date(2026, 1, 5),
    )
    assert r.early_finish["A"] == date(2026, 1, 12)
    assert r.early_finish["B"] == date(2026, 1, 10)


def test_mon_fri_calendar_skips_weekend():
    # A single dur-6 activity on a Mon-Fri calendar starting Monday
    # 2026-01-05 runs 01-05..01-09 then skips the weekend to finish
    # 2026-01-12.
    cal_wd = [{"id": "wd", "workDays": 31, "isDefault": True, "exceptions": []}]
    r = run_inmemory_cpm(
        [_act("A", 6, calendar_id="wd")],
        [],
        cal_wd,
        date(2026, 1, 5),
    )
    assert r.early_start["A"] == date(2026, 1, 5)
    assert r.early_finish["A"] == date(2026, 1, 12)


def test_long_duration_near_holiday_backward_pass_matches_forward():
    # A lone dur-30 activity is by definition critical: the backward pass
    # must hand back exactly the forward pass's dates. On a 7-day
    # calendar with 2026-01-10 non-working, 30 working days from
    # 2026-01-01 run to 2026-01-31 (31 dates minus the holiday).
    #
    # The backward pass subtracts those 30 days again, which takes the
    # long-jump fast path in _add_working_days. While that jump counted
    # the wrong boundary it lost a day to the holiday and returned an
    # LS of 2026-01-02, giving this activity TF = 1 and dropping it off
    # the critical path.
    cal = [{
        "id": "c",
        "workDays": 127,
        "isDefault": True,
        "exceptions": [{"date": date(2026, 1, 10), "isWorking": False}],
    }]
    r = run_inmemory_cpm([_act("A", 30)], [], cal, date(2026, 1, 1))
    assert r.early_start["A"] == date(2026, 1, 1)
    assert r.early_finish["A"] == date(2026, 1, 31)
    assert r.late_start["A"] == date(2026, 1, 1)
    assert r.late_finish["A"] == date(2026, 1, 31)
    assert r.total_float["A"] == 0
    assert r.is_critical["A"] is True
