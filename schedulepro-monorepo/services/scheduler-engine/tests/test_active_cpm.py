from datetime import date

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session

from app.adapters.postgres_models import Activity, Base, Calendar, CalendarException, Dependency, Project
from app.services.inmemory_cpm import run_inmemory_cpm
from app.services.postgres_cpm_service import _run_cpm
from app.services.project_loader import load_project_data, start_not_before_for_constraint

WEEKDAYS = [{"id": "wk", "isDefault": True, "workDays": 31}]


def jan(day):
    return date(2026, 1, day)


def task(key, duration=1, **fields):
    return {"id": key, "duration": duration, **fields}


def link(pred, succ, kind, lag=0):
    return {"predecessorId": pred, "successorId": succ, "type": kind, "lagDays": lag}


@pytest.fixture(params=["memory", "postgres"])
def schedule(request):
    if request.param == "memory":
        def compute(activities, dependencies=(), calendars=(), data_date=None):
            activities = [{
                **row,
                "startNotBefore": start_not_before_for_constraint(
                    row.get("constraintType"), row.get("constraintDate"), row.get("actualStart")
                ),
            } for row in activities]
            return run_inmemory_cpm(
                activities, dependencies, calendars or WEEKDAYS, jan(5), data_date=data_date
            )

        yield compute
        return

    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        def compute(activities, dependencies=(), calendars=(), data_date=None):
            session.add_all([
                Project(id="P", organizationId="O", name="Project", startDate=jan(5)),
                Project(id="foreign", organizationId="O", name="Foreign project", startDate=jan(5)),
                Calendar(id="foreign", projectId="foreign", name="Foreign", isDefault=True, workDays=0),
                Activity(id="foreign", projectId="foreign", code="X", name="Foreign", duration=100),
            ])
            for row in activities:
                fields = dict(row)
                if fields.get("percentComplete") is not None:
                    fields["percentComplete"] = fields["percentComplete"] * 100
                session.add(Activity(projectId="P", code=row["id"], name=row["id"], **fields))
            for idx, row in enumerate(dependencies):
                session.add(Dependency(id=str(idx), **row))
            for row in calendars or WEEKDAYS:
                fields = {key: value for key, value in row.items() if key != "exceptions"}
                session.add(Calendar(projectId="P", name=row["id"], **fields))
                for idx, exception in enumerate(row.get("exceptions", [])):
                    session.add(CalendarException(
                        id=f"{row['id']}-{idx}", calendarId=row["id"], **exception
                    ))
            session.commit()
            if data_date is not None:
                assert load_project_data(session, "P")["cpm_data_date"] == data_date
            commits = []

            def record_commit(_):
                commits.append(True)

            event.listen(session, "after_commit", record_commit)
            result = _run_cpm(session, "P")
            event.remove(session, "after_commit", record_commit)
            assert commits == ([] if result.errors else [True])
            for row in activities:
                activity = session.get(Activity, row["id"])
                if result.errors:
                    assert activity.earlyStart is None
                else:
                    assert activity.earlyStart == result.early_start[row["id"]]
                    assert activity.earlyFinish == result.early_finish[row["id"]]
                    assert activity.lateStart == result.late_start[row["id"]]
                    assert activity.lateFinish == result.late_finish[row["id"]]
                    assert activity.totalFloat == result.total_float[row["id"]]
                    assert activity.freeFloat == result.free_float[row["id"]]
                    assert activity.isCritical == result.is_critical[row["id"]]
            assert session.get(Activity, "foreign").earlyStart is None
            return result

        yield compute
    engine.dispose()


@pytest.mark.parametrize("kinds", [("SS", "FS"), ("FS", "SS")])
def test_parallel_dependencies(schedule, kinds):
    result = schedule([task("A", 5), task("B")], [link("A", "B", kind) for kind in kinds])
    assert not result.errors
    assert result.early_start["B"] == jan(12)
    assert result.late_finish["A"] == jan(9)
    assert result.total_float["A"] == 0


