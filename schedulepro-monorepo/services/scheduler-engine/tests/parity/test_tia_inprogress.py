"""TIA against recorded progress: the delay must move the REMAINING work.

An in-progress activity scheduled under a data date keeps its historic
``actualStart`` as its early start forever — that date happened, no delay
can move it. What a delay moves is the remaining work, which the CPM
exposes as ``early_remaining_start``. The TIA used to compare pre/post
EARLY STARTS, so on a half-finished activity it compared one unchanged
historic date with itself and reported a 10-day access restriction as
zero impact, zero movement, on a schedule it demonstrably pushed by 10
days. ``tia_inprogress`` pins the fixed numbers end to end.

The fixture deliberately carries no baseline: a BL-0 overlay wipes every
actual, which is exactly the state this scenario must not be in.

The pure tests below take the same chain apart delay type by delay type
with no database at all, the way
``test_late_start_delays_critical_chain_without_rewriting_planned_start``
does in ``test_tia_parity``. A 7-day calendar makes working-day
arithmetic equal calendar-day arithmetic, so the dates are exact.
"""

from __future__ import annotations

from datetime import date

import pytest

from app.schemas.tia import RunTiaRequest
from app.services.inmemory_cpm import InMemoryCalCache, run_inmemory_cpm
from app.services.postgres_tia_service import (
    _apply_delay_to_activities,
    run_tia_postgres,
)
from tests.parity.conftest import load_fixture, populate_session


_CAL7 = [{"id": "c", "workDays": 127, "isDefault": True, "exceptions": []}]
_START = date(2026, 2, 10)
_DATA_DATE = date(2026, 3, 2)


def _act(act_id: str, duration: int, **overrides) -> dict:
    act = {
        "id": act_id,
        "code": act_id,
        "calendarId": "c",
        "duration": duration,
        "actualStart": None,
        "actualFinish": None,
        "plannedStart": None,
        "percentComplete": None,
        "status": "NOT_STARTED",
    }
    act.update(overrides)
    return act


def _inprogress_activities(
    activity_duration: int = 20, percent_complete: float = 50
) -> list[dict]:
    """One in-progress activity started 2026-02-10 — by default 20d, half done."""
    return [
        _act(
            "A",
            activity_duration,
            actualStart=date(2026, 2, 10),
            status="IN_PROGRESS",
            percentComplete=percent_complete,
        )
    ]


def _event(delay_type: str, duration: int) -> dict:
    return {
        "id": delay_type,
        "name": f"{delay_type} on A",
        "affectedActivityIds": ["A"],
        "delayType": delay_type,
        "durationDays": duration,
        "startDate": _DATA_DATE,
    }


def _run(activities: list[dict], dependencies: list[dict]):
    return run_inmemory_cpm(
        activities, dependencies, _CAL7, _START, data_date=_DATA_DATE
    )


def _apply(delay_type: str, duration: int, **activity_kw):
    """Baseline the in-progress chain, apply one delay, re-run the CPM."""
    activities = _inprogress_activities(**activity_kw)
    dependencies: list[dict] = []
    baseline = _run(activities, dependencies)
    _apply_delay_to_activities(
        activities,
        dependencies,
        _event(delay_type, duration),
        InMemoryCalCache(_CAL7),
        baseline,
    )
    return activities, dependencies, _run(activities, dependencies)


def _dates(rows) -> dict[str, tuple[str | None, str | None]]:
    """ActivityDates list → {id: (early_start, early_finish)} of ISO strings."""
    return {d.id: (d.early_start, d.early_finish) for d in rows}


def _shifts(result) -> dict[str, int]:
    """ActivityShift list → {id: shift_days}. Zero shifts are never emitted."""
    return {s.id: s.shift_days for s in result.activity_shifts}


@pytest.fixture
def inprogress_result(monkeypatch, session_factory):
    """TIA on the progressed fixture, in the default (anchor-off) mode."""
    populate_session(session_factory(), load_fixture("tia_inprogress"))
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    monkeypatch.setattr(
        "app.services.postgres_tia_service.TIA_DB_FLOAT_ANCHOR", False
    )
    return run_tia_postgres(RunTiaRequest(project_id="5"))


