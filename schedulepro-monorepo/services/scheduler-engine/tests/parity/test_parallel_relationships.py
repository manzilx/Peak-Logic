"""Parity tests for parallel relationships between the same two activities.

The in-memory engine built its network on a `nx.DiGraph`, which holds at
most ONE edge per ordered node pair. Every additional relationship
between the same predecessor and successor silently replaced the one
before it, so a network's schedule depended on the order the
dependencies happened to arrive in. Two shapes this broke:

  - The SS+FF "ladder" (start together, finish together), which is
    standard EPC logic for overlapping work fronts. Only the
    last-listed half survived.
  - Duplicate FS links with different lags, which importers produce
    routinely. The larger lag is the binding one; the engine kept
    whichever came last.

The graph is now a `nx.MultiDiGraph`, so both directions of the ladder
drive the forward pass, the backward pass and free float. As a
side-effect the cycle error can no longer be a bare sentence: it names
the activities in the loop, via the collapsed DiGraph view that
`simple_cycles` needs.

Pure-engine tests (no database). A 7-day working calendar makes
working-day arithmetic equal calendar-day arithmetic, so the expected
dates are exact. Inclusive-end convention: EF = ES + duration - 1.
"""

from __future__ import annotations

from datetime import date

import pytest

from app.services.inmemory_cpm import run_inmemory_cpm

_CAL7 = [{"id": "c", "workDays": 127, "isDefault": True, "exceptions": []}]
_START = date(2026, 1, 1)


def _act(act_id: str, duration: int, calendar_id: str = "c", **overrides) -> dict:
    base = {
        "id": act_id,
        "calendarId": calendar_id,
        "duration": duration,
        "actualStart": None,
        "actualFinish": None,
        "plannedStart": None,
        "constraintType": None,
        "constraintDate": None,
        "status": "NOT_STARTED",
        "percentComplete": None,
    }
    base.update(overrides)
    return base


def _dep(pred: str, succ: str, dep_type: str = "FS", lag: int = 0) -> dict:
    return {
        "predecessorId": pred,
        "successorId": succ,
        "type": dep_type,
        "lagDays": lag,
    }


def _maps(result) -> dict:
    """Every value the engine publishes, for order-independence checks."""
    return {
        "project_finish": result.project_finish,
        "early_start": result.early_start,
        "early_finish": result.early_finish,
        "late_start": result.late_start,
        "late_finish": result.late_finish,
        "total_float": result.total_float,
        "free_float": result.free_float,
        "is_critical": result.is_critical,
    }


# P is dur 10 / S is dur 5 ("succ shorter"), or P is dur 5 / S is dur 10
# ("succ longer"). Both are joined by SS+2 AND FF+2.
_LADDER_SHAPES = {
    "succ shorter": (10, 5),
    "succ longer": (5, 10),
}


@pytest.mark.parametrize("shape", sorted(_LADDER_SHAPES))
@pytest.mark.parametrize("order", ["SS first", "FF first"])
def test_ss_and_ff_ladder_both_honoured(shape, order):
    # Both halves of an SS+FF ladder must bind. On a DiGraph only the
    # last-listed one survived: for the "succ shorter" shape, listing
    # FF then SS left SS driving alone, giving S.EF 2026-01-07 and
    # S.TF 3 instead of the values below.
    dur_p, dur_s = _LADDER_SHAPES[shape]
    ss, ff = _dep("P", "S", "SS", 2), _dep("P", "S", "FF", 2)
    deps = [ss, ff] if order == "SS first" else [ff, ss]

    acts = [_act("P", dur_p), _act("S", dur_s)]
    r = run_inmemory_cpm(acts, deps, _CAL7, _START)
    assert not r.errors, f"CPM errors: {r.errors}"

    # Edge order must not change a single published value.
    flipped = run_inmemory_cpm(acts, list(reversed(deps)), _CAL7, _START)
    assert _maps(r) == _maps(flipped)

    if shape == "succ shorter":
        # P runs 01-01..01-10. SS+2 wants S to start 01-03; FF+2 wants it
        # to finish 01-12, which for a 5-day activity means starting
        # 01-08. The later start wins, and S ends on the project finish.
        assert r.early_start["S"] == date(2026, 1, 8)
        assert r.early_finish["S"] == date(2026, 1, 12)
        assert r.project_finish == date(2026, 1, 12)
        assert r.total_float["S"] == 0
        # P.LF comes back from S's LF through the FF+2 link (01-10), not
        # from the project finish, so P has no float either.
        assert r.total_float["P"] == 0
        assert r.free_float["P"] == 0
    else:
        # P runs 01-01..01-05. SS+2 wants S to start 01-03; FF+2 only
        # requires a finish on 01-07, which a 10-day activity beats
        # comfortably, so SS drives and S runs 01-03..01-12.
        assert r.early_start["S"] == date(2026, 1, 3)
        assert r.early_finish["S"] == date(2026, 1, 12)
        assert r.project_finish == date(2026, 1, 12)
        assert r.total_float["S"] == 0
        # FF+2 alone would bound P's late finish at 01-10, but SS+2 pulls
        # its late start back to 01-01, and under contiguous scheduling
        # LF is re-derived from that tightened LS: LF = min(FF bound,
        # LS + dur - 1) = min(01-10, 01-05) = 01-05.
        assert r.early_finish["S"] >= date(2026, 1, 7)  # FF+2 from P.EF 01-05
        assert r.total_float["P"] == 0
        assert r.late_start["P"] == date(2026, 1, 1)
        assert r.late_finish["P"] == date(2026, 1, 5)
        # 7-day calendar: working-day offset equals calendar-day offset.
        assert (r.late_finish["P"] - r.late_start["P"]).days == dur_p - 1
        assert r.late_finish["P"] <= date(2026, 1, 10)
        assert r.free_float["P"] == 0


@pytest.mark.parametrize("order", ["lag 0 first", "lag 3 first"])
def test_duplicate_fs_max_lag_wins(order):
    # Two FS links between the same pair: the longer lag is the binding
    # one in both directions. P finishes 01-05, so FS+0 would start S on
    # 01-06 and FS+3 on 01-09 — the latter wins, and the backward pass
    # inverts the same link to hold P's late finish at 01-05.
    fs0, fs3 = _dep("P", "S", "FS", 0), _dep("P", "S", "FS", 3)
    deps = [fs0, fs3] if order == "lag 0 first" else [fs3, fs0]

    r = run_inmemory_cpm(
        [_act("P", 5), _act("S", 3)], deps, _CAL7, _START
    )
    assert not r.errors, f"CPM errors: {r.errors}"
    assert r.early_start["S"] == date(2026, 1, 9)
    assert r.early_finish["S"] == date(2026, 1, 11)
    assert r.total_float["P"] == 0
    assert r.free_float["P"] == 0
    assert r.late_finish["P"] == date(2026, 1, 5)


def test_cycle_error_lists_activity_codes():
    # A cycle still fails the run, but the message now names the loop by
    # activity code. simple_cycles may start the rotation at either node,
    # so assert the prefix, both codes and the arrow separator rather
    # than one exact string.
    r = run_inmemory_cpm(
        [_act("a", 3, code="A-100"), _act("b", 3, code="B-200")],
        [_dep("a", "b"), _dep("b", "a")],
        _CAL7,
        _START,
    )
    assert len(r.errors) == 1
    message = r.errors[0]
    assert message.startswith("Circular dependencies detected: ")
    assert "A-100" in message
    assert "B-200" in message
    assert " -> " in message
    assert message in (
        "Circular dependencies detected: A-100 -> B-200",
        "Circular dependencies detected: B-200 -> A-100",
    )
