"""Parity tests for the calendar helpers under the in-memory CPM.

`_add_working_days` and `_working_days_between` each carry a fast path
that jumps whole weeks instead of stepping one day at a time. Those fast
paths are pure optimizations: they must return exactly what the slow
walk returns. Two of them did not.

  - `_add_working_days` going backward counted the working days in
    `(candidate, current]`, but the loop it replaces advances `current`
    *before* testing it, so a backward walk actually visits
    `[candidate, current)`. Whenever a calendar exception sat on one of
    the two end dates the jump was off by one. Symptom: a dur-30
    activity spanning a holiday got a late start one day after its early
    start and reported TF = 1 while sitting on the critical path.
  - `_working_days_between` subtracted a holiday even when the same date
    was also in `extra_work`. `_is_working_day` tests `extra_work`
    first, so such a date *is* a working day and must not be subtracted.

Each fast path is checked against a naive loop copied from the engine's
own slow path, over a grid of durations, calendars and exception
placements. Pure-engine tests (no database).

2026-01-05 is a Monday, 2026-01-10 the Saturday after it, 2026-01-14 a
Wednesday (a working day on all three calendars used here).
"""

from __future__ import annotations

from datetime import date

from app.services.inmemory_cpm import (
    _add_working_days,
    _get_work_day_set,
    _is_working_day,
    _working_days_between,
)

_START = date(2026, 1, 5)  # Monday
_SAT = date(2026, 1, 10)  # first Saturday after _START
_SUN = date(2026, 1, 11)  # first Sunday after _START
_MIDWEEK_HOLIDAY = date(2026, 1, 14)  # Wednesday
_BITMASKS = (31, 63, 127)  # Mon–Fri, Mon–Sat, every day


def _naive_add(
    start: date, days: int, wd: set[int], hols: set[date], extra: set[date]
) -> date:
    """The slow path of `_add_working_days`, with no fast path."""
    if days == 0:
        return start
    step = 1 if days > 0 else -1
    remaining = abs(days)
    current = start
    while remaining > 0:
        current = date.fromordinal(current.toordinal() + step)
        if _is_working_day(current, wd, hols, extra):
            remaining -= 1
    return current


def _naive_between(
    start: date, end: date, wd: set[int], hols: set[date], extra: set[date]
) -> int:
    """The slow path of `_working_days_between`, with no fast path."""
    if start >= end:
        return 0
    count = 0
    current = date.fromordinal(start.toordinal() + 1)
    while current <= end:
        if _is_working_day(current, wd, hols, extra):
            count += 1
        current = date.fromordinal(current.toordinal() + 1)
    return count


def test_add_working_days_negative_boundary():
    # 7-day calendar, 2026-01-10 a holiday. Walking 29 working days back
    # from 2026-01-31 visits [candidate, 2026-01-31): Jan 30 down to
    # Jan 1 is 30 dates, minus the Jan 10 holiday = 29 working days, so
    # the answer is 2026-01-01.
    #
    # The old fast path jumped to candidate = Jan 10 and counted the
    # wrong half-open window, (Jan 10, Jan 31] = 21 working days (the
    # holiday itself excluded), instead of [Jan 10, Jan 31) = 20. It
    # then walked 8 more days back and returned 2026-01-02.
    assert _add_working_days(
        date(2026, 1, 31),
        -29,
        {0, 1, 2, 3, 4, 5, 6},
        {date(2026, 1, 10)},
        set(),
    ) == date(2026, 1, 1)


def test_add_working_days_grid_matches_naive():
    # The fast path must be indistinguishable from the slow walk in both
    # directions, on all three calendars, with a holiday anywhere in the
    # first four weeks, and with the weekend after _START turned into
    # working time.
    for bitmask in _BITMASKS:
        wd = _get_work_day_set(bitmask)
        for k in range(0, 29):
            hols = {date.fromordinal(_START.toordinal() + k)}
            for extra in (set(), {_SAT, _SUN}):
                for days in range(15, 71):
                    for signed in (days, -days):
                        assert _add_working_days(
                            _START, signed, wd, hols, extra
                        ) == _naive_add(_START, signed, wd, hols, extra), (
                            f"bitmask={bitmask} days={signed} "
                            f"holiday=_START+{k} extra={sorted(extra)}"
                        )


def test_add_then_subtract_round_trip():
    # Adding n working days then subtracting n again returns the date we
    # started from — but only from a working start. From a non-working
    # start the backward walk lands on the previous working day instead,
    # so those starts are skipped rather than asserted.
    hols = {_MIDWEEK_HOLIDAY}
    for bitmask in _BITMASKS:
        wd = _get_work_day_set(bitmask)
        for i in range(21):
            start = date.fromordinal(date(2026, 1, 1).toordinal() + i)
            if not _is_working_day(start, wd, hols, set()):
                continue
            for n in range(15, 41):
                forward = _add_working_days(start, n, wd, hols, set())
                assert _add_working_days(forward, -n, wd, hols, set()) == start, (
                    f"bitmask={bitmask} start={start} n={n} "
                    f"forward={forward}"
                )


def test_between_extra_overrides_holiday():
    # Mon–Fri, 2026-01-05 → 2026-02-02 is 28 calendar days = 20 working
    # days. 2026-01-14 (a Wednesday) is both a holiday and an extra work
    # day; _is_working_day checks extra_work first, so the day stays
    # working and must not be subtracted. The old fast path subtracted
    # it anyway and returned 19.
    assert _working_days_between(
        date(2026, 1, 5),
        date(2026, 2, 2),
        {0, 1, 2, 3, 4},
        {date(2026, 1, 14)},
        {date(2026, 1, 14)},
    ) == 20


def test_between_sweep_matches_naive():
    # Spans of 15..60 days on all three calendars, a holiday anywhere in
    # the first four weeks, and the Saturday after _START as extra work
    # time. At k = 5 the holiday lands on that Saturday, which is the
    # both-sets case the fast path used to get wrong.
    for bitmask in _BITMASKS:
        wd = _get_work_day_set(bitmask)
        for span in range(15, 61):
            end = date.fromordinal(_START.toordinal() + span)
            for k in range(0, 29):
                hols = {date.fromordinal(_START.toordinal() + k)}
                assert _working_days_between(
                    _START, end, wd, hols, {_SAT}
                ) == _naive_between(_START, end, wd, hols, {_SAT}), (
                    f"bitmask={bitmask} span={span} holiday=_START+{k}"
                )
