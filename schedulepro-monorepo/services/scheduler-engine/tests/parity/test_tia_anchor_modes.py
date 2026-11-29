"""TIA parity on two fixtures where the DB-float anchoring actually bites.

``tia_float_disagreement`` carries a baseline whose stored floats
contradict the CPM: E400 sits off the network with 35d of real float but
was snapshot as TF=0/critical. With ``TIA_DB_FLOAT_ANCHOR`` off (the
default) the CPM's own float wins and the 10d late start is absorbed;
with it on the stored float wins and the run reports 10d of EOT the CPM
never computed. The anchor-on expectations here are characterization —
they pin the legacy projection defect so it stays reproducible, they are
not the behaviour we want.

``tia_baseline_anchor`` carries a baseline whose planned starts are LATER
than the FS logic allows — the snapshot has deliberate gaps. It pins that
the overlay does NOT honour those starts as floors: both modes see the
logic-derived 2026-02-27 baseline finish, not the snapshot's 2026-03-13.
Flooring there would pin early dates to the snapshot while late dates
still came from our own backward pass, making total float incoherent —
on a real project it manufactured float that cut an EOT claim by a third.

Same wiring as ``test_tia_parity``: the Postgres session factory is
monkeypatched to the test sessionmaker (the service calls ``factory()``
itself, so the fixture engine must be shared — see conftest's StaticPool).
"""

from __future__ import annotations

import pytest

from app.schemas.tia import RunTiaRequest
from app.services.postgres_tia_service import run_tia_postgres
from tests.parity.conftest import load_fixture, populate_session


@pytest.fixture(params=[False, True], ids=["anchor_off", "anchor_on"])
def anchor_mode(request):
    """Whether the DB-float anchoring heuristics run (False = the default)."""
    return request.param


def _run_tia(monkeypatch, session_factory, fixture_name, project_id, anchor_mode):
    """Load a fixture into the in-memory database and run the TIA on it."""
    populate_session(session_factory(), load_fixture(fixture_name))
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    monkeypatch.setattr(
        "app.services.postgres_tia_service.TIA_DB_FLOAT_ANCHOR", anchor_mode
    )
    return run_tia_postgres(RunTiaRequest(project_id=project_id))


def _dates(rows) -> dict[str, tuple[str | None, str | None]]:
    """ActivityDates list → {id: (early_start, early_finish)} of ISO strings."""
    return {d.id: (d.early_start, d.early_finish) for d in rows}


def _shifts(result) -> dict[str, int]:
    """ActivityShift list → {id: shift_days}. Zero shifts are never emitted."""
    return {s.id: s.shift_days for s in result.activity_shifts}


@pytest.fixture
def disagreement_result(monkeypatch, session_factory, anchor_mode):
    """TIA on the fixture whose stored floats disagree with the CPM."""
    return _run_tia(
        monkeypatch, session_factory, "tia_float_disagreement", "6", anchor_mode
    )


@pytest.fixture
def baseline_anchor_result(monkeypatch, session_factory, anchor_mode):
    """TIA on the fixture whose BL-0 starts are later than the logic."""
    return _run_tia(
        monkeypatch, session_factory, "tia_baseline_anchor", "7", anchor_mode
    )


