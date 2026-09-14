"""Parity tests for lag arithmetic across two different calendars.

The forward pass counts a link's lag in the SUCCESSOR's calendar — that
is what "start 2 days after A finishes" means when the successor works
weekends and the predecessor does not. The backward pass and the free
float loop used to un-count it in the PREDECESSOR's calendar, and then
handed the predecessor a late finish that wasn't even one of its own
working days. On a single calendar the two agree and nothing showed;
the moment the ends of a link differ, the predecessor picked up
phantom negative float while sitting on the critical path, and the
project finish (whoever's calendar it belongs to) leaked a spare day
into every Mon–Fri activity.

`_pred_limit` now inverts a relationship end-to-end: lag is removed in
the successor's calendar, and only the final "one day before" /
"floor onto a day I can work" step uses the predecessor's. The project
finish is floored to each activity's own calendar before it is used as
a late-finish candidate.

Two of these are property tests rather than hand-worked examples,
because the tempting one-line "fix" (use the successor's calendar
throughout) passes every single example and is still wrong.

Pure-engine tests (no database). 2026-01-05 is a Monday, 2026-01-09 the
Friday after it, 2026-01-10 a Saturday, 2026-01-11 a Sunday and
2026-01-12 the following Monday. Inclusive-end convention:
EF = ES + duration - 1.
"""

from __future__ import annotations

from datetime import date

from app.services.inmemory_cpm import (
    InMemoryCalCache,
    _pred_limit,
    run_inmemory_cpm,
)

# wd: Mon–Fri. ws: Mon–Sat. all: every day.
_CALS = [
    {"id": "wd", "workDays": 31, "isDefault": True, "exceptions": []},
    {"id": "ws", "workDays": 63, "isDefault": False, "exceptions": []},
    {"id": "all", "workDays": 127, "isDefault": False, "exceptions": []},
]

# The property sweeps add a Mon–Fri calendar with a mid-week holiday, so
# that "working day" and "weekday" cannot be confused for one another.
_CALS_PROP = _CALS + [
    {
        "id": "wdh",
        "workDays": 31,
        "isDefault": False,
        "exceptions": [{"date": date(2026, 1, 7), "isWorking": False}],
    }
]
_PROP_CAL_IDS = ("wd", "ws", "all", "wdh")
_DEP_TYPES = ("FS", "SS", "FF", "SF")

_MON = date(2026, 1, 5)


def _act(act_id: str, duration: int, calendar_id: str, **overrides) -> dict:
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


def test_fs_lag_into_seven_day_successor_has_no_phantom_negative_float():
    # A (Mon–Fri, dur 5) runs 01-05..Fri 01-09. B works every day, so its
    # FS+2 lag is counted in 7-day time: 01-10, 01-11, 01-12 -> B starts
    # Mon 01-12 and finishes 01-14, the project finish.
    #
    # Inverting that link has to give back Fri 01-09 exactly. Removing the
    # 2-day lag in A's Mon–Fri calendar instead landed on 01-07 and gave
    # A a late start of 01-01 -- TF -2 on a driving activity.
    r = run_inmemory_cpm(
        [_act("A", 5, "wd"), _act("B", 3, "all")],
        [_dep("A", "B", "FS", 2)],
        _CALS,
        _MON,
    )
    assert not r.errors, f"CPM errors: {r.errors}"
    assert r.early_finish["A"] == date(2026, 1, 9)
    assert r.early_start["B"] == date(2026, 1, 12)
    assert r.early_finish["B"] == date(2026, 1, 14)

    assert r.late_finish["A"] == date(2026, 1, 9)
    assert r.total_float["A"] == 0
    assert r.is_critical["A"] is True
    assert r.free_float["A"] == 0
    assert r.total_float["B"] == 0


