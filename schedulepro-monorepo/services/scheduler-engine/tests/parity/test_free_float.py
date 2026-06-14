"""Free-float parity tests for the in-memory CPM engine.

These lock in dependency-type-aware free-float computation in
`run_inmemory_cpm`. Before the fix, free float only looked at the
minimum successor early-start and subtracted a hardcoded 1 day,
ignoring the dependency type and lag — so SS/FF/SF chains and any
lagged link reported wrong free float. The corrected logic mirrors
`postgres_cpm_service` (the authoritative DB engine), so the inline
preview and the committed schedule now agree on FF.

Pure-engine tests: they call `run_inmemory_cpm` directly with dict
inputs and need no database, so they are independent of the
sqlalchemy-backed parity fixtures.

A 7-day working calendar (workDays bitmask 127 = all days) is used so
that working-day arithmetic equals calendar-day arithmetic, making the
expected values exact and calendar-independent. Dates use the engine's
inclusive-end convention: EF = ES + duration - 1.
"""

from __future__ import annotations

from datetime import date

from app.services.inmemory_cpm import run_inmemory_cpm

_CAL = [{"id": "c", "workDays": 127, "isDefault": True, "exceptions": []}]
_START = date(2026, 1, 1)


def _act(act_id: str, duration: int) -> dict:
    return {
        "id": act_id,
        "calendarId": "c",
        "duration": duration,
        "actualStart": None,
        "actualFinish": None,
        "plannedStart": None,
        "constraintType": None,
        "constraintDate": None,
        "status": "NOT_STARTED",
    }


def _dep(pred: str, succ: str, dep_type: str, lag: int) -> dict:
    return {
        "predecessorId": pred,
        "successorId": succ,
        "type": dep_type,
        "lagDays": lag,
    }


def _ff(activities, dependencies):
    result = run_inmemory_cpm(activities, dependencies, _CAL, _START)
    assert not result.errors, f"CPM errors: {result.errors}"
    return result.free_float


def test_fs_lag_free_float():
    # A -> B FS+3, and M(dur 10) -> B FS+0 drives B's start to day 10.
    # A can slip 5 days before its FS+3 link would push B.
    ff = _ff(
        [_act("A", 2), _act("M", 10), _act("B", 3)],
        [_dep("A", "B", "FS", 3), _dep("M", "B", "FS", 0)],
    )
    assert ff["A"] == 5


def test_ss_lag_free_float():
    # A -> B SS+5, and M(dur 10) -> B FS+0 drives B's start to day 10.
    # A can slip 5 days before its SS+5 link would push B.
    # The old FS-only formula reported 8 here.
    ff = _ff(
        [_act("A", 2), _act("M", 10), _act("B", 3), _act("END", 0)],
        [
            _dep("A", "B", "SS", 5),
            _dep("M", "B", "FS", 0),
            _dep("B", "END", "FS", 0),
        ],
    )
    assert ff["A"] == 5


def test_ff_lag_free_float():
    # A -> B FF+2; B is driven to finish at day 10 by its own FS chain.
    # A (EF day 4) can slip 4 days before pushing B's finish.
    # The old FS-only formula reported 0 here.
    ff = _ff(
        [_act("S", 0), _act("A", 4), _act("B", 10)],
        [
            _dep("S", "A", "FS", 0),
            _dep("S", "B", "FS", 0),
            _dep("A", "B", "FF", 2),
        ],
    )
    assert ff["A"] == 4


def test_sf_lag_free_float():
    # A -> B SF+8; B finishes at day 9 (inclusive end, dur 10 from day 0).
    # SF slack = days_between(ES_A, EF_B) - lag = 9 - 8 = 1.
    ff = _ff(
        [_act("S", 0), _act("A", 3), _act("B", 10)],
        [
            _dep("S", "A", "FS", 0),
            _dep("S", "B", "FS", 0),
            _dep("A", "B", "SF", 8),
        ],
    )
    assert ff["A"] == 1


def test_linear_fs_chain_no_regression():
    # Plain FS chain: every activity drives its successor directly, so
    # free float is 0 throughout. Guards the common case.
    ff = _ff(
        [_act("X", 5), _act("Y", 3), _act("Z", 2)],
        [_dep("X", "Y", "FS", 0), _dep("Y", "Z", "FS", 0)],
    )
    assert ff["X"] == 0
    assert ff["Y"] == 0
    assert ff["Z"] == 0