class TestStoredFloatDisagreement:
    """Chain E100->E200->E300 plus an unlinked E400 snapshot as critical.

    A 10d employer late start on E400 is pure float consumption by the
    CPM; only the stored-float anchor turns it into EOT.
    """

    def test_tia_completes(self, disagreement_result):
        assert disagreement_result.status == "completed"
        assert disagreement_result.errors == []

    def test_baseline_finish_is_the_cpm_finish(self, disagreement_result):
        """The overlay takes the snapshot's durations and wipes actuals, then
        re-derives the dates from logic with no floors; here the snapshot's
        dates already match that logic, so the finish is unchanged."""
        expected = load_fixture("tia_float_disagreement")["expected"]
        assert disagreement_result.baseline_finish == expected["baseline_finish"]

    def test_headline_numbers(self, disagreement_result, anchor_mode):
        """Anchor off: float absorbs the delay. Anchor on: 10d of EOT."""
        if anchor_mode:
            assert disagreement_result.net_eot == 10
            assert disagreement_result.impacted_finish == "2026-03-13"
        else:
            assert disagreement_result.net_eot == 0
            assert disagreement_result.impacted_finish == "2026-02-27"

    def test_delay_impact_detail(self, disagreement_result, anchor_mode):
        impact = disagreement_result.delay_impacts[0]
        if anchor_mode:
            # The stored TF=0/critical snapshot is believed over the CPM.
            assert impact.impact_days == 10
            assert impact.was_critical is True
        else:
            assert impact.impact_days == 0
            assert impact.was_critical is False
            assert impact.float_before == 35
            assert impact.float_after == 25
            assert impact.float_consumed == 10

    def test_affected_activity_moved(self, disagreement_result, anchor_mode):
        """E400 moves 10 working days in both modes — only the verdict differs."""
        act = disagreement_result.delay_impacts[0].activity_impacts[0]
        assert act.id == "63"
        assert act.moved_days == 10
        if not anchor_mode:
            assert act.no_impact_reason == "moved_no_finish"

    def test_activity_shifts(self, disagreement_result, anchor_mode):
        """Only E400 moved; anchor-on projects the push onto the chain too."""
        if anchor_mode:
            assert _shifts(disagreement_result) == {
                "60": 10,
                "61": 10,
                "62": 10,
                "63": 10,
            }
        else:
            assert _shifts(disagreement_result) == {"63": 10}

    def test_critical_ids(self, disagreement_result, anchor_mode):
        assert set(disagreement_result.baseline_critical_ids) == (
            {"60", "61", "62", "63"} if anchor_mode else {"60", "61", "62"}
        )
        assert set(disagreement_result.impacted_critical_ids) == (
            {"60", "61", "62", "63"} if anchor_mode else {"60", "61", "62"}
        )

    def test_baseline_activity_dates(self, disagreement_result):
        assert _dates(disagreement_result.baseline_activity_dates) == {
            "60": ("2026-01-05", "2026-01-16"),
            "61": ("2026-01-19", "2026-02-13"),
            "62": ("2026-02-16", "2026-02-27"),
            "63": ("2026-01-05", "2026-01-09"),
        }

    def test_impacted_activity_dates(self, disagreement_result, anchor_mode):
        """Anchor off leaves the untouched chain where the CPM put it."""
        if anchor_mode:
            assert _dates(disagreement_result.impacted_activity_dates) == {
                "60": ("2026-01-19", "2026-01-30"),
                "61": ("2026-02-02", "2026-02-27"),
                "62": ("2026-03-02", "2026-03-13"),
                "63": ("2026-01-19", "2026-01-23"),
            }
        else:
            assert _dates(disagreement_result.impacted_activity_dates) == {
                "60": ("2026-01-05", "2026-01-16"),
                "61": ("2026-01-19", "2026-02-13"),
                "62": ("2026-02-16", "2026-02-27"),
                "63": ("2026-01-19", "2026-01-23"),
            }

    def test_warnings(self, disagreement_result, anchor_mode):
        warnings = disagreement_result.warnings
        # The snapshot's dates are the logic's, so there is no drift to report.
        assert [w for w in warnings if "re-derived from logic" in w] == []
        if anchor_mode:
            assert [
                w
                for w in warnings
                if "DB-anchored residual 10d disagrees with the CPM "
                "finish delta 0d" in w
            ]
            assert [
                w
                for w in warnings
                if "3 activities' impacted dates were projected" in w
            ]
        else:
            assert [w for w in warnings if "DB-anchored" in w] == []
            assert [w for w in warnings if "projected" in w] == []


