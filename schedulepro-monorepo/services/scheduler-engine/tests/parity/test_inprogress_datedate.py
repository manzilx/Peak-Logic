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
    forward from the data date, subject to predecessor + startNotBefore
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

import pytest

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


def test_fully_progressed_finishes_before_data_date():
    # 100% progressed but not marked COMPLETE: no remaining work. The data
    # date is the first day of remaining work, so work that is all done
    # finished by the working day before it — 2026-01-19, not 01-20.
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
    assert r.early_finish["A"] == date(2026, 1, 19)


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
            _act("P", 5, startNotBefore=date(2026, 1, 25)),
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
    # P drives Q's REMAINING work, so both are critical. The backward pass
    # has to hold P against the late start of that remaining work
    # (2026-01-30), not against Q's own late start -- Q's start is historic
    # and cannot move. Measuring P against Q.LS = add(Feb 3, -9) = 2026-01-25
    # capped P's late finish at 01-24 and its late start at 01-20, five days
    # before P's own early start: TF -5 on the activity doing the driving.
    assert r.late_finish["P"] == date(2026, 1, 29)
    assert r.total_float["P"] == 0
    assert r.total_float["Q"] == 0
    assert r.is_critical["P"] is True
    assert r.is_critical["Q"] is True
    # The remaining-work dates the backward pass used, exposed for callers.
    # P has no remaining work of its own, so it appears in neither map.
    assert r.early_remaining_start == {"Q": date(2026, 1, 30)}
    assert r.late_remaining_start == {"Q": date(2026, 1, 30)}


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
    # Legacy pinning schedules no remaining work, so neither map is filled.
    assert r.early_remaining_start == {}
    assert r.late_remaining_start == {}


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
    # Zero float, but never critical: criticality belongs to remaining work.
    assert r.is_critical["F"] is False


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


# ── The data date as a floor (D5) ──────────────────────────────────
#
# Work that hasn't started cannot be scheduled into the past. The
# forward pass used to derive early starts purely from predecessor
# logic and plannedStart, so a NOT_STARTED activity whose predecessor
# completed a month ago was shown starting a month ago too — and the
# TIA then measured delay against a schedule that had already "run"
# in the past. The data date is now a floor on every NOT_STARTED
# early start. It is inert when no data date is supplied.


def test_data_date_floors_not_started_successor_of_completed_pred():
    # P completed 01-01..01-05, so FS logic alone would start S on
    # 2026-01-06. With a data date of 2026-02-01 the unstarted successor
    # is floored to the data date instead.
    r = run_inmemory_cpm(
        [
            _act(
                "P",
                5,
                actualStart=date(2026, 1, 1),
                actualFinish=date(2026, 1, 5),
                status="COMPLETE",
            ),
            _act("S", 5),
        ],
        [_dep("P", "S")],
        _CAL7,
        _START,
        date(2026, 2, 1),
    )
    assert r.early_start["S"] == date(2026, 2, 1)
    assert r.early_finish["S"] == date(2026, 2, 5)


def test_data_date_floors_not_started_without_predecessors():
    # No predecessors and no startNotBefore: the floor applies against the
    # project start rather than against a predecessor date.
    r = run_inmemory_cpm(
        [_act("A", 3)], [], _CAL7, _START, date(2026, 1, 15)
    )
    assert r.early_start["A"] == date(2026, 1, 15)


def test_data_date_floors_milestone():
    # Milestones take the same branch, so they are floored too. A
    # zero-duration activity starts and finishes on the same day.
    r = run_inmemory_cpm(
        [_act("M", 0)], [], _CAL7, _START, date(2026, 1, 15)
    )
    assert r.early_start["M"] == date(2026, 1, 15)
    assert r.early_finish["M"] == date(2026, 1, 15)


def test_start_not_before_after_data_date_unchanged():
    # The floor never pulls anything earlier: a startNotBefore beyond the
    # data date still wins.
    r = run_inmemory_cpm(
        [_act("A", 3, startNotBefore=date(2026, 3, 1))],
        [],
        _CAL7,
        _START,
        date(2026, 2, 1),
    )
    assert r.early_start["A"] == date(2026, 3, 1)


def test_data_date_before_project_start_does_not_pull_earlier():
    # A data date earlier than the project start is a no-op — it must not
    # drag the schedule back before the project begins.
    r = run_inmemory_cpm(
        [_act("A", 3)],
        [],
        _CAL7,
        date(2026, 1, 10),
        date(2026, 1, 5),
    )
    assert r.early_start["A"] == date(2026, 1, 10)


