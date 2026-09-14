"""TIA engine parity tests against the golden fixture.

Runs the production ``run_tia_postgres`` path against an in-memory SQLite
database loaded from the fixture, with the Postgres session factory
monkeypatched to the test sessionmaker (the service calls ``factory()``
itself, so the fixture engine must be shared — see conftest's StaticPool).

No CPM pass is run first: the TIA derives its own dates from the baseline
snapshot, it does not read persisted early/late dates.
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
from tests.parity.conftest import load_fixture


_CAL7 = [{"id": "c", "workDays": 127, "isDefault": True, "exceptions": []}]


def _act(act_id: str, duration: int, **overrides) -> dict:
    act = {
        "id": act_id,
        "code": act_id,
        "calendarId": "c",
        "duration": duration,
        "actualStart": None,
        "actualFinish": None,
        "plannedStart": None,
        "status": "NOT_STARTED",
    }
    act.update(overrides)
    return act


def _late_start(event_id: str, duration: int) -> dict:
    return {
        "id": event_id,
        "name": f"Late {event_id}",
        "affectedActivityIds": ["A"],
        "delayType": "LATE_START",
        "durationDays": duration,
        "startDate": date(2026, 2, 1),
    }


@pytest.fixture(params=[True, False], ids=["anchor_on", "anchor_off"])
def tia_result(request, monkeypatch, session_factory, tia_session):
    """Run the TIA once against the fixture-loaded in-memory database.

    Run twice, once with the DB-float anchoring heuristics on (the
    production default) and once with them off. This scenario's stored
    floats agree with the in-memory CPM, so the two modes must produce
    identical numbers — if they ever diverge here, the heuristics are
    changing results they have no business changing.
    """
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    monkeypatch.setattr(
        "app.services.postgres_tia_service.TIA_DB_FLOAT_ANCHOR", request.param
    )
    return run_tia_postgres(RunTiaRequest(project_id="4"))


class TestTiaBasicScenario:
    """Simple chain A->B->C with one employer delay on B."""

    def test_tia_completes(self, tia_result):
        assert tia_result.status == "completed"
        assert tia_result.errors == []

    def test_baseline_finish(self, tia_result):
        expected = load_fixture("tia_scenario")["expected"]
        assert tia_result.baseline_finish == expected["baseline_finish"]

    def test_tia_net_eot(self, tia_result):
        """Employer delay of 10d on critical B should give 10d EOT."""
        expected = load_fixture("tia_scenario")["expected"]["tia"]
        assert tia_result.net_eot == expected["net_eot"]
        assert tia_result.total_employer_delay == expected["total_employer_delay"]
        assert tia_result.total_contractor_delay == expected["total_contractor_delay"]
        assert tia_result.total_neutral_delay == expected["total_neutral_delay"]

    def test_tia_delay_impact(self, tia_result):
        """Verify per-delay impact details."""
        assert len(tia_result.delay_impacts) == 1

        expected_impact = load_fixture("tia_scenario")["expected"]["tia"]["delay_impacts"][0]
        impact = tia_result.delay_impacts[0]

        assert impact.delay_event_id == "1"  # the fixture event's own id
        assert impact.delay_event_name == expected_impact["delay_event_name"]
        assert impact.impact_days == expected_impact["impact_days"]
        assert impact.was_critical is True
        assert impact.eot_entitled == expected_impact["eot_entitled"]
        assert impact.responsibility == expected_impact["responsibility"]

    def test_tia_impacted_finish(self, tia_result):
        """Project finish should move forward by the delay amount."""
        baseline_finish = date.fromisoformat(tia_result.baseline_finish)

        assert tia_result.impacted_finish is not None
        assert date.fromisoformat(tia_result.impacted_finish) > baseline_finish

    def test_tia_waterfall_steps(self, tia_result):
        """Waterfall should have one step for the delay."""
        assert len(tia_result.waterfall_steps) >= 1

        step = tia_result.waterfall_steps[0]
        assert step.delta_days > 0
        assert step.responsibility == "employer"

    def test_data_date_source(self, tia_result):
        """No actuals and no Project.dataDate — the TIA falls back to today."""
        assert tia_result.data_date_source == "today"

    def test_no_db_anchor_override_warning(self, tia_result):
        """The DB-anchored residual must not override the CPM here.

        A single duration extension on a critical activity gives a
        residual of 0 against a CPM finish delta of 10 — the anchor has
        nothing to add, so it must stay silent.
        """
        assert [w for w in tia_result.warnings if "overrode" in w] == []


def test_late_start_delays_critical_chain_without_rewriting_planned_start():
    activities = [_act("A", 5, plannedStart=date(2025, 1, 1)), _act("B", 5)]
    dependencies = [
        {"predecessorId": "A", "successorId": "B", "type": "FS", "lagDays": 0}
    ]
    cal_cache = InMemoryCalCache(_CAL7)
    baseline = run_inmemory_cpm(activities, dependencies, _CAL7, date(2026, 1, 5))

    _apply_delay_to_activities(
        activities, dependencies, _late_start("one", 3), cal_cache, baseline
    )
    delayed = run_inmemory_cpm(activities, dependencies, _CAL7, date(2026, 1, 5))

    assert activities[0]["plannedStart"] == date(2025, 1, 1)
    assert activities[0]["startNotBefore"] == date(2026, 1, 8)
    assert delayed.project_finish == date(2026, 1, 17)


def test_late_start_events_accumulate_from_refreshed_cpm():
    activities = [_act("A", 5, plannedStart=date(2025, 1, 1)), _act("B", 5)]
    dependencies = [
        {"predecessorId": "A", "successorId": "B", "type": "FS", "lagDays": 0}
    ]
    cal_cache = InMemoryCalCache(_CAL7)
    first_cpm = run_inmemory_cpm(activities, dependencies, _CAL7, date(2026, 1, 5))

    _apply_delay_to_activities(
        activities, dependencies, _late_start("one", 3), cal_cache, first_cpm
    )
    second_cpm = run_inmemory_cpm(activities, dependencies, _CAL7, date(2026, 1, 5))
    _apply_delay_to_activities(
        activities, dependencies, _late_start("two", 2), cal_cache, second_cpm
    )
    delayed = run_inmemory_cpm(activities, dependencies, _CAL7, date(2026, 1, 5))

    assert activities[0]["plannedStart"] == date(2025, 1, 1)
    assert activities[0]["startNotBefore"] == date(2026, 1, 10)
    assert delayed.project_finish == date(2026, 1, 19)


@pytest.mark.parametrize("delay_type", ["SUSPENSION", "ADDED_ACTIVITY"])
def test_future_blocker_honors_event_start_not_before(delay_type):
    activities = [_act("A", 3)]
    dependencies: list[dict] = []
    _apply_delay_to_activities(
        activities,
        dependencies,
        {
            "id": delay_type,
            "name": delay_type,
            "affectedActivityIds": ["A"],
            "delayType": delay_type,
            "durationDays": 4,
            "startDate": date(2026, 2, 1),
        },
        InMemoryCalCache(_CAL7),
    )
    delayed = run_inmemory_cpm(activities, dependencies, _CAL7, date(2026, 1, 5))

    blocker = next(a for a in activities if a["id"].startswith("__DELAY_"))
    assert blocker["plannedStart"] == blocker["startNotBefore"] == date(2026, 2, 1)
    assert delayed.early_start[blocker["id"]] == date(2026, 2, 1)
    assert delayed.early_start["A"] == date(2026, 2, 5)
