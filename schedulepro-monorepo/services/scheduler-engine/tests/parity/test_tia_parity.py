"""TIA engine parity tests against golden fixture."""

from __future__ import annotations

from datetime import date

import pytest

from engine.cpm import run_cpm
from engine.tia import run_tia
from tests.parity.conftest import load_fixture


class TestTiaBasicScenario:
    """Simple chain A->B->C with one employer delay on B."""

    def test_baseline_cpm_first(self, tia_session):
        """CPM must run before TIA to populate dates."""
        cpm_result = run_cpm(tia_session, project_id=4)
        assert not cpm_result.errors, f"CPM errors: {cpm_result.errors}"

        expected = load_fixture("tia_scenario")["expected"]
        assert cpm_result.project_finish == date.fromisoformat(expected["baseline_finish"])

    def test_tia_net_eot(self, tia_session):
        """Employer delay of 10d on critical B should give 10d EOT."""
        # Run CPM first
        run_cpm(tia_session, project_id=4)

        result = run_tia(tia_session, project_id=4, baseline_id=1)
        assert not result.errors, f"TIA errors: {result.errors}"

        expected = load_fixture("tia_scenario")["expected"]["tia"]
        assert result.net_eot == expected["net_eot"]
        assert result.total_employer_delay == expected["total_employer_delay"]
        assert result.total_contractor_delay == expected["total_contractor_delay"]
        assert result.total_neutral_delay == expected["total_neutral_delay"]

    def test_tia_delay_impact(self, tia_session):
        """Verify per-delay impact details."""
        run_cpm(tia_session, project_id=4)

        result = run_tia(tia_session, project_id=4, baseline_id=1)
        assert len(result.delay_impacts) == 1

        expected_impact = load_fixture("tia_scenario")["expected"]["tia"]["delay_impacts"][0]
        impact = result.delay_impacts[0]

        assert impact.delay_event_name == expected_impact["delay_event_name"]
        assert impact.impact_days == expected_impact["impact_days"]
        assert impact.was_critical == expected_impact["was_critical"]
        assert impact.eot_entitled == expected_impact["eot_entitled"]
        assert impact.responsibility == expected_impact["responsibility"]

    def test_tia_impacted_finish(self, tia_session):
        """Project finish should move forward by the delay amount."""
        run_cpm(tia_session, project_id=4)

        result = run_tia(tia_session, project_id=4, baseline_id=1)
        expected = load_fixture("tia_scenario")["expected"]

        baseline_finish = date.fromisoformat(expected["baseline_finish"])
        assert result.baseline_finish == baseline_finish

        # Impacted finish should be ~10 working days after baseline finish
        assert result.impacted_finish is not None
        assert result.impacted_finish > baseline_finish

    def test_tia_waterfall_steps(self, tia_session):
        """Waterfall should have one step for the delay."""
        run_cpm(tia_session, project_id=4)

        result = run_tia(tia_session, project_id=4, baseline_id=1)
        assert len(result.waterfall_steps) >= 1

        # First waterfall step should show the delay impact
        step_name, step_days, step_resp = result.waterfall_steps[0]
        assert step_days > 0
        assert step_resp == "employer"
