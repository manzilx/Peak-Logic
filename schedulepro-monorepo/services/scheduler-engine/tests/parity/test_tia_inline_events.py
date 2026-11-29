"""Inline (unsaved) delay events and the DURATION_CHANGE what-if.

``POST /tia/run`` can carry delay events the user has not saved yet. They
run through exactly the code path a stored event does — the only visible
difference is the ``__INLINE_<i>`` id — and are never persisted.

``DURATION_CHANGE`` is an inline-only what-if: set one activity's total
duration and see where the finish lands. It is not a delay event, so it
never creates or reduces entitlement, and a shortening reports a negative
impact instead of being clamped to zero. Completed days are facts: on
in-progress work the new duration is the new TOTAL and the days already
done stay done (20d at 50% changed to 15d leaves 5d remaining).

Everything runs on ``tia_inprogress`` (P100 complete, P200 20d half done,
P300 5d waiting; 7-day calendar, data date 2026-03-02, baseline finish
2026-03-16). Numeric ids are rejected at the route, so the service is
called directly.
"""

from __future__ import annotations

from datetime import date

import pytest
from pydantic import ValidationError

from app.schemas.tia import RunTiaRequest
from app.services.inmemory_cpm import InMemoryCalCache
from app.services.postgres_tia_service import (
    _apply_delay_to_activities,
    run_tia_postgres,
)
from tests.parity.conftest import load_fixture, populate_session
from tests.parity.test_tia_inprogress import (
    _CAL7,
    _DATA_DATE,
    _inprogress_activities,
    _run,
    _shifts,
)


@pytest.fixture
def run_tia(monkeypatch, session_factory):
    """Run the TIA on the progressed fixture (anchor off) for a request dict."""
    populate_session(session_factory(), load_fixture("tia_inprogress"))
    monkeypatch.setattr(
        "app.services.postgres_tia_service.postgres_session_factory",
        lambda: session_factory,
    )
    monkeypatch.setattr(
        "app.services.postgres_tia_service.TIA_DB_FLOAT_ANCHOR", False
    )

    def _run_tia(**request):
        return run_tia_postgres(RunTiaRequest(project_id="5", **request))

    return _run_tia


def _access_restriction(**overrides) -> dict:
    """Inline twin of the fixture's stored delay event 2."""
    ev = {
        "name": "Access Restriction",
        "description": "Employer withheld site access to the piling rig",
        "delay_type": "late_start",
        "responsibility": "employer",
        "category": "access",
        "start_date": "2026-03-02",
        "duration_days": 10,
        "affected_activity_ids": ["51"],
    }
    ev.update(overrides)
    return ev


def _pile_cap_late_start(start_date: str) -> dict:
    return {
        "name": "Pile Cap Late Start",
        "delay_type": "LATE_START",
        "responsibility": "EMPLOYER",
        "start_date": start_date,
        "duration_days": 5,
        "affected_activity_ids": ["52"],
    }


def _duration_change(activity_id: str, new_duration: int) -> dict:
    return {
        "include_stored_events": False,
        "baseline_id": "__CURRENT__",
        "inline_events": [
            {
                "name": f"What-if {activity_id}",
                "delay_type": "DURATION_CHANGE",
                "new_duration": new_duration,
                "affected_activity_ids": [activity_id],
            }
        ],
    }


def _durations(rows) -> dict[str, int | None]:
    return {d.id: d.duration for d in rows}


# ── Inline delay events ──────────────────────────────────────────────


def test_inline_event_matches_the_stored_event(run_tia):
    """Same event, sent inline: identical result apart from the id."""
    stored = run_tia()
    inline = run_tia(
        include_stored_events=False, inline_events=[_access_restriction()]
    )

    assert inline.status == "completed"
    assert inline.delay_impacts[0].delay_event_id == "__INLINE_0"
    assert inline.finish_delta_days == 10
    assert inline.impacted_finish == "2026-03-26"

    stored_dump = stored.model_dump()
    inline_dump = inline.model_dump()
    inline_dump["delay_impacts"][0]["delay_event_id"] = "2"
    assert inline_dump == stored_dump


def test_default_run_is_unchanged_plus_additive_fields(run_tia):
    result = run_tia()

    assert result.delay_impacts[0].delay_event_id == "2"
    assert result.finish_delta_days == 10
    assert _durations(result.baseline_activity_dates) == {
        "50": 7,
        "51": 20,
        "52": 5,
    }


def test_stored_plus_later_inline_event(run_tia):
    result = run_tia(inline_events=[_pile_cap_late_start("2026-03-22")])

    assert [d.delay_event_id for d in result.delay_impacts] == ["2", "__INLINE_0"]
    assert [d.impact_days for d in result.delay_impacts] == [10, 5]
    assert result.impacted_finish == "2026-03-31"
    assert result.net_eot == 15
    assert _shifts(result) == {"51": 10, "52": 15}