def test_backward_pass_keeps_start_and_finish_consistent(schedule):
    result = schedule(
        [task("P", 2), task("A", 2), task("B", 5)],
        [link("P", "A", "FF"), link("A", "B", "SS")],
    )
    assert not result.errors
    assert set(result.early_start.values()) == {jan(5)}
    assert result.late_finish["A"] == result.late_finish["P"] == jan(6)
    assert result.total_float == {"P": 0, "A": 0, "B": 0}


@pytest.mark.parametrize("lag, floor, expected_start, total, free", [
    (1, 8, 12, 0, 0),
    (0, 9, 12, 2, 2),
    (-1, 10, 9, 2, 1),
])
def test_inverse_lag_respects_nonworking_plateaus(schedule, lag, floor, expected_start, total, free):
    result = schedule(
        [task("A", calendarId="everyday", constraintType="SNET", constraintDate=jan(floor)),
         task("B"), task("C", constraintType="SNET", constraintDate=jan(12))],
        [link("A", "B", "FS", lag)],
        [{"id": "everyday", "workDays": 127}, {"id": "default", "isDefault": True, "workDays": 31}],
    )
    assert not result.errors
    assert result.early_start["B"] == jan(expected_start)
    assert result.total_float["A"] == total
    assert result.free_float["A"] == free


def test_default_calendar_holiday_and_successor_lag(schedule):
    result = schedule(
        [task("A", constraintType="SNET", constraintDate=jan(9), calendarId="everyday"), task("B")],
        [link("A", "B", "FS", 1)],
        [
            {"id": "everyday", "workDays": 127},
            {"id": "default", "isDefault": True, "workDays": 31,
             "exceptions": [{"date": jan(12), "isWorking": False}]},
        ],
    )
    assert not result.errors
    assert result.early_start["B"] == jan(14)
    assert result.late_finish["A"] == jan(12)
    assert result.total_float["A"] == result.free_float["A"] == 3


@pytest.mark.parametrize("kind", ["FS", "SS", "FF", "SF"])
def test_free_float_uses_relationship_endpoints_and_lag(schedule, kind):
    result = schedule(
        [task("A", 2), task("B", 2, constraintType="SNET", constraintDate=jan(12)), task("C", 10)],
        [link("A", "B", kind, 1)],
    )
    assert not result.errors
    assert result.free_float["A"] == {"FS": 2, "SS": 4, "FF": 4, "SF": 5}[kind]
    assert result.total_float["A"] > result.free_float["A"]


@pytest.mark.parametrize("kind, constraint_day, early, late", [
    ("ASAP", None, 5, 15),
    ("ALAP", None, 5, 15),
    ("SNET", 12, 12, 15),
    ("SNLT", 10, 5, 15),
    ("FNET", 11, 5, 15),
    ("FNLT", 11, 5, 15),
    ("MSO", 12, 12, 15),
    ("MFO", 12, 5, 15),
])
def test_explicit_constraints(schedule, kind, constraint_day, early, late):
    result = schedule([
        task("A", 2, constraintType=kind, constraintDate=jan(constraint_day) if constraint_day else None),
        task("B", 10),
    ])
    assert not result.errors
    assert result.early_start["A"] == jan(early)
    assert result.late_start["A"] == jan(late)


def test_planned_start_floor_for_linked_activities(schedule):
    result = schedule(
        [task("A", plannedStart=jan(1)), task("B", plannedStart=jan(12))],
        [link("A", "B", "FS")],
    )
    assert not result.errors
    assert result.early_start == {"A": jan(5), "B": jan(6)}


def test_mso_floor_yields_to_logic(schedule):
    result = schedule(
        [task("A", 3), task("B", constraintType="MSO", constraintDate=jan(7))],
        [link("A", "B", "FS")],
    )
    assert not result.errors
    assert result.early_start["B"] == jan(8)


def test_failed_run_writes_nothing(schedule):
    result = schedule(
        [task("A", 3), task("B")],
        [link("A", "B", "FS"), link("B", "A", "FS")],
    )
    assert result.errors


def test_retains_actual_dates(schedule):
    result = schedule(
        [task("A", 10, actualStart=jan(2), actualFinish=jan(6)), task("B")],
        [link("A", "B", "FS")],
        data_date=jan(7),
    )
    assert not result.errors
    assert result.early_start["A"] == jan(2)
    assert result.early_finish["A"] == jan(6)
    assert result.early_start["B"] == jan(7)


