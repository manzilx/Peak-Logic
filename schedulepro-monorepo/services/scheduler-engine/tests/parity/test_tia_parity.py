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

from app.adapters.postgres_models import Activity, Dependency, Project
from app.schemas.tia import RunTiaRequest
from app.services.inmemory_cpm import InMemoryCalCache, run_inmemory_cpm
from app.services.postgres_tia_service import (
    CURRENT_SCHEDULE_SENTINEL,
    _apply_delay_to_activities,
    _generate_narrative,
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


@pytest.fixture(params=[False, True], ids=["anchor_off", "anchor_on"])
def anchor_mode(request):
    """Whether the DB-float anchoring heuristics run (False = the default)."""
    return request.param


@pytest.fixture
def tia_result(monkeypatch, session_factory, tia_session, anchor_mode):
    """Run the TIA once against the fixture-loaded in-memory database.

    Run twice, once with the DB-float anchoring heuristics off (the
    default) and once with them on. This scenario's stored floats agree
    with the in-memory CPM, so the two modes must produce identical
    headline numbers — if THOSE ever diverge here, the heuristics are
    changing results they have no business changing. The modes do differ
    on the Gantt fields: anchor-on projects the finish push onto the
    DB-critical activities the CPM left at their baseline dates, so
    ``activity_shifts`` and ``impacted_activity_dates`` are tested per
    mode below.
    """
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    monkeypatch.setattr(
        "app.services.postgres_tia_service.TIA_DB_FLOAT_ANCHOR", anchor_mode
    )
    return run_tia_postgres(RunTiaRequest(project_id="4"))


def _dates(rows) -> dict[str, tuple[str | None, str | None]]:
    """ActivityDates list → {id: (early_start, early_finish)} of ISO strings."""
    return {d.id: (d.early_start, d.early_finish) for d in rows}


def _shifts(result) -> dict[str, int]:
    """ActivityShift list → {id: shift_days}. Zero shifts are never emitted."""
    return {s.id: s.shift_days for s in result.activity_shifts}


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
        """The overlay wiped the actuals, so the CPM ran without a data date.

        The response reports what the ENGINE ran with, so there is nothing
        to report here — not the loader's "today" fallback, which the
        engine never schedules against.
        """
        assert tia_result.data_date is None
        assert tia_result.data_date_source == "baseline_overlay"

    def test_residual_disagreement_warning_only_in_anchor_mode(
        self, tia_result, anchor_mode
    ):
        """The residual disagrees with the CPM here — say so, in anchor mode.

        A single duration extension on a critical activity gives a
        DB-anchored residual of 0 against a CPM finish delta of 10: the
        residual only measures early-start movement, and nothing starts
        later. With the anchor off there is no residual to report at all.
        """
        residual_warnings = [
            w for w in tia_result.warnings if "DB-anchored residual" in w
        ]
        if anchor_mode:
            assert len(residual_warnings) == 1
            assert (
                "residual 0d disagrees with the CPM finish delta 10d"
                in residual_warnings[0]
            )
        else:
            assert residual_warnings == []

    def test_activity_shifts(self, tia_result, anchor_mode):
        """Only D300 starts later; anchor-on projects the push onto the chain."""
        if anchor_mode:
            assert _shifts(tia_result) == {"30": 10, "31": 10, "32": 10}
        else:
            assert _shifts(tia_result) == {"32": 10}

    def test_impacted_critical_ids(self, tia_result):
        """The whole chain is critical before and after the delay."""
        assert set(tia_result.impacted_critical_ids) == {"30", "31", "32"}

    def test_baseline_activity_dates(self, tia_result):
        assert _dates(tia_result.baseline_activity_dates) == {
            "30": ("2026-01-05", "2026-01-16"),
            "31": ("2026-01-19", "2026-02-13"),
            "32": ("2026-02-16", "2026-02-27"),
        }

    def test_impacted_activity_dates(self, tia_result, anchor_mode):
        """Anchor off: D200 just runs 10d longer, nothing starts later."""
        if anchor_mode:
            assert _dates(tia_result.impacted_activity_dates) == {
                "30": ("2026-01-19", "2026-01-30"),
                "31": ("2026-02-02", "2026-02-27"),
                "32": ("2026-03-02", "2026-03-13"),
            }
            assert [
                w
                for w in tia_result.warnings
                if "2 activities' impacted dates were projected" in w
            ]
        else:
            assert _dates(tia_result.impacted_activity_dates) == {
                "30": ("2026-01-05", "2026-01-16"),
                "31": ("2026-01-19", "2026-02-27"),
                "32": ("2026-03-02", "2026-03-13"),
            }
            assert [w for w in tia_result.warnings if "projected" in w] == []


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


@pytest.mark.parametrize("delay_type", ["ADDED_ACTIVITY"])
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


def test_future_suspension_is_a_window_not_a_blocker():
    """A suspension after the activity finishes adds no row and no link."""
    activities = [_act("A", 3)]
    dependencies: list[dict] = []
    _apply_delay_to_activities(
        activities,
        dependencies,
        {
            "id": "SUSPENSION",
            "name": "SUSPENSION",
            "affectedActivityIds": ["A"],
            "delayType": "SUSPENSION",
            "durationDays": 4,
            "startDate": date(2026, 2, 1),
        },
        InMemoryCalCache(_CAL7),
    )
    delayed = run_inmemory_cpm(activities, dependencies, _CAL7, date(2026, 1, 5))

    assert not [a for a in activities if a["id"].startswith("__DELAY_")]
    assert dependencies == []
    assert activities[0]["suspensions"] == [(date(2026, 2, 1), date(2026, 2, 4))]
    assert delayed.early_start["A"] == date(2026, 1, 5)
    assert delayed.early_finish["A"] == date(2026, 1, 7)


# ── Engine data date + data-quality warnings ─────────────────────────


def test_contemporaneous_run_reports_no_engine_data_date(
    monkeypatch, session_factory, tia_session
):
    """No overlay and no actuals — there is no data date to schedule against.

    The loader still resolves a provenance date (it falls back to today),
    but the engine was handed None, and that is what the response reports.
    """
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    result = run_tia_postgres(
        RunTiaRequest(project_id="4", baseline_id=CURRENT_SCHEDULE_SENTINEL)
    )

    assert result.status == "completed"
    assert result.data_date is None
    assert result.data_date_source == "none"


@pytest.mark.parametrize(
    "actual_start, expect_warning",
    [(date(2026, 3, 15), True), (date(2026, 2, 3), False)],
    ids=["six_weeks_late", "two_days_late"],
)
def test_actual_recorded_after_the_status_date_warns(
    monkeypatch, session_factory, tia_session, actual_start, expect_warning
):
    """An actual AFTER Project.dataDate is a typo signal; before it isn't.

    Only this direction is reported — the compute worker stamps
    Project.dataDate with `now`, so a derived date EARLIER than the
    project date is true of every project a week after its last progress
    update and would warn permanently.
    """
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    project = tia_session.query(Project).filter(Project.id == "4").first()
    project.dataDate = date(2026, 2, 1)
    d100 = tia_session.query(Activity).filter(Activity.id == "30").first()
    d100.actualStart = actual_start
    tia_session.commit()

    result = run_tia_postgres(
        RunTiaRequest(project_id="4", baseline_id=CURRENT_SCHEDULE_SENTINEL)
    )

    stray = [w for w in result.warnings if "stray actual" in w]
    if expect_warning:
        assert len(stray) == 1
        assert "2026-03-15" in stray[0]
        assert "The TIA scheduled against 2026-03-15." in stray[0]
    else:
        assert stray == []


# ── Baseline overlay: as-planned, independent of recorded progress ───


def test_overlay_restores_the_constraint_floor_of_started_work(
    monkeypatch, session_factory, tia_session
):
    """The as-planned baseline keeps an SNET the loader dropped for progress.

    The loader yields no floor for an activity with an actual start — the
    constraint cannot bind a start that has happened. The overlay then
    wipes that actual start, so the as-planned run must get the floor
    back: D300's logic start is 2026-02-16, its SNET 2026-03-09 (a
    Monday), and the recorded start a day later must not decide which.
    """
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    d300 = tia_session.query(Activity).filter(Activity.id == "32").first()
    d300.constraintType = "SNET"
    d300.constraintDate = date(2026, 3, 9)
    d300.actualStart = date(2026, 3, 10)
    d300.status = "IN_PROGRESS"
    tia_session.commit()

    result = run_tia_postgres(RunTiaRequest(project_id="4"))

    assert result.status == "completed"
    assert _dates(result.baseline_activity_dates)["32"][0] == "2026-03-09"


def test_overlay_schedules_inprogress_work_missing_from_the_snapshot(
    monkeypatch, session_factory, tia_session
):
    """An activity added after the baseline is as-planned too, not pinned.

    D400 is in progress but absent from the snapshot. The overlay run has
    no data date, so if its actual start survived it would be legacy-pinned
    at 2026-01-12 with its full duration. It has to come from logic
    instead: FS after D200, which finishes 2026-02-13.
    """
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    tia_session.add(Activity(
        id="33",
        projectId="4",
        wbsId="30",
        calendarId="4",
        code="D400",
        name="Late Addition",
        activityType="TASK",
        duration=5,
        status="IN_PROGRESS",
        percentComplete=50.0,
        actualStart=date(2026, 1, 12),
    ))
    tia_session.add(Dependency(
        id="33",
        predecessorId="31",
        successorId="33",
        type="FS",
        lagDays=0,
    ))
    tia_session.commit()

    result = run_tia_postgres(RunTiaRequest(project_id="4"))

    assert result.status == "completed"
    assert _dates(result.baseline_activity_dates)["33"] == (
        "2026-02-16",
        "2026-02-20",
    )


# ── Constraint warnings ──────────────────────────────────────────────


def test_mso_is_warned_separately_from_the_unmodelled_constraints(
    monkeypatch, session_factory, tia_session
):
    """MSO is applied as a floor; SNLT isn't applied at all. Say both."""
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    d100 = tia_session.query(Activity).filter(Activity.id == "30").first()
    d100.constraintType = "MSO"
    d100.constraintDate = date(2026, 1, 5)
    d200 = tia_session.query(Activity).filter(Activity.id == "31").first()
    d200.constraintType = "SNLT"
    d200.constraintDate = date(2026, 2, 13)
    tia_session.commit()

    result = run_tia_postgres(RunTiaRequest(project_id="4"))

    assert [w for w in result.warnings if "1 activities have date constraints" in w]
    assert [w for w in result.warnings if "Must-Start-On" in w]


def test_constraint_type_without_a_date_is_not_warned_about(
    monkeypatch, session_factory, tia_session
):
    """A constraint type with no date does nothing — in P6 or here.

    Warning about it would be noise for the unmodelled set, and for MSO it
    would be false: the message says a start floor was applied, and with no
    date none was.
    """
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    d100 = tia_session.query(Activity).filter(Activity.id == "30").first()
    d100.constraintType = "MSO"
    d100.constraintDate = None
    d200 = tia_session.query(Activity).filter(Activity.id == "31").first()
    d200.constraintType = "SNLT"
    d200.constraintDate = None
    tia_session.commit()

    result = run_tia_postgres(RunTiaRequest(project_id="4"))

    assert [w for w in result.warnings if "have date constraints" in w] == []
    assert [w for w in result.warnings if "Must-Start-On" in w] == []


@pytest.mark.parametrize(
    "baseline_id, expect_warning",
    [(CURRENT_SCHEDULE_SENTINEL, False), (None, True)],
    ids=["contemporaneous", "overlay"],
)
def test_mso_on_started_work_is_warned_only_when_a_floor_applies(
    monkeypatch, session_factory, tia_session, baseline_id, expect_warning
):
    """The MSO warning says a floor was applied, so count only real floors.

    Started work gets no floor in a contemporaneous run — the constraint
    cannot bind a start that has happened. The overlay wipes the actual
    start and restores the floor, so there the warning is true.
    """
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    d100 = tia_session.query(Activity).filter(Activity.id == "30").first()
    d100.constraintType = "MSO"
    d100.constraintDate = date(2026, 1, 5)
    d100.actualStart = date(2026, 1, 5)
    d100.status = "IN_PROGRESS"
    tia_session.commit()

    result = run_tia_postgres(
        RunTiaRequest(project_id="4", baseline_id=baseline_id)
    )

    mso = [w for w in result.warnings if "Must-Start-On" in w]
    if expect_warning:
        assert len(mso) == 1
        assert mso[0].startswith("1 activities")
    else:
        assert mso == []


def test_snet_only_project_gets_no_constraint_warnings(
    monkeypatch, session_factory, tia_session
):
    """SNET is honoured as a start floor, so there is nothing to warn about."""
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    d100 = tia_session.query(Activity).filter(Activity.id == "30").first()
    d100.constraintType = "SNET"
    d100.constraintDate = date(2026, 1, 5)
    tia_session.commit()

    result = run_tia_postgres(RunTiaRequest(project_id="4"))

    assert [w for w in result.warnings if "date constraints" in w] == []
    assert [w for w in result.warnings if "Must-Start-On" in w] == []


# ── Malmaison LD-shield note ─────────────────────────────────────────


def _narrative(responsibility: str, concurrent_employer: bool) -> str:
    """A minimal no-impact narrative with one concurrent event named."""
    return _generate_narrative(
        {
            "name": "Event",
            "delayType": "LATE_START",
            "durationDays": 5,
            "startDate": date(2026, 2, 1),
            "responsibility": responsibility,
        },
        0,  # impact_days
        0,  # float_before
        0,  # float_after
        True,  # was_critical
        ["Other Event"],  # concurrent_names
        0,  # eot_entitled
        ["D100"],  # affected_codes
        concurrent_employer=concurrent_employer,
    )


def test_contractor_delay_concurrent_with_a_contractor_delay_has_no_shield():
    """A concurrent delay the contractor also caused shields nobody.

    The old code tested `any(True for n in concurrent_names)` — i.e.
    `bool(concurrent_names)` — so the note fired for any concurrency at
    all, regardless of who caused it.
    """
    assert "shield" not in _narrative("CONTRACTOR", concurrent_employer=False)


def test_contractor_delay_concurrent_with_an_employer_delay_is_shielded():
    narrative = _narrative("CONTRACTOR", concurrent_employer=True)
    assert (
        "Note: a concurrent employer delay may shield the contractor from "
        "LD liability (Malmaison)." in narrative
    )


def test_employer_delay_never_gets_the_ld_shield_note():
    """LDs are levied on the contractor — the note is meaningless here."""
    assert "shield" not in _narrative("EMPLOYER", concurrent_employer=True)
