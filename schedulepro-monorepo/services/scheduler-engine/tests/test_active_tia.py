from datetime import date

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.adapters.postgres_models import (
    Activity,
    Base,
    Baseline,
    Calendar,
    CalendarException,
    DelayEvent,
    DelayEventActivity,
    Dependency,
    Project,
)
from app.schemas.tia import RunTiaRequest
from app.services import postgres_tia_service

MONDAY = date(2026, 6, 1)
THURSDAY = date(2026, 6, 4)


@pytest.fixture
def db(monkeypatch):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    monkeypatch.setattr(postgres_tia_service, "postgres_session_factory", lambda: factory)
    with factory() as session:
        session.add(Project(id="project", organizationId="org", name="Project", startDate=MONDAY))
        session.add(Calendar(
            id="weekdays", projectId="project", name="Weekdays", workDays=31, isDefault=True,
        ))
        session.commit()
        yield session
    engine.dispose()


def analyze(baseline_id=None, **kwargs):
    return postgres_tia_service.run_tia_postgres(
        RunTiaRequest(project_id="project", baseline_id=baseline_id, **kwargs)
    )


def add_event(db, *activity_ids, kind="SUSPENSION", start=THURSDAY, days=1, event_id="event"):
    db.add(DelayEvent(
        id=event_id, projectId="project", name=event_id, delayType=kind,
        startDate=start, durationDays=days,
    ))
    db.add_all([
        DelayEventActivity(id=f"{event_id}-{act}", delayEventId=event_id, activityId=act)
        for act in activity_ids
    ])


@pytest.mark.xfail(strict=True, reason="C2: frozen-snapshot baselines not adopted; branch overlays baseline durations")
def test_baseline_snapshot_is_independent_of_the_live_schedule(db):
    db.add_all([
        Activity(id="a", projectId="project", name="Changed", code="new", duration=30),
        Activity(id="c", projectId="project", name="Added", code="C", duration=40),
        Dependency(id="live-link", predecessorId="c", successorId="a", type="SS", lagDays=10),
        Calendar(id="calendar", projectId="project", name="Changed", workDays=127, isDefault=True),
        CalendarException(id="live-exception", calendarId="calendar", date=THURSDAY, isWorking=False),
    ])
    db.get(Project, "project").startDate = date(2026, 7, 1)
    db.add(Baseline(
        id="baseline", projectId="project", name="Original", baselineType="ORIGINAL",
        scheduleSnapshot={
            "version": 1,
            "project_start": MONDAY.isoformat(),
            "activities": [
                {"id": "a", "code": "A", "duration": 3, "calendarId": None},
                {"id": "b", "code": "B", "duration": 1, "calendarId": None},
            ],
            "dependencies": [
                {"id": "link", "predecessorId": "a", "successorId": "b", "type": "FS", "lagDays": 0},
            ],
            "calendars": [{
                "id": "calendar", "workDays": 31, "isDefault": True,
                "exceptions": [{"date": "2026-06-02", "isWorking": False}],
            }],
        },
    ))
    add_event(db, "a", kind="DURATION_EXTENSION")
    add_event(db, "c", kind="ADDED_ACTIVITY", event_id="new only")
    db.commit()

    result = analyze()
    assert result.status == "completed"
    assert result.baseline_finish == "2026-06-05"
    assert result.impacted_finish == "2026-06-08"
    assert result.net_eot == 1
    assert result.delay_impacts[0].affected_activity_codes == ["A"]
    assert len(result.delay_impacts) == 1
    assert result.schedule_source == "baseline"
    assert "missing from the selected schedule" in result.warnings[0]


@pytest.mark.parametrize("baseline_id", [None, "old", "foreign", "missing"])
def test_baseline_rejects_legacy_or_out_of_scope_selection(db, baseline_id):
    db.add_all([
        Project(id="other", organizationId="org", name="Other"),
        Baseline(id="foreign", projectId="other", name="Foreign"),
        Baseline(id="old", projectId="project", name="Old", baselineType="ORIGINAL"),
    ])
    db.commit()

    result = analyze(baseline_id)
    if baseline_id is None:
        assert result.status == "completed"
        assert result.schedule_source == "current"
        return
    assert result.status == "failed"
    expected = "has no baseline activities" if baseline_id == "old" else "not found for project"
    assert expected in result.errors[0]