def test_stored_plus_earlier_inline_event_runs_first(run_tia):
    result = run_tia(inline_events=[_pile_cap_late_start("2026-02-25")])

    assert [d.delay_event_id for d in result.delay_impacts] == ["__INLINE_0", "2"]
    assert [d.impact_days for d in result.delay_impacts] == [5, 5]
    assert result.impacted_finish == "2026-03-26"
    assert result.finish_delta_days == 10


def test_tied_start_dates_run_stored_before_inline(run_tia):
    result = run_tia(inline_events=[_pile_cap_late_start("2026-03-02")])

    assert [d.delay_event_id for d in result.delay_impacts] == ["2", "__INLINE_0"]
    assert [d.impact_days for d in result.delay_impacts] == [10, 5]
    assert result.impacted_finish == "2026-03-31"
    assert result.net_eot == 15


def test_inline_suspension(run_tia):
    result = run_tia(
        include_stored_events=False,
        inline_events=[
            {
                "name": "Suspension",
                "delay_type": "SUSPENSION",
                "responsibility": "EMPLOYER",
                "start_date": "2026-03-12",
                "duration_days": 4,
                "affected_activity_ids": ["52"],
            }
        ],
    )

    assert result.impacted_finish == "2026-03-20"
    assert result.finish_delta_days == 4
    assert {d.id for d in result.impacted_activity_dates} == {"50", "51", "52"}
    assert not [i for i in result.impacted_critical_ids if i.startswith("__")]


def test_inline_suspension_straddling_the_data_date(run_tia):
    """02-20..03-11 on P200: only the 10 days from the data date count."""
    result = run_tia(
        include_stored_events=False,
        inline_events=[
            {
                "name": "Suspension",
                "delay_type": "SUSPENSION",
                "responsibility": "EMPLOYER",
                "start_date": "2026-02-20",
                "duration_days": 20,
                "affected_activity_ids": ["51"],
            }
        ],
    )

    assert result.status == "completed"
    assert result.impacted_finish == "2026-03-26"
    assert result.finish_delta_days == 10
    assert result.delay_impacts[0].impact_days == 10
    assert any("before the data date" in w for w in result.warnings)


def test_inline_event_on_unknown_activity_is_skipped(run_tia):
    result = run_tia(
        include_stored_events=False,
        inline_events=[_access_restriction(affected_activity_ids=["nope"])],
    )

    assert result.errors == ["No valid delay events found for this project"]
    assert any("nope" in w for w in result.warnings)


# ── DURATION_CHANGE what-if ──────────────────────────────────────────


def test_shorten_not_started(run_tia):
    result = run_tia(**_duration_change("52", 2))

    assert result.status == "completed"
    assert result.impacted_finish == "2026-03-13"
    assert result.finish_delta_days == -3
    impact = result.delay_impacts[0]
    assert impact.delay_type == "duration_change"
    assert impact.duration_days == -3
    assert impact.impact_days == -3
    assert impact.activity_impacts == []
    assert impact.eot_entitled == 0
    assert impact.concurrency_note == ""
    assert impact.eot_reason == (
        "Scenario change — not a delay event; no entitlement assessed"
    )
    assert impact.narrative == (
        "Scenario: P300 duration 5d → 2d. Project finish 2026-03-16 → "
        "2026-03-13 (-3 working days)."
    )
    assert result.net_eot == 0
    assert result.total_employer_delay == 0
    assert result.total_contractor_delay == 0
    assert result.total_neutral_delay == 0
    assert _durations(result.impacted_activity_dates)["52"] == 2


def test_duration_change_rejected_in_anchor_mode(run_tia, monkeypatch):
    monkeypatch.setattr(
        "app.services.postgres_tia_service.TIA_DB_FLOAT_ANCHOR", True
    )
    result = run_tia(**_duration_change("52", 2))

    assert result.status == "failed"
    assert result.errors == [
        "Duration what-if is not supported in TIA_DB_FLOAT_ANCHOR mode"
    ]


def test_duration_change_to_current_duration_is_a_no_op(run_tia):
    result = run_tia(**_duration_change("52", 5))

    assert result.finish_delta_days == 0
    assert result.delay_impacts[0].impact_days == 0
    assert result.impacted_finish == "2026-03-16"
    assert result.net_eot == 0


def test_lengthen_not_started(run_tia):
    result = run_tia(**_duration_change("52", 8))

    assert result.impacted_finish == "2026-03-19"
    assert result.finish_delta_days == 3
    assert result.net_eot == 0


def test_shorten_in_progress_keeps_completed_days(run_tia):
    """20d at 50% → 15d: 10 done stay done, 5 remain from the data date."""
    result = run_tia(**_duration_change("51", 15))

    assert result.impacted_finish == "2026-03-11"
    assert result.finish_delta_days == -5
    assert _shifts(result) == {"52": -5}


