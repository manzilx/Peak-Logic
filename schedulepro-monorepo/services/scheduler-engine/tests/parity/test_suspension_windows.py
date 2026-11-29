"""Suspension windows: work pauses inside the window and resumes after it.

An activity carrying ``suspensions`` gets a WORK calendar — its base
calendar minus the suspended dates. Its own work (duration walks, start
snapping, late dates, float) runs on the work calendar; relationship lag
is counted in the successor's BASE calendar and never pauses. These tests
pin that split on the kernel alone, then check the TIA hands the kernel
the right window for SUSPENSION and multi-activity DURATION_EXTENSION.

Mon–Fri default calendar, project start Monday 2026-01-05; ``jan(n)`` is
January 2026.
"""

from __future__ import annotations

from datetime import date

from app.adapters.postgres_models import (
    Activity,
    Calendar,
    DelayEvent,
    DelayEventActivity,
    Dependency,
    Project,
)
from app.schemas.tia import RunTiaRequest
from app.services.inmemory_cpm import InMemoryCalCache, run_inmemory_cpm
from app.services.postgres_tia_service import (
    _apply_delay_to_activities,
    _suspension_window,
    run_tia_postgres,
)


_WEEKDAYS = [{"id": "wk", "isDefault": True, "workDays": 31}]
_CAL7 = [{"id": "c", "workDays": 127, "isDefault": True, "exceptions": []}]
_START = date(2026, 1, 5)


def jan(day: int) -> date:
    return date(2026, 1, day)


def _act(act_id: str, duration: int, **overrides) -> dict:
    act = {
        "id": act_id,
        "code": act_id,
        "calendarId": None,
        "duration": duration,
        "actualStart": None,
        "actualFinish": None,
        "plannedStart": None,
        "percentComplete": None,
        "status": "NOT_STARTED",
    }
    act.update(overrides)
    return act


def _link(pred: str, succ: str, kind: str = "FS", lag: int = 0) -> dict:
    return {"predecessorId": pred, "successorId": succ, "type": kind, "lagDays": lag}


def _run(activities, dependencies=(), calendars=None, data_date=None):
    result = run_inmemory_cpm(
        activities,
        list(dependencies),
        _WEEKDAYS if calendars is None else calendars,
        _START,
        data_date=data_date,
    )
    assert not result.errors
    return result


# ── Kernel ───────────────────────────────────────────────────────────


def test_suspended_day_is_skipped_by_the_duration_walk():
    result = _run([_act("A", 5, suspensions=[(jan(8), jan(8))])])

    assert result.early_start["A"] == jan(5)
    assert result.early_finish["A"] == jan(12)
    assert result.total_float["A"] == 0
    assert result.is_critical["A"]


def test_successor_follows_the_suspended_finish():
    result = _run(
        [_act("A", 5, suspensions=[(jan(8), jan(8))]), _act("B", 2)],
        [_link("A", "B")],
    )

    assert (result.early_start["B"], result.early_finish["B"]) == (jan(13), jan(14))
    assert result.late_finish["A"] == jan(12)
    assert result.total_float["A"] == 0
    assert result.free_float["A"] == 0


def test_lag_is_not_paused_by_the_successor_suspension():
    without_lag = _run(
        [_act("P", 1), _act("S", 2, suspensions=[(jan(6), jan(8))])],
        [_link("P", "S")],
    )
    assert (without_lag.early_start["S"], without_lag.early_finish["S"]) == (jan(9), jan(12))
    assert without_lag.total_float["P"] == 3
    assert without_lag.free_float["P"] == 3

    # Two lag days counted in the base calendar end on Jan 8, inside the
    # window; the start snaps to Jan 9 rather than waiting out the lag.
    with_lag = _run(
        [_act("P", 1), _act("S", 2, suspensions=[(jan(6), jan(8))])],
        [_link("P", "S", lag=2)],
    )
    assert with_lag.early_start["S"] == jan(9)
    assert with_lag.early_finish["S"] == jan(12)
    assert with_lag.late_finish["P"] == jan(6)
    assert with_lag.total_float["P"] == 1
    assert with_lag.free_float["P"] == 1


def test_milestone_cannot_land_inside_a_window():
    result = _run([_act("M", 0, suspensions=[(jan(5), jan(6))]), _act("X", 5)])

    assert result.early_start["M"] == result.early_finish["M"] == jan(7)
    assert result.total_float["M"] == 2

    driven = _run(
        [_act("P", 3), _act("M", 0, suspensions=[(jan(7), jan(8))])],
        [_link("P", "M", "FF")],
    )
    assert driven.early_start["M"] == driven.early_finish["M"] == jan(9)