class TestInProgressDelayMovesRemainingWork:
    """P100 complete, P200 half done, P300 waiting; 10d employer late start.

    Pre-fix this whole class read impact 0 / moved_days 0, because the
    only date it compared was P200's immovable actual start.
    """

    def test_tia_completes(self, inprogress_result):
        assert inprogress_result.status == "completed"
        assert inprogress_result.errors == []

    def test_headline_numbers(self, inprogress_result):
        """10d remain on P200 from the data date; the delay pushes all 10."""
        expected = load_fixture("tia_inprogress")["expected"]
        assert inprogress_result.baseline_finish == expected["baseline_finish"]
        assert inprogress_result.impacted_finish == expected["tia"]["impacted_finish"]
        assert inprogress_result.net_eot == expected["tia"]["net_eot"]
        assert (
            inprogress_result.total_employer_delay
            == expected["tia"]["total_employer_delay"]
        )

    def test_delay_impact(self, inprogress_result):
        expected = load_fixture("tia_inprogress")["expected"]["tia"]["delay_impacts"][0]
        impact = inprogress_result.delay_impacts[0]
        assert impact.delay_event_id == "2"
        assert impact.impact_days == expected["impact_days"]
        assert impact.was_critical is True
        assert impact.eot_entitled == expected["eot_entitled"]

    def test_activity_impact_reports_the_remaining_work_start(
        self, inprogress_result
    ):
        """pre/post early start are the remaining-work start, not 2026-02-10."""
        act = inprogress_result.delay_impacts[0].activity_impacts[0]
        assert act.id == "51"
        assert act.pre_early_start == "2026-03-02"
        assert act.post_early_start == "2026-03-12"
        assert act.moved_days == 10
        assert act.pinned is False
        assert act.no_impact_reason == "impacted_finish"

    def test_narrative_reports_the_push(self, inprogress_result):
        assert "+10 working days" in inprogress_result.delay_impacts[0].narrative

    def test_activity_shifts(self, inprogress_result):
        """P200's remaining work and P300 both slip 10d; complete P100 doesn't."""
        assert _shifts(inprogress_result) == {"51": 10, "52": 10}

    def test_impacted_critical_ids(self, inprogress_result):
        """Completed work is never critical, so P100 is absent."""
        assert set(inprogress_result.impacted_critical_ids) == {"51", "52"}

    def test_baseline_activity_dates(self, inprogress_result):
        """The Gantt bars keep the HISTORIC start — that is the bar's start."""
        assert _dates(inprogress_result.baseline_activity_dates) == {
            "50": ("2026-02-23", "2026-03-01"),
            "51": ("2026-02-10", "2026-03-11"),
            "52": ("2026-03-12", "2026-03-16"),
        }

    def test_impacted_activity_dates(self, inprogress_result):
        assert _dates(inprogress_result.impacted_activity_dates) == {
            "50": ("2026-02-23", "2026-03-01"),
            "51": ("2026-02-10", "2026-03-21"),
            "52": ("2026-03-22", "2026-03-26"),
        }

    def test_data_date(self, inprogress_result):
        """max(latest actual finish + 1, latest actual start) = 2026-03-02."""
        expected = load_fixture("tia_inprogress")["expected"]
        assert inprogress_result.data_date == expected["data_date"]
        assert inprogress_result.data_date_source == expected["data_date_source"]

    def test_no_spurious_warnings(self, inprogress_result):
        warnings = inprogress_result.warnings
        assert [w for w in warnings if "projected" in w] == []
        assert [w for w in warnings if "DB-anchored" in w] == []
        assert [w for w in warnings if "stray actual" in w] == []


# ── Pure engine: what each delay type does to half-finished work ─────


def test_remaining_work_starts_at_the_data_date():
    """10 of 20 days remain and they run from the data date, not the start."""
    result = _run(_inprogress_activities(), [])

    assert result.early_start["A"] == date(2026, 2, 10)
    assert result.early_remaining_start["A"] == _DATA_DATE
    assert result.project_finish == date(2026, 3, 11)


def test_late_start_pushes_the_remaining_start_not_the_actual_start():
    activities, _, delayed = _apply("LATE_START", 10)

    assert activities[0]["startNotBefore"] == date(2026, 3, 12)
    assert delayed.early_start["A"] == date(2026, 2, 10)
    assert delayed.early_remaining_start["A"] == date(2026, 3, 12)
    assert delayed.project_finish == date(2026, 3, 21)


@pytest.mark.parametrize("delay_type", ["ADDED_ACTIVITY"])
def test_synthetic_blocker_holds_the_remaining_work(delay_type):
    """The blocker occupies 03-02..03-11, so the remainder restarts 03-12."""
    activities, _, delayed = _apply(delay_type, 10)

    blocker = next(a for a in activities if a["id"].startswith("__DELAY_"))
    assert delayed.early_start[blocker["id"]] == date(2026, 3, 2)
    assert delayed.early_finish[blocker["id"]] == date(2026, 3, 11)
    assert delayed.early_remaining_start["A"] == date(2026, 3, 12)
    assert delayed.project_finish == date(2026, 3, 21)