def test_mon_sat_predecessor_finishing_saturday_keeps_saturday_late_finish():
    # A (Mon–Sat, dur 6) runs 01-05..Sat 01-10. B is Mon–Fri, so FS+0 puts
    # it on Mon 01-12. A's late finish is the last day A CAN WORK before
    # B's late start -- Saturday 01-10, which is one of A's working days
    # even though it is not one of B's.
    #
    # A "just use the successor's calendar" fix walks back in Mon–Fri time
    # and returns Fri 01-09, costing A a day it is entitled to and
    # reporting TF -1.
    r = run_inmemory_cpm(
        [_act("A", 6, "ws"), _act("B", 2, "wd")],
        [_dep("A", "B", "FS", 0)],
        _CALS,
        _MON,
    )
    assert not r.errors, f"CPM errors: {r.errors}"
    assert r.early_finish["A"] == date(2026, 1, 10)
    assert r.early_start["B"] == date(2026, 1, 12)

    assert r.late_finish["A"] == date(2026, 1, 10)
    assert r.total_float["A"] == 0


def test_ss_lag_across_weekend():
    # A (Mon–Fri, dur 2) is held to Fri 01-09 by startNotBefore and finishes
    # Mon 01-12. B works every day and starts SS+2 after A -- 01-10,
    # 01-11 -> Sun 01-11, finishing 01-14.
    #
    # The inverse of that SS link is Fri 01-09: A's latest working day
    # from which two 7-day steps still reach 01-11. Counting the lag in
    # Mon–Fri time reached 01-08 and gave A TF -1.
    r = run_inmemory_cpm(
        [
            _act("A", 2, "wd", startNotBefore=date(2026, 1, 9)),
            _act("B", 4, "all"),
        ],
        [_dep("A", "B", "SS", 2)],
        _CALS,
        _MON,
    )
    assert not r.errors, f"CPM errors: {r.errors}"
    assert r.early_start["A"] == date(2026, 1, 9)
    assert r.early_finish["A"] == date(2026, 1, 12)
    assert r.early_start["B"] == date(2026, 1, 11)
    assert r.early_finish["B"] == date(2026, 1, 14)

    assert r.total_float["B"] == 0
    assert r.late_start["A"] == date(2026, 1, 9)
    assert r.total_float["A"] == 0
    assert r.free_float["A"] == 0


def test_seven_day_predecessor_keeps_genuine_weekend_float():
    # The mirror image, and the reason the fix has to be asymmetric: A
    # works every day and finishes Fri 01-09; B is Mon–Fri and cannot
    # start before Mon 01-12 regardless. A really can slip into the
    # weekend, so its 2 days of float are genuine, not phantom.
    #
    # Unchanged by this unit -- it pins that we did not over-correct.
    r = run_inmemory_cpm(
        [_act("A", 5, "all"), _act("B", 2, "wd")],
        [_dep("A", "B", "FS", 0)],
        _CALS,
        _MON,
    )
    assert not r.errors, f"CPM errors: {r.errors}"
    assert r.early_finish["A"] == date(2026, 1, 9)
    assert r.early_start["B"] == date(2026, 1, 12)

    assert r.late_finish["A"] == date(2026, 1, 11)
    assert r.total_float["A"] == 2
    assert r.free_float["A"] == 2


def test_project_end_is_floored_to_activity_calendar():
    # The project finish belongs to whoever finishes last -- here G, which
    # works every day and ends Sat 01-10. A is Mon–Fri and unrelated to G:
    # its late finish is the latest day A can work, Fri 01-09.
    #
    # Handing A the raw project end gave it a Saturday late finish, a
    # late start of Thu 01-08 and 3 days of float where it has 2.
    r = run_inmemory_cpm(
        [_act("A", 3, "wd"), _act("G", 6, "all")],
        [],
        _CALS,
        _MON,
    )
    assert not r.errors, f"CPM errors: {r.errors}"
    assert r.early_start["A"] == date(2026, 1, 5)
    assert r.early_finish["A"] == date(2026, 1, 7)
    assert r.early_finish["G"] == date(2026, 1, 10)
    assert r.project_finish == date(2026, 1, 10)

    assert r.late_finish["A"] == date(2026, 1, 9)
    assert r.late_start["A"] == date(2026, 1, 7)
    assert r.total_float["A"] == 2


