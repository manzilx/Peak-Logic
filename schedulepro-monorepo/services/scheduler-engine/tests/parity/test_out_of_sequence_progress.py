"""Parity tests for links into work that is already finished.

Out-of-sequence progress — a successor that started or completed before
its predecessor did — is the norm on a live job, not an exception. The
backward pass used to invert those links anyway: it read the late start
of a COMPLETE activity (which is its actual start, in the past), walked
one day further back, and handed the result to a predecessor that
hasn't begun. The predecessor came out with a late finish before the
project start and double-digit NEGATIVE float, which reads in the UI as
"this activity is already 5 days behind" on work nobody has touched.

A link may only be inverted when the successor actually derived its
early dates from its predecessors in the forward pass (D7). Links into
COMPLETE activities, into fully progressed ones, and into legacy-pinned
in-progress ones (actualStart with no data date) are dead logic and are
skipped. The predecessor then floats against the project finish, which
is the honest answer: its successor is done, so nothing downstream is
waiting on it.

Pure-engine tests (no database). 7-day calendar so working-day
arithmetic equals calendar-day arithmetic; inclusive-end convention
(EF = ES + duration - 1).
"""

from __future__ import annotations

from datetime import date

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


def test_completed_successor_does_not_drag_predecessor_late_dates():
    # S finished 01-03, before P (which hasn't started) could possibly
    # feed it. G, a 20-day parallel activity, carries the project to
    # 01-20, so P's real float is the 15 days between its own finish on
    # 01-05 and the project finish.
    #
    # Inverting the dead P -> S link instead pinned P's late finish to the
    # day before S's actual start (2025-12-31), giving TF -5 and marking
    # unstarted work as critical-and-late.
    r = run_inmemory_cpm(
        [
            _act("P", 5),
            _act(
                "S",
                3,
                actualStart=date(2026, 1, 1),
                actualFinish=date(2026, 1, 3),
                status="COMPLETE",
            ),
            _act("G", 20),
        ],
        [_dep("P", "S")],
        _CAL7,
        _START,
        None,
    )
    assert not r.errors, f"CPM errors: {r.errors}"
    assert r.early_start["P"] == date(2026, 1, 1)
    assert r.early_finish["P"] == date(2026, 1, 5)
    assert r.project_finish == date(2026, 1, 20)

    assert r.late_finish["P"] == date(2026, 1, 20)
    assert r.late_start["P"] == date(2026, 1, 16)
    assert r.total_float["P"] == 15
    assert r.is_critical["P"] is False
    # No live successor to protect, so free float falls back to total.
    assert r.free_float["P"] == 15

    assert r.total_float["S"] == 0
    assert r.free_float["S"] == 0


def test_legacy_pinned_inprogress_successor_is_skipped():
    # Same shape, but S is IN_PROGRESS with no data date — the legacy pin,
    # where the engine spreads the FULL original duration from actualStart
    # and treats the result as immovable. That makes S's dates actuals too,
    # so the P -> S link is just as dead.
    #
    # It used to be inverted against S's derived late start (01-18),
    # capping P's late finish at 01-17 and reporting TF 12 instead of 15.
    r = run_inmemory_cpm(
        [
            _act("P", 5),
            _act(
                "S",
                3,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
            ),
            _act("G", 20),
        ],
        [_dep("P", "S")],
        _CAL7,
        _START,
        None,
    )
    assert not r.errors, f"CPM errors: {r.errors}"
    assert r.early_start["S"] == date(2026, 1, 1)
    assert r.early_finish["S"] == date(2026, 1, 3)
    assert r.total_float["P"] == 15


def test_fully_progressed_successor_with_data_date_is_skipped():
    # S is 100% progressed but not marked COMPLETE, so with a data date it
    # finished the day BEFORE the data date (01-09) and has no remaining
    # work — immovable, and its incoming link is dead. P and G are
    # floored to the data date
    # (D5), so P runs 01-10..01-14 against a project finish of 01-29.
    r = run_inmemory_cpm(
        [
            _act("P", 5),
            _act(
                "S",
                3,
                actualStart=date(2026, 1, 1),
                status="IN_PROGRESS",
                percentComplete=100,
            ),
            _act("G", 20),
        ],
        [_dep("P", "S")],
        _CAL7,
        _START,
        date(2026, 1, 10),
    )
    assert not r.errors, f"CPM errors: {r.errors}"
    assert r.early_start["P"] == date(2026, 1, 10)
    assert r.early_finish["P"] == date(2026, 1, 14)
    assert r.early_start["G"] == date(2026, 1, 10)
    assert r.early_finish["G"] == date(2026, 1, 29)
    assert r.project_finish == date(2026, 1, 29)

    assert r.late_finish["P"] == date(2026, 1, 29)
    assert r.total_float["P"] == 15

    assert r.total_float["S"] == 0
    assert r.late_finish["S"] == date(2026, 1, 9)
