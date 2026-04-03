"""Calendar-aware scheduling utilities.

Wraps date_utils with database calendar lookups so the CPM engine
can compute dates without knowing about the DB layer directly.
"""

from datetime import date
from typing import Dict, Optional, Set, Tuple

from db.models import Calendar, CalendarException
from utils.date_utils import (
    add_working_days,
    find_next_working_day,
    get_work_day_set,
    is_working_day,
    working_days_between,
)


class CalendarCache:
    """Caches calendar work-day sets and exceptions for fast lookups during CPM."""

    def __init__(self, session):
        self._cache: Dict[int, Tuple[Set[int], Set[date], Set[date]]] = {}
        self._default_work_days = get_work_day_set(31)  # Mon-Fri
        self._load_all(session)

    def _load_all(self, session):
        calendars = session.query(Calendar).all()
        for cal in calendars:
            work_days = get_work_day_set(cal.work_days)
            holidays = set()
            extra_work = set()
            for exc in cal.exceptions:
                if exc.is_working:
                    extra_work.add(exc.date)
                else:
                    holidays.add(exc.date)
            self._cache[cal.id] = (work_days, holidays, extra_work)

    def get(self, calendar_id: Optional[int]) -> Tuple[Set[int], Set[date], Set[date]]:
        if calendar_id and calendar_id in self._cache:
            return self._cache[calendar_id]
        return (self._default_work_days, set(), set())


def schedule_add_days(start: date, days: int, calendar_id: Optional[int], cache: CalendarCache) -> date:
    """Add working days using a cached calendar."""
    work_days, holidays, extra_work = cache.get(calendar_id)
    return add_working_days(start, days, work_days, holidays, extra_work)


def schedule_days_between(start: date, end: date, calendar_id: Optional[int], cache: CalendarCache) -> int:
    """Count working days between two dates using a cached calendar."""
    work_days, holidays, extra_work = cache.get(calendar_id)
    return working_days_between(start, end, work_days, holidays, extra_work)


def schedule_next_working_day(d: date, calendar_id: Optional[int], cache: CalendarCache, direction: int = 1) -> date:
    """Find next working day using a cached calendar."""
    work_days, holidays, extra_work = cache.get(calendar_id)
    return find_next_working_day(d, work_days, holidays, extra_work, direction)


def schedule_is_working_day(d: date, calendar_id: Optional[int], cache: CalendarCache) -> bool:
    """Check if a date is a working day using a cached calendar."""
    work_days, holidays, extra_work = cache.get(calendar_id)
    return is_working_day(d, work_days, holidays, extra_work)