def test_two_activity_chain_property():
    # Sweep every calendar pair, dependency type, lag and duration pair
    # over a bare A -> B chain and check the invariants that must hold for
    # ANY two-activity network:
    #
    #   - nothing negative: a network with no constraints and no progress
    #     cannot owe time to anyone;
    #   - whoever ends on the project finish is critical;
    #   - on a SINGLE calendar the predecessor of a two-activity chain is
    #     always fully driving -- there is nothing else for it to slip
    #     against -- so both its total and free float are zero.
    #
    # Note what is NOT asserted. TF_A == TF_B is false in general (an
    # SS/SF link into a shorter successor leaves the successor real
    # float), and FF <= TF is false too, so neither is checked. Across
    # DIFFERENT calendars TF_A is only required to be non-negative: a
    # 7-day predecessor feeding a Mon–Fri successor owns the weekend.
    for s_cal in _PROP_CAL_IDS:
        for p_cal in _PROP_CAL_IDS:
            for dep_type in _DEP_TYPES:
                for lag in range(-3, 6):
                    for dur_a in (1, 3, 7, 12):
                        for dur_b in (1, 4, 12):
                            r = run_inmemory_cpm(
                                [
                                    _act("A", dur_a, p_cal),
                                    _act("B", dur_b, s_cal),
                                ],
                                [_dep("A", "B", dep_type, lag)],
                                _CALS_PROP,
                                _MON,
                            )
                            where = (
                                f"P_cal={p_cal} S_cal={s_cal} "
                                f"{dep_type}{lag:+d} "
                                f"dur_A={dur_a} dur_B={dur_b}"
                            )
                            assert r.errors == [], where
                            assert r.total_float["A"] >= 0, where
                            assert r.total_float["B"] >= 0, where
                            assert r.free_float["A"] >= 0, where
                            for act_id in ("A", "B"):
                                if r.early_finish[act_id] == r.project_finish:
                                    assert r.total_float[act_id] == 0, (
                                        f"{act_id} on project finish: {where}"
                                    )
                            if s_cal == p_cal:
                                assert r.total_float["A"] == 0, where
                                assert r.free_float["A"] == 0, where


def _is_working(cal: InMemoryCalCache, d: date, cal_id: str) -> bool:
    """A date is working exactly when flooring it changes nothing."""
    return cal.floor_working(d, cal_id) == d


def _forward(
    cal: InMemoryCalCache, dep_type: str, lag: int, x: date, succ_cid: str
) -> date:
    """The forward pass's map for one edge, copied verbatim from the engine."""
    if dep_type == "FS":
        base = cal.add_days(x, 1, succ_cid)
        return cal.add_days(base, lag, succ_cid) if lag else base
    return cal.add_days(x, lag, succ_cid) if lag else x


def test_pred_limit_is_maximal():
    # `_pred_limit` claims to return the LATEST predecessor working date
    # whose forward map still lands the successor at or before the limit.
    # Brute-force that claim against the forward map itself, over every
    # calendar pair, dependency type, lag and limit date -- including
    # limits that fall on a non-working day, which is where the missing
    # floor used to show up.
    cal = InMemoryCalCache(_CALS_PROP)
    limits = [
        date.fromordinal(date(2026, 1, 5).toordinal() + i) for i in range(21)
    ]

    for s_cal in _PROP_CAL_IDS:
        for p_cal in _PROP_CAL_IDS:
            for dep_type in _DEP_TYPES:
                for lag in range(-3, 6):
                    for limit_date in limits:
                        got = _pred_limit(
                            cal, dep_type, lag, limit_date, s_cal, p_cal
                        )
                        satisfying = [
                            x
                            for x in (
                                date.fromordinal(limit_date.toordinal() + k)
                                for k in range(-45, 16)
                            )
                            if _is_working(cal, x, p_cal)
                            and cal.next_working(
                                _forward(cal, dep_type, lag, x, s_cal), s_cal
                            )
                            <= limit_date
                        ]
                        where = (
                            f"P_cal={p_cal} S_cal={s_cal} "
                            f"{dep_type}{lag:+d} limit={limit_date}"
                        )
                        assert satisfying, where
                        assert got == max(satisfying), (
                            f"{where}: got {got}, max {max(satisfying)}"
                        )
                        assert _is_working(cal, got, p_cal), where