def test_completed_work_ignores_its_suspension():
    result = _run(
        [
            _act("C", 3, actualStart=jan(5), actualFinish=jan(7),
                 status="COMPLETE", suspensions=[(jan(6), jan(6))]),
            _act("N", 2),
        ],
        data_date=jan(8),
    )

    assert (result.early_start["C"], result.early_finish["C"]) == (jan(5), jan(7))
    assert result.total_float["C"] == 0
    assert not result.is_critical["C"]
    assert (result.early_start["N"], result.early_finish["N"]) == (jan(8), jan(9))


def test_fully_progressed_work_finishes_on_the_last_base_day():
    result = _run(
        [_act("F", 4, actualStart=jan(5), percentComplete=1.0,
              status="IN_PROGRESS", suspensions=[(jan(9), jan(9))])],
        data_date=jan(12),
    )

    assert result.early_finish["F"] == jan(9)
    assert result.total_float["F"] == 0
    assert not result.is_critical["F"]


def test_window_before_the_data_date_costs_the_remaining_work_nothing():
    result = _run(
        [_act("A", 10, actualStart=jan(5), percentComplete=0.5,
              status="IN_PROGRESS", suspensions=[(jan(7), jan(8))])],
        data_date=jan(12),
    )

    assert result.early_remaining_start["A"] == jan(12)
    assert result.early_finish["A"] == jan(16)


def test_window_before_the_activity_starts_costs_nothing():
    result = _run(
        [_act("P", 5), _act("A", 3, suspensions=[(jan(6), jan(7))])],
        [_link("P", "A")],
    )

    assert (result.early_start["A"], result.early_finish["A"]) == (jan(12), jan(14))
    assert result.total_float["P"] == result.total_float["A"] == 0


def test_window_after_the_finish_only_reduces_float():
    result = _run([_act("A", 5, suspensions=[(jan(15), jan(16))]), _act("X", 10)])

    assert result.project_finish == jan(16)
    assert (result.early_start["A"], result.early_finish["A"]) == (jan(5), jan(9))
    assert result.late_finish["A"] == jan(14)
    assert result.late_start["A"] == jan(8)
    assert result.total_float["A"] == 3
    assert result.free_float["A"] == 3


def test_overlapping_windows_are_a_union_not_a_sum():
    result = _run([_act("A", 5, suspensions=[(jan(7), jan(8)), (jan(8), jan(9))])])

    assert result.early_finish["A"] == jan(14)


def test_window_on_non_working_days_costs_nothing():
    result = _run([_act("A", 5, suspensions=[(jan(10), jan(11))])])

    assert result.early_finish["A"] == jan(9)
    assert result.total_float["A"] == 0


def test_suspension_removes_an_exception_working_day():
    calendars = [{
        "id": "wk", "isDefault": True, "workDays": 31,
        "exceptions": [{"date": jan(10), "isWorking": True}],
    }]

    assert _run([_act("A", 6)], calendars=calendars).early_finish["A"] == jan(10)
    suspended = _run(
        [_act("A", 6, suspensions=[(jan(10), jan(10))])], calendars=calendars
    )
    assert suspended.early_finish["A"] == jan(12)


def test_remaining_work_float_stays_on_the_finish():
    activity = _act("A", 10, actualStart=jan(5), percentComplete=0.5,
                    status="IN_PROGRESS", suspensions=[(jan(13), jan(14))])
    result = _run([dict(activity)], data_date=jan(12))

    assert result.early_remaining_start["A"] == jan(12)
    assert result.early_finish["A"] == jan(20)
    assert result.late_remaining_start["A"] == jan(12)
    assert result.total_float["A"] == 0
    assert result.late_start["A"] == jan(5)

    # No calendars at all: the Mon–Sat fallback works Saturday Jan 17.
    six_day = _run([dict(activity)], calendars=[], data_date=jan(12))
    assert six_day.early_finish["A"] == jan(19)
    assert six_day.late_remaining_start["A"] == jan(12)


def test_reversed_interval_is_reported():
    result = run_inmemory_cpm(
        [_act("A", 5, suspensions=[(jan(9), jan(8))])], [], _WEEKDAYS, _START
    )

    assert result.errors
    assert "suspension" in result.errors[0]


def test_suspended_actual_start_measures_float_on_the_finish():
    result = _run(
        [
            _act("A", 1),
            _act("B", 4, actualStart=jan(5), suspensions=[(jan(6), jan(8))]),
            _act("C", 2, suspensions=[(jan(6), jan(8))]),
            _act("D", 4, actualStart=jan(5), suspensions=[(jan(5), jan(7))]),
        ],
        [_link("A", "C", "FF", 1)],
    )

    assert result.early_finish["B"] == result.early_finish["D"] == jan(13)
    assert result.total_float["B"] == result.total_float["D"] == 0
    assert result.is_critical["B"] and result.is_critical["D"]