def test_lengthen_in_progress(run_tia):
    result = run_tia(**_duration_change("51", 30))

    assert result.impacted_finish == "2026-03-26"
    assert result.finish_delta_days == 10


def test_duration_below_completed_days_is_skipped(run_tia):
    result = run_tia(**_duration_change("51", 10))

    assert result.status == "completed"
    assert result.impacted_finish is None
    assert result.errors == ["No valid delay events found for this project"]
    assert any("already completed" in w for w in result.warnings)


def test_duration_change_on_complete_activity_is_skipped(run_tia):
    result = run_tia(**_duration_change("50", 3))

    assert result.errors == ["No valid delay events found for this project"]
    assert any("P100" in w for w in result.warnings)


# ── Pure engine: the DURATION_CHANGE branch on half-finished work ────


def _change_duration(new_duration: int):
    activities = _inprogress_activities()
    baseline = _run(activities, [])
    _apply_delay_to_activities(
        activities,
        [],
        {
            "id": "__INLINE_0",
            "name": "What-if",
            "affectedActivityIds": ["A"],
            "delayType": "DURATION_CHANGE",
            "durationDays": new_duration - 20,
            "newDuration": new_duration,
            "startDate": _DATA_DATE,
        },
        InMemoryCalCache(_CAL7),
        baseline,
    )
    return activities, _run(activities, [])


def test_pure_shorten_in_progress_leaves_five_days():
    activities, result = _change_duration(15)

    assert activities[0]["duration"] == 15
    assert result.early_remaining_start["A"] == _DATA_DATE
    assert result.project_finish == date(2026, 3, 6)


def test_pure_lengthen_in_progress_leaves_twenty_days():
    activities, result = _change_duration(30)

    assert activities[0]["duration"] == 30
    assert result.project_finish == date(2026, 3, 21)


# ── Request schema ───────────────────────────────────────────────────


def _dc_event(**overrides) -> dict:
    ev = {
        "name": "What-if",
        "delay_type": "DURATION_CHANGE",
        "new_duration": 5,
        "affected_activity_ids": ["a"],
    }
    ev.update(overrides)
    return ev


def _dc_request(**overrides) -> dict:
    req = {
        "project_id": "x",
        "baseline_id": "__CURRENT__",
        "include_stored_events": False,
        "inline_events": [_dc_event()],
    }
    req.update(overrides)
    return req


def test_worker_body_validates_with_defaults():
    req = RunTiaRequest.model_validate(
        {"project_id": "x", "baseline_id": "b", "delay_event_ids": None}
    )
    assert req.include_stored_events is True
    assert req.inline_events is None


def test_lowercase_delay_type_is_stored_upper():
    req = RunTiaRequest.model_validate(
        {"project_id": "x", "inline_events": [_access_restriction()]}
    )
    assert req.inline_events[0].delay_type == "LATE_START"
    assert req.inline_events[0].responsibility == "EMPLOYER"


def test_valid_duration_change_request():
    RunTiaRequest.model_validate(_dc_request())


@pytest.mark.parametrize(
    "body",
    [
        # include_stored_events=False needs inline events...
        {"project_id": "x", "include_stored_events": False},
        {"project_id": "x", "include_stored_events": False, "inline_events": []},
        # ...and no stored-event selection.
        {
            "project_id": "x",
            "include_stored_events": False,
            "delay_event_ids": ["e1"],
            "inline_events": [_access_restriction()],
        },
        # Unknown delay type / responsibility.
        {"project_id": "x", "inline_events": [_access_restriction(delay_type="nope")]},
        {
            "project_id": "x",
            "inline_events": [_access_restriction(responsibility="client")],
        },
        # Empty name / no affected activities.
        {"project_id": "x", "inline_events": [_access_restriction(name="")]},
        {
            "project_id": "x",
            "inline_events": [_access_restriction(affected_activity_ids=[])],
        },
        # Standard types need responsibility and duration_days, forbid new_duration.
        {
            "project_id": "x",
            "inline_events": [_access_restriction(responsibility=None)],
        },
        {
            "project_id": "x",
            "inline_events": [_access_restriction(duration_days=None)],
        },
        {"project_id": "x", "inline_events": [_access_restriction(new_duration=5)]},
        # DURATION_CHANGE rules.
        _dc_request(inline_events=[_dc_event(new_duration=None)]),
        _dc_request(inline_events=[_dc_event(new_duration=0)]),
        _dc_request(inline_events=[_dc_event(affected_activity_ids=["a", "b"])]),
        _dc_request(inline_events=[_dc_event(duration_days=3)]),
        _dc_request(include_stored_events=True),
        _dc_request(inline_events=[_dc_event(), _dc_event()]),
        _dc_request(inline_events=[_dc_event(), _access_restriction()]),
        _dc_request(baseline_id=None),
        _dc_request(baseline_id="bl-1"),
    ],
)
def test_invalid_requests_are_rejected(body):
    with pytest.raises(ValidationError):
        RunTiaRequest.model_validate(body)