@pytest.mark.parametrize("source", [{"use_current_schedule": True}, {"baseline_id": "__CURRENT__"}])
def test_explicit_current_schedule_works_with_an_old_baseline(db, source):
    db.add_all([
        Baseline(id="old", projectId="project", name="Old", baselineType="ORIGINAL"),
        Activity(id="a", projectId="project", code="A", name="Activity", duration=5),
    ])
    add_event(db, "a", kind="DURATION_EXTENSION")
    db.commit()

    result = analyze(**source)
    assert result.status == "completed"
    assert result.schedule_source == "current"
    assert result.net_eot == 1


def test_explicit_unknown_event_rejects_the_entire_selection(db):
    db.add(Activity(id="a", projectId="project", code="A", name="Activity", duration=5))
    add_event(db, "a")
    db.commit()
    result = analyze(delay_event_ids=["event", "foreign"])
    assert result.status == "failed"
    assert result.delay_impacts == []
    assert "do not belong" in result.errors[0]


@pytest.mark.xfail(strict=True, reason="C2: frozen-snapshot baselines not adopted; branch overlays baseline durations")
def test_incomplete_snapshot_cannot_silently_use_the_default_calendar(db):
    db.add(Baseline(
        id="incomplete", projectId="project", name="Incomplete", baselineType="ORIGINAL",
        scheduleSnapshot={
            "version": 1,
            "project_start": MONDAY.isoformat(),
            "activities": [{"id": "a", "calendarId": "missing", "duration": 5}],
            "dependencies": [],
            "calendars": [],
        },
    ))
    db.commit()

    result = analyze()
    assert result.status == "failed"
    assert "unknown calendar missing" in result.errors[0]


def test_shared_extension_keeps_its_window_when_one_target_is_completed(db):
    db.add_all([
        Activity(id="a", projectId="project", code="A", name="Completed", duration=1,
                 actualStart=MONDAY, actualFinish=MONDAY),
        Activity(id="b", projectId="project", code="B", name="Future", duration=2,
                 constraintType="SNET", constraintDate=date(2026, 6, 8)),
    ])
    add_event(db, "a", "b", kind="DURATION_EXTENSION")
    db.commit()

    result = analyze()
    assert result.status == "completed"
    assert result.net_eot == 0


@pytest.mark.xfail(strict=True, reason="C3: suspension modelled as a start-blocker, not main's non-working window")
@pytest.mark.parametrize("actual_start", [None, MONDAY])
def test_one_day_suspension_stops_unfinished_work(db, actual_start):
    db.add(Activity(
        id="a", projectId="project", code="A", name="Activity", duration=5, actualStart=actual_start,
    ))
    add_event(db, "a")
    db.commit()

    result = analyze()
    assert result.status == "completed"
    assert result.baseline_finish == "2026-06-05"
    assert result.impacted_finish == "2026-06-08"
    assert result.net_eot == 1
    impact = result.delay_impacts[0].activity_impacts[0]
    assert impact.pre_early_start == impact.post_early_start == MONDAY.isoformat()
    assert impact.moved_days == 1
    assert impact.no_impact_reason == "impacted_finish"


def test_added_activity_blocks_its_successor_until_the_added_work_finishes(db):
    db.add(Activity(id="a", projectId="project", code="A", name="Activity", duration=5))
    add_event(db, "a", kind="ADDED_ACTIVITY")
    db.commit()

    result = analyze()
    assert result.status == "completed"
    assert result.baseline_finish == "2026-06-05"
    assert result.impacted_finish == "2026-06-11"
    assert result.net_eot == 4


@pytest.mark.xfail(strict=True, reason="C3: suspension modelled as a start-blocker, not main's non-working window")
def test_saturday_impact_counts_with_seven_day_project_default(db):
    db.get(Calendar, "weekdays").isDefault = False
    db.add_all([
        Calendar(id="seven", projectId="project", name="All week", workDays=127, isDefault=True),
        Activity(id="a", projectId="project", code="A", name="Activity", duration=5),
    ])
    add_event(db, "a")
    db.commit()

    result = analyze()
    assert result.status == "completed"
    assert result.baseline_finish == "2026-06-05"
    assert result.impacted_finish == "2026-06-06"
    assert result.net_eot == 1