# ── TIA: the window handed to the kernel ─────────────────────────────


def _extension(affected: list[str]) -> dict:
    return {
        "id": "ext",
        "name": "Extension",
        "affectedActivityIds": affected,
        "delayType": "DURATION_EXTENSION",
        "durationDays": 3,
        "startDate": jan(7),
    }


def _chain():
    activities = [
        _act("A", 5, calendarId="c"),
        _act("B", 5, calendarId="c"),
    ]
    return activities, [_link("A", "B")]


def test_shared_extension_suspends_every_affected_activity():
    activities, dependencies = _chain()
    _apply_delay_to_activities(
        activities, dependencies, _extension(["A", "B"]), InMemoryCalCache(_CAL7)
    )
    result = _run(activities, dependencies, calendars=_CAL7)

    assert [a["suspensions"] for a in activities] == [[(jan(7), jan(9))]] * 2
    assert [a["duration"] for a in activities] == [5, 5]
    assert not [a for a in activities if a["id"].startswith("__DELAY_")]
    assert result.early_finish["A"] == jan(12)
    assert (result.early_start["B"], result.early_finish["B"]) == (jan(13), jan(17))
    assert result.project_finish == jan(17)


def test_single_activity_extension_still_extends_the_duration():
    activities, dependencies = _chain()
    _apply_delay_to_activities(
        activities, dependencies, _extension(["A"]), InMemoryCalCache(_CAL7)
    )
    result = _run(activities, dependencies, calendars=_CAL7)

    assert activities[0]["duration"] == 8
    assert "suspensions" not in activities[0]
    assert result.project_finish == jan(17)


def test_window_is_counted_in_the_project_default_calendar():
    calendars = _WEEKDAYS + [{"id": "all", "workDays": 127}]
    cal_cache = InMemoryCalCache(calendars)
    activities = [_act("A", 7, calendarId="all")]
    event = {
        "id": "susp",
        "name": "Suspension",
        "affectedActivityIds": ["A"],
        "delayType": "SUSPENSION",
        "durationDays": 2,
        "startDate": jan(9),
    }
    _apply_delay_to_activities(activities, [], event, cal_cache)
    result = _run(activities, calendars=calendars)

    # Fri Jan 9 and Mon Jan 12 are the two default working days; the
    # weekend in between is suspended too, for a seven-day activity.
    assert activities[0]["suspensions"] == [(jan(9), jan(12))]
    assert result.early_finish["A"] == jan(15)

    def window(start: date, days: int):
        return _suspension_window({"startDate": start, "durationDays": days}, cal_cache)

    assert window(jan(9), 1) == (jan(9), jan(9))
    assert window(jan(10), 1) == (jan(10), jan(12))
    assert window(jan(9), 2) == (jan(9), jan(12))


def test_activity_shift_agrees_with_moved_days_when_start_and_finish_differ(
    monkeypatch, session_factory
):
    """P 2d -> S 5d (FS). Suspending P on Jan 5-6 pushes S to start Jan 9
    (+2); suspending S on Jan 12-14 then holds that start and pushes only
    its finish, Jan 13 -> Jan 20 (+5). The Gantt shift is the larger, 5."""
    session = session_factory()
    session.add_all([
        Project(id="project", organizationId="org", name="Project", startDate=_START),
        Calendar(id="wk", projectId="project", name="Weekdays", workDays=31, isDefault=True),
        Activity(id="P", projectId="project", code="P", name="Pred", duration=2),
        Activity(id="S", projectId="project", code="S", name="Succ", duration=5),
        Dependency(id="ps", predecessorId="P", successorId="S", type="FS", lagDays=0),
    ])
    for event_id, act_id, start, days in (("p-hold", "P", jan(5), 2), ("s-hold", "S", jan(12), 3)):
        session.add(DelayEvent(
            id=event_id, projectId="project", name=event_id, delayType="SUSPENSION",
            startDate=start, durationDays=days,
        ))
        session.add(DelayEventActivity(
            id=f"{event_id}-{act_id}", delayEventId=event_id, activityId=act_id,
        ))
    session.commit()
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    monkeypatch.setattr(
        "app.services.postgres_tia_service.TIA_DB_FLOAT_ANCHOR", False
    )

    result = run_tia_postgres(RunTiaRequest(project_id="project"))

    assert result.status == "completed"
    assert (result.baseline_finish, result.impacted_finish) == ("2026-01-13", "2026-01-20")
    dates = {d.id: (d.early_start, d.early_finish) for d in result.impacted_activity_dates}
    assert dates["S"] == ("2026-01-09", "2026-01-20")
    assert {s.id: s.shift_days for s in result.activity_shifts} == {"P": 2, "S": 5}
    assert [row.moved_days for d in result.delay_impacts for row in d.activity_impacts] == [2, 3]