def _suspend(duration: int, start: date):
    """Baseline the in-progress chain, suspend A from ``start``, re-run."""
    activities = _inprogress_activities()
    dependencies: list[dict] = []
    baseline = _run(activities, dependencies)
    event = _event("SUSPENSION", duration)
    event["startDate"] = start
    _apply_delay_to_activities(
        activities, dependencies, event, InMemoryCalCache(_CAL7), baseline
    )
    return activities, dependencies, _run(activities, dependencies)


def test_suspension_pauses_the_remaining_work():
    """03-02..03-11 is suspended, so the remainder restarts 03-12."""
    activities, dependencies, delayed = _suspend(10, _DATA_DATE)

    assert [a["id"] for a in activities] == ["A"]
    assert dependencies == []
    assert activities[0]["suspensions"] == [(date(2026, 3, 2), date(2026, 3, 11))]
    assert delayed.early_start["A"] == date(2026, 2, 10)
    assert delayed.early_remaining_start["A"] == date(2026, 3, 12)
    assert delayed.project_finish == date(2026, 3, 21)


def test_suspension_inside_the_remaining_work_pauses_it_midway():
    """Work runs 03-02..03-04, stops 03-05..03-07, resumes to 03-14."""
    _, _, delayed = _suspend(3, date(2026, 3, 5))

    assert delayed.early_remaining_start["A"] == _DATA_DATE
    assert delayed.project_finish == date(2026, 3, 14)


def test_suspension_straddling_the_data_date_costs_only_later_days():
    """02-20..03-11: only 03-02..03-11 is lost, the rest is history."""
    activities, _, delayed = _suspend(20, date(2026, 2, 20))

    assert activities[0]["suspensions"] == [(date(2026, 2, 20), date(2026, 3, 11))]
    assert delayed.early_remaining_start["A"] == date(2026, 3, 12)
    assert delayed.project_finish == date(2026, 3, 21)


def test_suspension_wholly_before_the_data_date_costs_nothing():
    """02-16..02-20 is already reflected in the recorded progress."""
    _, _, delayed = _suspend(5, date(2026, 2, 16))

    assert delayed.early_remaining_start["A"] == _DATA_DATE
    assert delayed.project_finish == date(2026, 3, 11)


def test_duration_extension_on_inprogress_adds_the_full_extension():
    """A 10d extension on 50%-done work moves the finish by the full 10d.

    The extension is new work, so none of it can already be done. The
    delay keeps the 10 days completed so far and rescales percentComplete
    to 10/30, so the CPM derives 30 - 10 = 20 remaining days: the 10 that
    were left plus the 10 added. They run from the data date 2026-03-02 to
    2026-03-21, ten days past the undelayed 2026-03-11.

    Adding the days to the duration alone let the CPM re-apply 50% to all
    30 and bill 15 remaining — five of the ten new days counted as done,
    under-stating the EOT by (extension x percentComplete).
    """
    activities, _, delayed = _apply("DURATION_EXTENSION", 10)

    assert activities[0]["duration"] == 30
    assert delayed.early_start["A"] == date(2026, 2, 10)
    assert delayed.early_remaining_start["A"] == _DATA_DATE
    assert delayed.project_finish == date(2026, 3, 21)


def test_duration_extension_on_fully_progressed_work_adds_the_full_extension():
    """A 10d extension on 100%-done work moves the finish by exactly 10d.

    ``project_loader`` derives the data date as latest actualFinish + 1,
    i.e. the first day of remaining work, so fully progressed work
    finished by the working day before it: 2026-03-01 on this 7-day
    calendar, not the data date 2026-03-02. The extension is all new
    work — 10 remaining days running from the data date, 2026-03-02 to
    2026-03-11 — ten working days past the pre-delay finish.

    The engine used to put the pre-delay finish ON the data date, so the
    same extension moved the finish 9 days and under-stated the EOT by
    one working day.
    """
    baseline = _run(_inprogress_activities(percent_complete=100), [])
    assert baseline.project_finish == date(2026, 3, 1)

    _, _, delayed = _apply("DURATION_EXTENSION", 10, percent_complete=100)

    assert delayed.early_remaining_start["A"] == _DATA_DATE
    assert delayed.project_finish == date(2026, 3, 11)
    assert (delayed.project_finish - baseline.project_finish).days == 10


def test_duration_extension_keeps_completed_days_and_adds_the_rest():
    """10d at 70% plus a 3d extension leaves exactly 3 + 3 = 6 days to do."""
    _, _, delayed = _apply(
        "DURATION_EXTENSION", 3, activity_duration=10, percent_complete=70
    )

    remaining_start = delayed.early_remaining_start["A"]
    assert remaining_start == _DATA_DATE
    # 7-day calendar, inclusive finish: 6 working days end 5 days later.
    assert (delayed.early_finish["A"] - remaining_start).days + 1 == 6
    assert delayed.project_finish == date(2026, 3, 7)