def test_no_data_date_no_floor():
    # Without a data date the forward pass is byte-for-byte as before.
    r = run_inmemory_cpm([_act("A", 3)], [], _CAL7, _START, None)
    assert r.early_start["A"] == date(2026, 1, 1)


# ── Float on in-progress work (D6) ─────────────────────────────────
#
# An in-progress activity's start already happened: it cannot slip, so
# P6 pins its late start to actualStart and measures its total float on
# the FINISH (LF - EF). The engine measured LS - ES instead, which
# compares a late date derived from the REMAINING work against a start
# weeks in the past — so the activity most likely to be driving the
# project reported the most float and dropped off the critical path.


def test_inprogress_driving_finish_is_critical():
    # A is 40% of 10 days with a data date of 2026-01-20: 6 days remain,
    # running 01-20..01-25. That is the project finish, so A is critical.
    # B is unstarted, floored to the data date, and finishes a day earlier
    # with one day of float.
    #
    # Measuring A's float as LS - ES gave add(01-25, -9) = 2026-01-16
    # against ES 2026-01-01 -- TF 15 on the driving activity.
    r = run_inmemory_cpm(
        [
            _act(
                "A",
                10,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=40,
            ),
            _act("B", 5),
        ],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_finish["A"] == date(2026, 1, 25)
    assert r.early_start["B"] == date(2026, 1, 20)
    assert r.early_finish["B"] == date(2026, 1, 24)

    assert r.total_float["A"] == 0
    assert r.is_critical["A"] is True
    assert r.late_start["A"] == date(2026, 1, 1)
    assert r.late_finish["A"] == date(2026, 1, 25)
    assert r.total_float["B"] == 1


def test_inprogress_with_longer_parallel_has_finish_float():
    # Same A, but an 11-day unstarted activity now carries the project to
    # 2026-01-30. A's remaining work can finish five days later than
    # planned without moving the project, so it has five days of float —
    # measured on the finish. Its late start stays on actualStart.
    r = run_inmemory_cpm(
        [
            _act(
                "A",
                10,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=40,
            ),
            _act("G", 11),
        ],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_finish["A"] == date(2026, 1, 25)
    assert r.early_finish["G"] == date(2026, 1, 30)

    assert r.late_finish["A"] == date(2026, 1, 30)
    assert r.total_float["A"] == 5
    assert r.is_critical["A"] is False
    assert r.late_start["A"] == date(2026, 1, 1)
    # The five days of float live on the remaining work, not on the
    # historic start: it may begin as late as 2026-01-25 and still hit LF.
    assert r.early_remaining_start["A"] == date(2026, 1, 20)
    assert r.late_remaining_start["A"] == date(2026, 1, 25)


def test_fully_progressed_inprogress_has_zero_float():
    # 100% progressed with no COMPLETE flag: there is no remaining work to
    # move, so the activity is as immovable as a completed one — zero
    # total AND free float, late dates equal to its early dates.
    #
    # It used to float against the project finish like unstarted work:
    # add(01-20, -9) = 2026-01-11 against ES 2026-01-01, TF 10.
    r = run_inmemory_cpm(
        [
            _act(
                "A",
                10,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=100,
            ),
            _act("G", 20),
        ],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    # Finished by the working day before the data date.
    assert r.early_finish["A"] == date(2026, 1, 19)
    assert r.early_finish["G"] == date(2026, 2, 8)

    assert r.late_finish["A"] == date(2026, 1, 19)
    assert r.late_start["A"] == date(2026, 1, 1)
    assert r.total_float["A"] == 0
    assert r.free_float["A"] == 0
    assert r.is_critical["A"] is False  # pinned: zero float, not critical
    assert "A" not in r.early_remaining_start  # nothing left to start


# ── Remaining duration (D6) ────────────────────────────────────────
#
# Remaining work is ceil(duration * (1 - percentComplete)) and never
# drops below one day while the activity is unfinished. The engine used
# int(round(...)), which rounds a fraction of a day DOWN to zero: a
# 60%-done one-day activity reported no remaining work, got pinned on
# the data date, and every link hanging off it went dead (D7 skips
# links into pinned successors). The ceiling is computed as
# duration - floor(done) rather than math.ceil(duration * (1 - pct)),
# because 10 * (1 - 0.7) is 3.0000000000000004 in IEEE-754 and the
# naive form would charge a 70%-done ten-day activity four days.


@pytest.mark.parametrize(
    ("duration", "percent", "expected_ef", "expected_remaining"),
    [
        (1, 60, date(2026, 1, 20), 1),   # old round(0.4) = 0 pinned it
        (2, 75, date(2026, 1, 20), 1),   # old round(0.5) = 0, banker's rounding
        (3, 84, date(2026, 1, 20), 1),   # old round(0.48) = 0
        (10, 70, date(2026, 1, 22), 3),  # a naive ceil gives 4 -> 2026-01-23
        (10, 99, date(2026, 1, 20), 1),
        (7, 30, date(2026, 1, 24), 5),   # 4.9 -> 5
        (10, 40, date(2026, 1, 25), 6),  # unchanged by this fix
    ],
)
def test_remaining_duration_rounds_up_never_to_zero(
    duration, percent, expected_ef, expected_remaining
):
    r = run_inmemory_cpm(
        [
            _act(
                "A",
                duration,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=percent,
            )
        ],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_finish["A"] == expected_ef
    assert r.early_remaining_start["A"] == date(2026, 1, 20)
    assert r.late_remaining_start["A"] == date(2026, 1, 20)
    # The discriminator: a pinned (zero-remaining) row carries TF 0 but is
    # never critical, so this fails loudly if the rounding pins the row.
    assert r.is_critical["A"] is True
    # Inclusive end, and a 7-day calendar makes working days calendar days.
    assert (expected_ef - r.early_remaining_start["A"]).days + 1 == expected_remaining


def test_partially_done_short_activity_keeps_its_logic_alive():
    # A one-day activity 60% done is the case round() destroyed: with zero
    # remaining it was pinned on the data date, which made its outgoing FS
    # link dead logic (D7). B then started the day after the data date and
    # P -- the activity actually driving A's remaining day -- floated free.
    #
    # Before the fix: A pinned at 2026-01-20, B 01-21..01-30, P late finish
    # 2026-01-30 and total float 6.
    r = run_inmemory_cpm(
        [
            _act("P", 5),
            _act(
                "A",
                1,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=60,
            ),
            _act("B", 10),
        ],
        [_dep("P", "A"), _dep("A", "B")],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_start["P"] == date(2026, 1, 20)
    assert r.early_finish["P"] == date(2026, 1, 24)
    # A's remaining day waits on P, so it runs the day after P finishes.
    assert r.early_finish["A"] == date(2026, 1, 25)
    assert r.early_remaining_start["A"] == date(2026, 1, 25)
    assert r.early_start["B"] == date(2026, 1, 26)
    assert r.early_finish["B"] == date(2026, 2, 4)
    assert r.project_finish == date(2026, 2, 4)
    # The chain is intact, so P drives the project through A.
    assert r.late_finish["P"] == date(2026, 1, 24)
    assert r.total_float["P"] == 0
    assert r.is_critical["P"] is True


def test_inprogress_milestone_is_pinned_at_actual_start():
    # A zero-duration activity with an actual start is a milestone that has
    # already happened: it belongs on the date it happened, with no
    # remaining work. The remaining-duration branch used to hand it
    # ef = data_date, reporting a milestone on 2026-01-20 that the field
    # recorded on 2026-01-10.
    r = run_inmemory_cpm(
        [
            _act(
                "M",
                0,
                actualStart=date(2026, 1, 10),
                status="IN_PROGRESS",
                percentComplete=0,
            ),
            _act("G", 3),
        ],
        [],
        _CAL7,
        _START,
        date(2026, 1, 20),
    )
    assert r.early_start["M"] == date(2026, 1, 10)
    assert r.early_finish["M"] == date(2026, 1, 10)
    assert r.late_start["M"] == date(2026, 1, 10)
    assert r.late_finish["M"] == date(2026, 1, 10)
    assert r.total_float["M"] == 0
    assert r.free_float["M"] == 0
    assert r.is_critical["M"] is False  # pinned: done is never critical
    assert "M" not in r.early_remaining_start
    assert r.project_finish == date(2026, 1, 22)


def test_actual_start_after_data_date_never_gives_ef_before_es():
    # Bad data, but it reaches the engine: an actual start recorded AFTER
    # the status date. Remaining work was floored at the data date alone,
    # so the finish could land before the (later) actual start and the row
    # came back with EF < ES. The floor is max(data_date, actualStart).
    def run(percent):
        return run_inmemory_cpm(
            [
                _act(
                    "A",
                    10,
                    actualStart=date(2026, 1, 25),
                    status="IN_PROGRESS",
                    percentComplete=percent,
                )
            ],
            [],
            _CAL7,
            _START,
            date(2026, 1, 20),
        )

    r = run(60)
    assert r.early_start["A"] == date(2026, 1, 25)
    assert r.early_remaining_start["A"] == date(2026, 1, 25)
    assert r.early_finish["A"] == date(2026, 1, 28)
    assert r.early_finish["A"] >= r.early_start["A"]

    # Fully progressed takes the pin branch, which had the same floor bug.
    full = run(100)
    assert full.early_finish["A"] == date(2026, 1, 25)
    assert full.early_finish["A"] >= full.early_start["A"]


# ── Fully progressed work finishes before the data date (D6) ───────
#
# The data date is start-of-day: project_loader derives it as the latest
# actualFinish + 1 day (or the latest actualStart), and remaining work
# starts ON it. So work that is 100% done finished by the last working
# day strictly BEFORE the data date, in the activity's own calendar. The
# engine used to set EF to the data date itself, which started every FS
# successor a working day late. These use a Mon–Fri calendar so the
# "previous working day" step has weekends and holidays to cross.

_CAL5 = [{"id": "w", "workDays": 31, "isDefault": True, "exceptions": []}]


def _fully_progressed(actual_start: date, calendar_id: str = "w") -> dict:
    return _act(
        "A",
        10,
        calendar_id=calendar_id,
        actualStart=actual_start,
        status="IN_PROGRESS",
        percentComplete=100,
    )


def test_fully_progressed_mid_week_finishes_previous_working_day():
    # Data date Wed 2026-01-14: A finished Tue 01-13, and its FS
    # successor starts on the data date itself.
    r = run_inmemory_cpm(
        [_fully_progressed(date(2026, 1, 5)), _act("B", 3, calendar_id="w")],
        [_dep("A", "B")],
        _CAL5,
        date(2026, 1, 5),
        date(2026, 1, 14),
    )
    assert r.early_start["A"] == date(2026, 1, 5)
    assert r.early_finish["A"] == date(2026, 1, 13)
    assert r.early_start["B"] == date(2026, 1, 14)
    assert r.early_finish["B"] == date(2026, 1, 16)


@pytest.mark.parametrize(
    ("exceptions", "data_date"),
    [
        # Data date Mon 01-19: the weekend sits between it and Fri 01-16.
        ([], date(2026, 1, 19)),
        # Mon 01-19 is a holiday, data date Tue 01-20: still Fri 01-16.
        ([{"date": "2026-01-19", "isWorking": False}], date(2026, 1, 20)),
    ],
)
def test_fully_progressed_after_non_working_gap_finishes_before_the_gap(
    exceptions, data_date
):
    cal = [{"id": "w", "workDays": 31, "isDefault": True, "exceptions": exceptions}]
    r = run_inmemory_cpm(
        [_fully_progressed(date(2026, 1, 5)), _act("B", 3, calendar_id="w")],
        [_dep("A", "B")],
        cal,
        date(2026, 1, 5),
        data_date,
    )
    assert r.early_finish["A"] == date(2026, 1, 16)
    assert r.early_start["B"] == data_date


def test_fully_progressed_with_actual_start_on_data_date():
    # The row's own actual start defined the data date, so there is no
    # working day between them: EF is the actual start, never EF < ES.
    r = run_inmemory_cpm(
        [_fully_progressed(date(2026, 1, 14))],
        [],
        _CAL5,
        date(2026, 1, 5),
        date(2026, 1, 14),
    )
    assert r.early_start["A"] == date(2026, 1, 14)
    assert r.early_finish["A"] == date(2026, 1, 14)
    assert r.early_finish["A"] >= r.early_start["A"]


def test_fully_progressed_before_data_date_is_pinned_with_zero_float():
    # Moving EF off the data date must not loosen the pin: late dates
    # equal early dates, zero total and free float, never critical —
    # even with a successor and a longer parallel path to float against.
    r = run_inmemory_cpm(
        [
            _fully_progressed(date(2026, 1, 5)),
            _act("B", 3, calendar_id="w"),
            _act("G", 20, calendar_id="w"),
        ],
        [_dep("A", "B")],
        _CAL5,
        date(2026, 1, 5),
        date(2026, 1, 14),
    )
    assert r.early_finish["A"] == date(2026, 1, 13)
    assert r.late_finish["A"] == date(2026, 1, 13)
    assert r.late_start["A"] == date(2026, 1, 5)
    assert r.total_float["A"] == 0
    assert r.free_float["A"] == 0
    assert r.is_critical["A"] is False
    assert "A" not in r.early_remaining_start
    assert "A" not in r.late_remaining_start
