"""Tests for concurrency detection, Malmaison entitlement classification,
and delay-event validation in the Postgres TIA service.

These exercise the pure helpers directly — no DB, no CPM — so the
concurrency/entitlement logic (previously only reachable by running a
full TIA against a live project) gets real coverage. `_classify_entitlement`
is a mechanical extraction of code that used to live inline in
`run_tia_postgres`; these tests pin its behavior exactly as it existed
before the extraction.

`_validate_events` is the fix for a real crash: a delay event with a
NULL start date used to reach `_detect_concurrency`, which calls
`.toordinal()` unconditionally and raised an AttributeError that the
broad `except Exception` in `run_tia_postgres` turned into a bare
`status="failed"` with no indication which event was the problem.
"""

from __future__ import annotations

from datetime import date

from app.services.postgres_tia_service import (
    _classify_entitlement,
    _detect_concurrency,
    _validate_events,
)


def _event(
    name: str,
    start: date | None,
    duration: int,
    responsibility: str = "EMPLOYER",
) -> dict:
    return {
        "name": name,
        "startDate": start,
        "durationDays": duration,
        "responsibility": responsibility,
    }


# ── _detect_concurrency ──────────────────────────────────────────────


def test_overlap_detected_both_directions():
    events = [
        _event("A", date(2026, 1, 1), 10),
        _event("B", date(2026, 1, 5), 10),
    ]
    assert _detect_concurrency(events, 0) == ["B"]
    assert _detect_concurrency(events, 1) == ["A"]


def test_back_to_back_events_are_not_concurrent():
    # A ends exactly where B starts (ordinal boundary) — strict
    # inequality in the overlap check means touching, not overlapping.
    events = [
        _event("A", date(2026, 1, 1), 10),  # occupies [Jan 1, Jan 11)
        _event("B", date(2026, 1, 11), 5),  # starts exactly at A's end
    ]
    assert _detect_concurrency(events, 0) == []
    assert _detect_concurrency(events, 1) == []


def test_same_start_date_ties_are_concurrent():
    events = [
        _event("A", date(2026, 1, 1), 20),
        _event("B", date(2026, 1, 1), 5),
    ]
    assert _detect_concurrency(events, 0) == ["B"]
    assert _detect_concurrency(events, 1) == ["A"]


def test_zero_duration_event_inside_another_span_is_concurrent():
    # A zero-duration event is a point in time; it's concurrent with
    # another event iff that point falls strictly inside the other's
    # [start, end) span — same half-open-interval rule as the
    # back-to-back case above, just evaluated at a single instant.
    events = [
        _event("A", date(2026, 1, 1), 10),  # spans [Jan 1, Jan 11)
        _event("B", date(2026, 1, 5), 0),  # point inside A's span
    ]
    assert _detect_concurrency(events, 0) == ["B"]
    assert _detect_concurrency(events, 1) == ["A"]


def test_zero_duration_event_at_the_boundary_is_not_concurrent():
    # At A's own start instant or at/after its end instant, the point
    # is NOT strictly inside — consistent with back-to-back semantics.
    for start in (date(2026, 1, 1), date(2026, 1, 11), date(2026, 1, 15)):
        events = [
            _event("A", date(2026, 1, 1), 10),
            _event("B", start, 0),
        ]
        assert _detect_concurrency(events, 0) == [], start


def test_non_overlapping_events_are_not_concurrent():
    events = [
        _event("A", date(2026, 1, 1), 5),
        _event("B", date(2026, 2, 1), 5),
    ]
    assert _detect_concurrency(events, 0) == []


# ── _classify_entitlement ─────────────────────────────────────────────


def test_employer_contractor_overlap_shields_contractor():
    events = [
        _event("Employer delay", date(2026, 1, 1), 10, "EMPLOYER"),
        _event("Contractor delay", date(2026, 1, 3), 10, "CONTRACTOR"),
    ]
    contractor_eot, concurrent_employer, note = _classify_entitlement(
        events, 1, impact_days=8
    )
    assert contractor_eot == 0
    assert concurrent_employer is True
    assert "not liable for LDs" in note

    employer_eot, _, employer_note = _classify_entitlement(
        events, 0, impact_days=8
    )
    assert employer_eot == 8
    assert "dominant cause" in employer_note


def test_employer_neutral_overlap():
    events = [
        _event("Employer delay", date(2026, 1, 1), 10, "EMPLOYER"),
        _event("Neutral delay", date(2026, 1, 3), 10, "NEUTRAL"),
    ]
    neutral_eot, concurrent_employer, note = _classify_entitlement(
        events, 1, impact_days=5
    )
    assert neutral_eot == 5  # neutral gets full EOT regardless of concurrency
    assert concurrent_employer is True
    assert note == "Concurrent with 1 other event(s)."


def test_three_event_overlap_classifies_each_correctly():
    events = [
        _event("Employer", date(2026, 1, 1), 15, "EMPLOYER"),
        _event("Contractor", date(2026, 1, 2), 15, "CONTRACTOR"),
        _event("Neutral", date(2026, 1, 3), 15, "NEUTRAL"),
    ]
    employer_eot, _, _ = _classify_entitlement(events, 0, impact_days=10)
    contractor_eot, contractor_concurrent, contractor_note = (
        _classify_entitlement(events, 1, impact_days=10)
    )
    neutral_eot, neutral_concurrent, _ = _classify_entitlement(
        events, 2, impact_days=10
    )
    assert employer_eot == 10
    assert contractor_eot == 0
    assert contractor_concurrent is True
    assert "not liable" in contractor_note
    assert neutral_eot == 10
    assert neutral_concurrent is True


def test_no_overlap_contractor_gets_no_eot_and_no_note():
    events = [
        _event("Contractor delay", date(2026, 1, 1), 5, "CONTRACTOR"),
    ]
    eot, concurrent_employer, note = _classify_entitlement(
        events, 0, impact_days=5
    )
    assert eot == 0
    assert concurrent_employer is False
    assert note == ""


# ── _validate_events ──────────────────────────────────────────────────


def test_validate_events_skips_null_start_date_with_warning():
    events = [
        _event("Good", date(2026, 1, 1), 5),
        _event("No date", None, 5),
    ]
    valid, warnings = _validate_events(events)
    assert [e["name"] for e in valid] == ["Good"]
    assert len(warnings) == 1
    assert "No date" in warnings[0]
    assert "no start date" in warnings[0]


def test_validate_events_skips_non_positive_duration_with_warning():
    events = [
        _event("Zero duration", date(2026, 1, 1), 0),
        _event("Negative duration", date(2026, 1, 1), -3),
        _event("Good", date(2026, 1, 1), 5),
    ]
    valid, warnings = _validate_events(events)
    assert [e["name"] for e in valid] == ["Good"]
    assert len(warnings) == 2
    assert all("duration" in w for w in warnings)


def test_validate_events_all_valid_pass_through_unchanged_order():
    events = [
        _event("First", date(2026, 1, 1), 5),
        _event("Second", date(2026, 1, 5), 3),
    ]
    valid, warnings = _validate_events(events)
    assert valid == events
    assert warnings == []


def test_validate_events_empty_list():
    valid, warnings = _validate_events([])
    assert valid == []
    assert warnings == []
