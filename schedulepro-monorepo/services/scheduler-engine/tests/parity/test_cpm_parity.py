"""CPM engine parity tests against hand-calculated golden fixtures."""

from __future__ import annotations

from datetime import date

import pytest

from engine.cpm import run_cpm
from tests.parity.conftest import load_fixture


class TestDiamondNetwork:
    """Diamond: A -> B,C -> D. All FS, no lags."""

    def test_project_finish(self, diamond_session):
        result = run_cpm(diamond_session, project_id=1)
        assert not result.errors, f"CPM errors: {result.errors}"
        assert result.project_finish == date(2026, 1, 30)

    def test_early_dates(self, diamond_session):
        result = run_cpm(diamond_session, project_id=1)
        expected = load_fixture("diamond_network")["expected"]["activities"]

        act_map = {a.activity_code: a for a in diamond_session.query(
            __import__("db.models", fromlist=["Activity"]).Activity
        ).all()}

        for code, exp in expected.items():
            act = act_map[code]
            assert act.early_start == date.fromisoformat(exp["early_start"]), \
                f"{code} ES: got {act.early_start}, expected {exp['early_start']}"
            assert act.early_finish == date.fromisoformat(exp["early_finish"]), \
                f"{code} EF: got {act.early_finish}, expected {exp['early_finish']}"

    def test_late_dates(self, diamond_session):
        result = run_cpm(diamond_session, project_id=1)
        expected = load_fixture("diamond_network")["expected"]["activities"]

        act_map = {a.activity_code: a for a in diamond_session.query(
            __import__("db.models", fromlist=["Activity"]).Activity
        ).all()}

        for code, exp in expected.items():
            if "late_start" in exp:
                act = act_map[code]
                assert act.late_start == date.fromisoformat(exp["late_start"]), \
                    f"{code} LS: got {act.late_start}, expected {exp['late_start']}"
                assert act.late_finish == date.fromisoformat(exp["late_finish"]), \
                    f"{code} LF: got {act.late_finish}, expected {exp['late_finish']}"

    def test_total_float(self, diamond_session):
        result = run_cpm(diamond_session, project_id=1)
        expected = load_fixture("diamond_network")["expected"]["activities"]

        act_map = {a.activity_code: a for a in diamond_session.query(
            __import__("db.models", fromlist=["Activity"]).Activity
        ).all()}

        for code, exp in expected.items():
            act = act_map[code]
            assert act.total_float == exp["total_float"], \
                f"{code} TF: got {act.total_float}, expected {exp['total_float']}"

    def test_critical_path(self, diamond_session):
        result = run_cpm(diamond_session, project_id=1)
        expected = load_fixture("diamond_network")["expected"]

        act_map = {a.activity_code: a for a in diamond_session.query(
            __import__("db.models", fromlist=["Activity"]).Activity
        ).all()}

        for code, exp in expected["activities"].items():
            act = act_map[code]
            assert act.is_critical == exp["is_critical"], \
                f"{code} critical: got {act.is_critical}, expected {exp['is_critical']}"

        # Verify critical path activity codes
        code_by_id = {a.id: a.activity_code for a in act_map.values()}
        critical_codes = [code_by_id[aid] for aid in result.critical_path]
        assert critical_codes == expected["critical_path_codes"]


class TestAllDependencyTypes:
    """SS, FF, FS dependencies with lags."""

    def test_project_finish(self, all_dep_types_session):
        result = run_cpm(all_dep_types_session, project_id=2)
        assert not result.errors, f"CPM errors: {result.errors}"
        expected = load_fixture("all_dep_types")["expected"]
        assert result.project_finish == date.fromisoformat(expected["project_finish"])

    def test_early_starts(self, all_dep_types_session):
        result = run_cpm(all_dep_types_session, project_id=2)
        expected = load_fixture("all_dep_types")["expected"]["activities"]

        act_map = {a.activity_code: a for a in all_dep_types_session.query(
            __import__("db.models", fromlist=["Activity"]).Activity
        ).all()}

        for code, exp in expected.items():
            act = act_map[code]
            assert act.early_start == date.fromisoformat(exp["early_start"]), \
                f"{code} ES: got {act.early_start}, expected {exp['early_start']}"
            assert act.early_finish == date.fromisoformat(exp["early_finish"]), \
                f"{code} EF: got {act.early_finish}, expected {exp['early_finish']}"


class TestMilestones:
    """Zero-duration milestones in a chain."""

    def test_project_finish(self, milestone_session):
        result = run_cpm(milestone_session, project_id=3)
        assert not result.errors, f"CPM errors: {result.errors}"
        expected = load_fixture("milestone_constraints")["expected"]
        assert result.project_finish == date.fromisoformat(expected["project_finish"])

    def test_milestone_dates(self, milestone_session):
        result = run_cpm(milestone_session, project_id=3)
        expected = load_fixture("milestone_constraints")["expected"]["activities"]

        act_map = {a.activity_code: a for a in milestone_session.query(
            __import__("db.models", fromlist=["Activity"]).Activity
        ).all()}

        for code, exp in expected.items():
            act = act_map[code]
            assert act.early_start == date.fromisoformat(exp["early_start"]), \
                f"{code} ES: got {act.early_start}, expected {exp['early_start']}"
            assert act.early_finish == date.fromisoformat(exp["early_finish"]), \
                f"{code} EF: got {act.early_finish}, expected {exp['early_finish']}"

    def test_all_critical(self, milestone_session):
        result = run_cpm(milestone_session, project_id=3)
        expected = load_fixture("milestone_constraints")["expected"]["activities"]

        act_map = {a.activity_code: a for a in milestone_session.query(
            __import__("db.models", fromlist=["Activity"]).Activity
        ).all()}

        for code, exp in expected.items():
            act = act_map[code]
            assert act.is_critical == exp["is_critical"], \
                f"{code} critical: got {act.is_critical}, expected {exp['is_critical']}"
            assert act.total_float == exp["total_float"], \
                f"{code} TF: got {act.total_float}, expected {exp['total_float']}"
