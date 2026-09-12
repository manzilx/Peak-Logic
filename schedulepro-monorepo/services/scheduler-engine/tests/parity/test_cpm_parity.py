"""CPM engine parity tests against hand-calculated golden fixtures.

These drive the pure in-memory engine (``run_inmemory_cpm``) directly from
the fixture JSON — no database — and compare every value the fixture's
``expected`` block pins down. Activities are matched by activity code via
``code_by_id`` so the goldens stay readable.

The ``_comment`` strings inside the fixtures are prose, not assertions;
some are stale (milestone_constraints). Only ``expected`` is authoritative.
"""

from __future__ import annotations

from datetime import date

from app.services.inmemory_cpm import run_inmemory_cpm
from tests.parity.conftest import fixture_as_dicts

_DATE_KEYS = ("early_start", "early_finish", "late_start", "late_finish")


def _run(name: str):
    """Load a fixture and run the engine over it."""
    d = fixture_as_dicts(name)
    result = run_inmemory_cpm(
        d["activities"],
        d["dependencies"],
        d["calendars"],
        d["project_start"],
    )
    assert not result.errors, f"CPM errors: {result.errors}"
    return d, result


def _assert_expected_activities(d: dict, result) -> None:
    """Assert every expectation present in the fixture's ``expected.activities``."""
    id_by_code = {code: aid for aid, code in d["code_by_id"].items()}

    for code, exp in d["expected"]["activities"].items():
        aid = id_by_code[code]

        for key in _DATE_KEYS:
            if key in exp:
                got = getattr(result, key)[aid]
                assert got == date.fromisoformat(exp[key]), \
                    f"{code} {key}: got {got}, expected {exp[key]}"

        if "total_float" in exp:
            assert result.total_float[aid] == exp["total_float"], \
                f"{code} TF: got {result.total_float[aid]}, expected {exp['total_float']}"

        if "is_critical" in exp:
            assert result.is_critical[aid] == exp["is_critical"], \
                f"{code} critical: got {result.is_critical[aid]}, expected {exp['is_critical']}"


def _assert_critical_path(d: dict, result) -> None:
    """Compare the critical activity codes in fixture (topological) order."""
    critical_codes = [
        a["code"] for a in d["activities"] if result.is_critical[a["id"]]
    ]
    assert critical_codes == d["expected"]["critical_path_codes"]


class TestDiamondNetwork:
    """Diamond: A -> B,C -> D. All FS, no lags."""

    def test_project_finish(self):
        d, result = _run("diamond_network")
        assert result.project_finish == date.fromisoformat(
            d["expected"]["project_finish"]
        )

    def test_activity_dates_and_float(self):
        d, result = _run("diamond_network")
        _assert_expected_activities(d, result)

    def test_critical_path(self):
        d, result = _run("diamond_network")
        _assert_critical_path(d, result)


class TestAllDependencyTypes:
    """SS, FF, FS dependencies with lags."""

    def test_project_finish(self):
        d, result = _run("all_dep_types")
        assert result.project_finish == date.fromisoformat(
            d["expected"]["project_finish"]
        )

    def test_activity_dates_and_float(self):
        d, result = _run("all_dep_types")
        _assert_expected_activities(d, result)


class TestMilestones:
    """Zero-duration milestones in a chain."""

    def test_project_finish(self):
        d, result = _run("milestone_constraints")
        assert result.project_finish == date.fromisoformat(
            d["expected"]["project_finish"]
        )

    def test_activity_dates_and_float(self):
        d, result = _run("milestone_constraints")
        _assert_expected_activities(d, result)

    def test_critical_path(self):
        d, result = _run("milestone_constraints")
        _assert_critical_path(d, result)
