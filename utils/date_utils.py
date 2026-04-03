"""Date utility functions for working day calculations."""

from datetime import date, timedelta
from typing import Optional, Set


def get_work_day_set(work_days_bitmask: int) -> Set[int]:
    """Convert bitmask to set of weekday integers (0=Mon, 6=Sun)."""
    days = set()
    for i in range(7):
        if work_days_bitmask & (1 << i):
            days.add(i)
    return days


def is_working_day(
    d: date,
    work_days: Set[int],
    holidays: Optional[Set[date]] = None,
    extra_work_days: Optional[Set[date]] = None,
) -> bool:
    """Check if a date is a working day given calendar settings."""
    if extra_work_days and d in extra_work_days:
        return True
    if holidays and d in holidays:
        return False
    return d.weekday() in work_days


def add_working_days(
    start: date,
    days: int,
    work_days: Set[int],
    holidays: Optional[Set[date]] = None,
    extra_work_days: Optional[Set[date]] = None,
) -> date:
    """Add working days to a date. Negative days go backward."""
    if days == 0:
        return start

    direction = 1 if days > 0 else -1
    remaining = abs(days)
    current = start

    while remaining > 0:
        current += timedelta(days=direction)
        if is_working_day(current, work_days, holidays, extra_work_days):
            remaining -= 1

    return current


def working_days_between(
    start: date,
    end: date,
    work_days: Set[int],
    holidays: Optional[Set[date]] = None,
    extra_work_days: Optional[Set[date]] = None,
) -> int:
    """Count working days between two dates (exclusive of start, inclusive of end)."""
    if start >= end:
        return 0

    count = 0
    current = start
    while current < end:
        current += timedelta(days=1)
        if is_working_day(current, work_days, holidays, extra_work_days):
            count += 1

    return count


def find_next_working_day(
    d: date,
    work_days: Set[int],
    holidays: Optional[Set[date]] = None,
    extra_work_days: Optional[Set[date]] = None,
    direction: int = 1,
) -> date:
    """Find the next (or previous) working day from a given date."""
    current = d
    while not is_working_day(current, work_days, holidays, extra_work_days):
        current += timedelta(days=direction)
    return current