def test_concurrency_window_uses_project_working_days(db):
    db.add(Activity(id="a", projectId="project", code="A", name="Activity", duration=10))
    add_event(db, "a", start=date(2026, 6, 5), days=2)
    add_event(db, "a", start=date(2026, 6, 8), event_id="monday")
    db.commit()

    result = analyze()
    assert result.status == "completed"
    assert result.delay_impacts[0].concurrent_with == ["monday"]
    assert result.delay_impacts[1].concurrent_with == ["event"]


def test_failed_event_fails_the_analysis(db, monkeypatch):
    db.add(Activity(id="a", projectId="project", code="A", name="Activity", duration=5))
    add_event(db, "a")
    db.commit()

    run_cpm = postgres_tia_service.run_inmemory_cpm

    def fail_after_delay(activities, *args, **kwargs):
        result = run_cpm(activities, *args, **kwargs)
        if any(str(activity["id"]).startswith("__DELAY_") for activity in activities):
            result.errors.append("test CPM failure")
        return result

    monkeypatch.setattr(postgres_tia_service, "run_inmemory_cpm", fail_after_delay)
    result = analyze()
    assert result.status == "completed"
    assert result.delay_impacts == []
    assert any(
        "was skipped: CPM failed after applying it (test CPM failure)" in warning
        for warning in result.warnings
    )
    assert result.impacted_finish == result.baseline_finish


@pytest.mark.xfail(strict=True, reason="C2: frozen-snapshot baselines not adopted; branch overlays baseline durations")
def test_snapshot_progress_uses_captured_data_date(db):
    db.get(Project, "project").dataDate = date(2026, 7, 1)
    db.add(Activity(id="a", projectId="project", code="A", name="Activity", duration=20))
    db.add(Baseline(
        id="progress", projectId="project", name="Progress", baselineType="FORECAST",
        scheduleSnapshot={
            "version": 1,
            "project_start": MONDAY.isoformat(),
            "data_date": "2026-06-03",
            "captured_date": "2026-06-03",
            "activities": [{
                "id": "a", "code": "A", "calendarId": None, "duration": 6,
                "actualStart": MONDAY.isoformat(), "percentComplete": 0.5,
            }],
            "dependencies": [],
            "calendars": [],
        },
    ))
    add_event(db, "a")
    db.commit()

    result = analyze("progress")
    assert result.status == "completed"
    assert result.schedule_source == "baseline"
    assert result.data_date == "2026-06-03"
    assert result.data_date_source == "project"
    assert result.baseline_finish == "2026-06-05"
    assert result.impacted_finish == "2026-06-08"
    assert result.net_eot == 1


def test_late_start_moves_remaining_work_without_rewriting_actual_start(db):
    # The completed activity derives the data date (day after its actual
    # finish): 2026-06-03.
    db.add_all([
        Activity(
            id="a", projectId="project", code="A", name="Activity", duration=6,
            actualStart=MONDAY, percentComplete=50, totalFloat=0, isCritical=True,
        ),
        Activity(
            id="done", projectId="project", code="D", name="Done", duration=1,
            actualStart=date(2026, 6, 2), actualFinish=date(2026, 6, 2),
        ),
    ])
    add_event(db, "a", kind="LATE_START")
    db.commit()

    result = analyze()
    assert result.status == "completed"
    assert result.baseline_finish == "2026-06-05"
    assert result.impacted_finish == "2026-06-08"
    dates = {row.id: row for row in result.impacted_activity_dates}
    assert dates["a"].early_start == MONDAY.isoformat()
    impact = next(row for row in result.delay_impacts[0].activity_impacts if row.id == "a")
    assert impact.pre_early_start == "2026-06-03"
    assert impact.post_early_start == "2026-06-04"
    assert impact.moved_days == 1
    assert impact.no_impact_reason == "impacted_finish"
