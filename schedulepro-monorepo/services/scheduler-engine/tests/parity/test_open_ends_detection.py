"""Tests for open-end detection in the schedule-quality diagnostic.

Open ends are a *forward-looking* defect: an activity with no successor
inherits the project finish as its late finish, inflating its float and
absorbing delays. Completed work is pinned to its actuals (float 0) and
cannot absorb future delay, so it must NOT be flagged as an open end —
the same exclusion the float-distribution and critical-coverage stats
already apply. These tests pin that, and the natural-terminal and
has-successor exclusions, on the pure `_detect_open_ends` helper.
"""

from __future__ import annotations

from datetime import date

from app.services.schedule_quality_service import _detect_open_ends

_FINISH = date(2026, 3, 1)


def _act(act_id: str) -> dict:
    return {"id": act_id, "code": act_id, "name": f"Activity {act_id}"}


# A network with one terminal, two genuine open ends, one completed
# no-successor activity, and one properly-linked activity.
_ACTIVITIES = [_act(i) for i in ("TERM", "OPEN", "OPEN2", "DONE", "LINKED")]
_DEPS = [{"predecessorId": "LINKED", "successorId": "TERM"}]
_EF = {
    "TERM": _FINISH,
    "OPEN": date(2026, 1, 15),
    "OPEN2": date(2026, 2, 1),
    "DONE": date(2026, 1, 10),
    "LINKED": date(2026, 1, 20),
}
_TF = {"TERM": 0, "OPEN": 300, "OPEN2": 120, "DONE": 0, "LINKED": 50}


def test_flags_genuine_open_ends_only():
    open_ends = _detect_open_ends(
        _ACTIVITIES, _DEPS, {"DONE"}, _EF, _TF, _FINISH
    )
    ids = [o.id for o in open_ends]
    # Only the two unfinished, successor-less, non-terminal activities.
    assert ids == ["OPEN", "OPEN2"]  # sorted largest-float-first
    assert "DONE" not in ids  # completed → excluded (the fix)
    assert "TERM" not in ids  # natural terminal → excluded
    assert "LINKED" not in ids  # has a successor → excluded


def test_completed_activity_is_not_an_open_end():
    # The targeted regression: with DONE marked completed it must not be
    # flagged, even though it has no successor and is not the terminal.
    open_ends = _detect_open_ends(
        _ACTIVITIES, _DEPS, {"DONE"}, _EF, _TF, _FINISH
    )
    assert all(o.id != "DONE" for o in open_ends)


def test_without_completion_exclusion_done_would_leak_in():
    # Contrast: if DONE is NOT treated as completed, the old behaviour
    # surfaces it as a (false-positive) open end with 0 float. This proves
    # the completed-set exclusion is what removes it.
    open_ends = _detect_open_ends(
        _ACTIVITIES, _DEPS, set(), _EF, _TF, _FINISH
    )
    ids = [o.id for o in open_ends]
    assert "DONE" in ids
    # Still sorted largest-float-first; the 0-float DONE lands last.
    assert ids == ["OPEN", "OPEN2", "DONE"]


def test_sorted_largest_float_first():
    open_ends = _detect_open_ends(
        _ACTIVITIES, _DEPS, {"DONE"}, _EF, _TF, _FINISH
    )
    floats = [o.total_float_days for o in open_ends]
    assert floats == sorted(floats, reverse=True)