def test_cycle_and_invalid_calendar_are_reported():
    activities = [task("A"), task("B")]
    cycle = run_inmemory_cpm(activities, [link("A", "B", "FS"), link("B", "A", "FS")], [], jan(5))
    invalid = run_inmemory_cpm(activities, [], [{"id": "empty", "workDays": 0}], jan(5))
    assert cycle.errors[0].startswith("Circular dependencies detected")
    assert "invalid workDays" in invalid.errors[0]


@pytest.mark.xfail(strict=True, reason="C3: per-activity suspension windows not ported from main")
def test_suspensions_pause_duration_without_changing_relationship_lag():
    result = run_inmemory_cpm(
        [
            task("A"),
            task("B", 4, actualStart=jan(5), suspensions=[(jan(6), jan(8))]),
            task("C", 2, suspensions=[(jan(6), jan(8))]),
            task("D", 4, actualStart=jan(5), suspensions=[(jan(5), jan(7))]),
        ],
        [link("A", "C", "FF", 1)],
        [],
        jan(5),
    )
    assert not result.errors
    assert result.early_start["B"] == result.early_start["C"] == result.early_start["D"] == jan(5)
    assert result.early_finish["B"] == result.early_finish["D"] == jan(13)
    assert result.early_finish["C"] == jan(9)


def test_in_progress_preserves_start_and_reschedules_remaining_work(schedule):
    result = schedule(
        [
            task("P", 3, constraintType="SNET", constraintDate=jan(12)),
            task("A", 10, actualStart=jan(5), percentComplete=0.5),
            task("S"),
            task("F"),
            task("Q", 1, actualStart=jan(12)),
        ],
        [link("P", "A", "FS"), link("A", "S", "SS"), link("A", "F", "FS")],
        data_date=jan(12),
    )
    assert not result.errors
    assert result.early_remaining_start == {"A": jan(15), "Q": jan(12)}
    assert result.early_start["A"] == result.late_start["A"] == jan(5)
    assert result.early_finish["A"] == result.late_finish["A"] == jan(21)
    assert result.early_start["S"] == jan(12)
    assert result.early_start["F"] == jan(22)
    assert result.total_float["P"] == result.total_float["A"] == 0


@pytest.mark.xfail(strict=True, reason="C3: per-activity suspension windows not ported from main")
def test_in_progress_suspension_pauses_remaining_work():
    result = run_inmemory_cpm(
        [task("A", 10, actualStart=jan(5), percentComplete=0.5, suspensions=[(jan(13), jan(14))])],
        [],
        [],
        jan(5),
        data_date=jan(12),
    )
    assert not result.errors
    assert result.early_remaining_start == {"A": jan(12)}
    assert result.early_finish["A"] == jan(20)


def test_fulfilled_mso_does_not_pin_remaining_work(schedule):
    result = schedule(
        [task("A", 10, actualStart=jan(5), percentComplete=0.5,
              constraintType="MSO", constraintDate=jan(5)),
         task("Q", 1, actualStart=jan(12))],
        data_date=jan(12),
    )
    assert not result.errors
    assert result.early_start["A"] == jan(5)
    assert result.early_remaining_start["A"] == jan(12)
    assert result.early_finish["A"] == jan(16)


def test_first_configured_calendar_is_used_without_explicit_default(schedule):
    result = schedule(
        [task("A", 6)],
        calendars=[{"id": "all", "workDays": 127}, {"id": "weekdays", "workDays": 31}],
    )
    assert not result.errors
    assert result.early_finish["A"] == jan(10)


def test_anonymous_explicit_default_can_coexist_with_named_default():
    result = run_inmemory_cpm(
        [task("A", 6)],
        [],
        [
            {"id": "weekdays", "workDays": 31, "isDefault": True},
            {"id": None, "workDays": 127, "isDefault": True},
        ],
        jan(5),
    )
    assert not result.errors
    assert result.early_finish["A"] == jan(10)


def test_missing_calendars_fall_back_to_monday_to_saturday():
    result = run_inmemory_cpm([task("A", 6)], [], [], jan(5))
    assert not result.errors
    assert result.early_finish["A"] == jan(10)