class TestBaselineOverlayDoesNotFloorDates:
    """Chain F100->F200->F300 whose BL-0 starts sit LATER than the logic.

    This is the scenario where treating the snapshot's planned starts as
    ``startNotBefore`` floors would bite, and it pins that we do not.

    Flooring looks like an obvious improvement — the as-planned run would
    reproduce the accepted programme's dates instead of pulling everything
    back onto its predecessor. It is a trap. It pins EARLY dates to the
    snapshot while the backward pass still derives LATE dates from our own
    logic and calendars, so total float ends up measured between two
    different schedules. Tried on CFSPP_1X660_BTG it manufactured 42 days
    of float on activities Primavera itself reports at zero float and on
    its critical path, cutting a 150-day extension-of-time claim to 108.

    The real reason a logic-derived baseline drifts from the snapshot is
    missing calendars on imported projects, not missing floors. Given the
    right calendar the engine reproduces P6's finish from logic alone.

    So the baseline here is the bare FS logic (2026-02-27), not the
    snapshot's 2026-03-13.
    """

    def test_tia_completes(self, baseline_anchor_result):
        assert baseline_anchor_result.status == "completed"
        assert baseline_anchor_result.errors == []

    def test_baseline_finish_is_logic_derived_not_snapshot_derived(
        self, baseline_anchor_result
    ):
        """The snapshot says 2026-03-13; the logic says 2026-02-27, and wins."""
        expected = load_fixture("tia_baseline_anchor")["expected"]
        assert baseline_anchor_result.baseline_finish == expected["baseline_finish"]
        assert baseline_anchor_result.baseline_finish == "2026-02-27"

    def test_baseline_activity_dates(self, baseline_anchor_result):
        """Each activity sits on its predecessor, ignoring the snapshot gaps."""
        assert _dates(baseline_anchor_result.baseline_activity_dates) == {
            "70": ("2026-01-05", "2026-01-16"),
            "71": ("2026-01-19", "2026-02-13"),
            "72": ("2026-02-16", "2026-02-27"),
        }

    def test_baseline_critical_ids(self, baseline_anchor_result, anchor_mode):
        """One unbroken FS chain, so the CPM makes every activity critical.

        The two modes disagree here, and the disagreement is the whole
        argument. With the anchor OFF the criticality is the engine's own
        and is consistent with the dates it computed. With it ON the
        snapshot's stored float wins, so F100 drops off the critical path
        on the strength of a 10d float figure that belongs to a different
        set of dates than the ones being reported.
        """
        if anchor_mode:
            assert set(baseline_anchor_result.baseline_critical_ids) == {"71", "72"}
        else:
            assert set(baseline_anchor_result.baseline_critical_ids) == {
                "70",
                "71",
                "72",
            }

    def test_headline_numbers(self, baseline_anchor_result):
        """A 5d extension on the critical F300 is 5d of EOT in both modes."""
        assert baseline_anchor_result.net_eot == 5
        assert baseline_anchor_result.impacted_finish == "2026-03-06"

    def test_activity_shifts(self, baseline_anchor_result, anchor_mode):
        """Nothing STARTS later — only F300 runs longer."""
        if anchor_mode:
            # Legacy projection: F200 never moved and F300 only grew, yet
            # both are reported as shifted because the snapshot calls them
            # critical. Characterization, not desired behaviour.
            assert _shifts(baseline_anchor_result) == {"71": 5, "72": 5}
        else:
            assert _shifts(baseline_anchor_result) == {}

    def test_impacted_activity_dates(self, baseline_anchor_result, anchor_mode):
        if anchor_mode:
            # Projected from DB criticality — F200 never moved in the CPM,
            # and F300's START is pushed even though only its duration grew.
            assert _dates(baseline_anchor_result.impacted_activity_dates) == {
                "70": ("2026-01-05", "2026-01-16"),
                "71": ("2026-01-26", "2026-02-20"),
                "72": ("2026-02-23", "2026-03-06"),
            }
        else:
            assert _dates(baseline_anchor_result.impacted_activity_dates) == {
                "70": ("2026-01-05", "2026-01-16"),
                "71": ("2026-01-19", "2026-02-13"),
                "72": ("2026-02-16", "2026-03-06"),
            }

    def test_warnings(self, baseline_anchor_result, anchor_mode):
        warnings = baseline_anchor_result.warnings
        # The logic-derived 2026-02-27 sits 14 calendar days before the
        # snapshot's own 2026-03-13 finish, and that drift is disclosed.
        drift = [w for w in warnings if "re-derived from logic" in w]
        assert len(drift) == 1
        assert "by -14 calendar days" in drift[0]
        assert [w for w in warnings if "re-derived as-planned" in w] == []
        if anchor_mode:
            assert [
                w
                for w in warnings
                if "residual 0d disagrees with the CPM finish delta 5d" in w
            ]
            assert [
                w
                for w in warnings
                if "2 activities' impacted dates were projected" in w
            ]
        else:
            assert [w for w in warnings if "DB-anchored" in w] == []
            assert [w for w in warnings if "projected" in w] == []


def _run_progressed_overlay(monkeypatch, session_factory, snapshot_finish):
    """``tia_baseline_anchor`` with F100 progressed and F300's snapshot
    finish moved to ``snapshot_finish``; the logic still derives 2026-02-27."""
    data = load_fixture("tia_baseline_anchor")
    f100 = data["activities"][0]
    f100["status"] = "In Progress"
    f100["actual_start"] = "2026-01-05"
    f100["percent_complete"] = 50.0
    data["baseline"]["activities"][2]["planned_finish"] = snapshot_finish
    populate_session(session_factory(), data)
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    return run_tia_postgres(RunTiaRequest(project_id="7"))


class TestProgressedBaselineDrift:
    """A progressed snapshot used as BL-0: the overlay strips its progress,
    so the re-derived finish can differ for that reason, not calendars."""

    def test_small_drift_names_the_stripped_progress(
        self, monkeypatch, session_factory
    ):
        """5 calendar days is under the calendar threshold, yet disclosed."""
        result = _run_progressed_overlay(monkeypatch, session_factory, "2026-03-04")
        assert result.status == "completed"
        assert result.baseline_finish == "2026-02-27"
        progress = [w for w in result.warnings if "re-derived as-planned" in w]
        assert len(progress) == 1
        assert "2026-02-27" in progress[0]
        assert "2026-03-04" in progress[0]
        assert "progress recorded on 1 activity," in progress[0]
        assert "by -5 calendar days" in progress[0]
        assert [w for w in result.warnings if "re-derived from logic" in w] == []

    def test_no_drift_no_warning(self, monkeypatch, session_factory):
        result = _run_progressed_overlay(monkeypatch, session_factory, "2026-02-27")
        assert result.status == "completed"
        assert result.baseline_finish == "2026-02-27"
        assert [w for w in result.warnings if "re-derived" in w] == []
