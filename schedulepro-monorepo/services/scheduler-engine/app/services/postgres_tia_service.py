"""SCL Protocol Time Impact Analysis (TIA) for Postgres-backed projects.

Implements the Society of Construction Law Delay and Disruption Protocol
"Time Impact Analysis" methodology:

1. Take a baseline/current CPM schedule
2. For each delay event (chronologically ordered):
   a. Insert the delay into the network (extend duration / delay start)
   b. Re-run CPM on the impacted schedule
   c. Compare project finish before vs after → that delta is the delay's impact
   d. Attribute the impact to employer/contractor/neutral per Malmaison rules
3. Produce a waterfall of cumulative delays and net EOT entitlement

Malmaison approach for concurrent delays:
- If an employer delay runs concurrently with a contractor delay, the
  contractor is not penalised and the employer delay is still counted
  for EOT purposes (dominant cause applies to employer delays).
"""

from __future__ import annotations

import logging
import math
import os
from copy import deepcopy
from datetime import date
from typing import Dict, List, Optional, Set

logger = logging.getLogger(__name__)

from sqlalchemy.orm import Session

from app.adapters.postgres_runtime import postgres_session_factory
from app.adapters.postgres_models import (
    Baseline,
    BaselineActivity,
    DelayEvent,
    DelayEventActivity,
)
from app.schemas.tia import (
    ActivityDates,
    ActivityImpact,
    ActivityShift,
    DelayImpactResponse,
    RunTiaRequest,
    RunTiaResponse,
    WaterfallStep,
)
from app.services.inmemory_cpm import run_inmemory_cpm
# The loader now lives in `project_loader` so the CPM run, the TIA and the
# schedule-quality diagnostics all read the schedule the same way. Re-exported
# under its old private name for the callers already importing it from here.
from app.services.project_loader import (
    START_FLOOR_CONSTRAINTS,
    load_project_data as _load_project_data,
    start_not_before_for_constraint,
)


CURRENT_SCHEDULE_SENTINEL = "__CURRENT__"

# Master switch for the DB-float "anchoring" heuristics — the blocks that
# override the in-memory CPM's float/criticality with P6's stored values,
# derive impact from a DB-anchored residual instead of the CPM finish
# delta, and project the finish push onto DB-critical activities the CPM
# left alone. Default OFF: the CPM underneath is correct now, so the
# anchoring blocks distort the result instead of compensating for a
# divergence that is no longer there. All four gated blocks are kept so
# the legacy numbers stay reproducible for one comparison — set
# TIA_DB_FLOAT_ANCHOR=1 to get them back.
# Two known properties of the legacy mode, left as-is because these
# blocks exist to reproduce the old numbers, not to be fixed:
#   1. The first block's `int(db_tf) <= 0` test flips completed work back
#      to critical, because the engine now persists TF=0 /
#      is_critical=False for completed activities.
#   2. The projection block skips an activity when the CPM already moved
#      it, testing `p_es != b_es` on `early_start`. For an IN_PROGRESS
#      activity `early_start` is the immovable actual start, so those are
#      always equal and the projection ALWAYS fires on DB-critical
#      in-progress rows — fabricating a historic start later than the one
#      actually recorded. It also leaves the bar and the "+Nd" label
#      derived from different schedules, because `_activity_shifts` reads
#      the remaining start while `_activity_dates` reads the projected
#      `early_start`.
TIA_DB_FLOAT_ANCHOR: bool = os.environ.get(
    "TIA_DB_FLOAT_ANCHOR", "0"
).lower() not in ("0", "false", "off")


def _load_baseline_activities(
    session: Session,
    project_id: str,
    baseline_id: Optional[str] = None,
) -> Optional[dict]:
    """Load activities from a baseline, or return None to use the current schedule.

    - ``baseline_id = None``       → legacy behaviour: try ORIGINAL baseline,
                                     fall back to current if no ORIGINAL exists.
    - ``baseline_id = "__CURRENT__"`` → skip any baseline overlay; run TIA against
                                     the live updated schedule (SCL Protocol
                                     §14.4 contemporaneous TIA).
    - ``baseline_id = <specific>`` → use that baseline snapshot as the base
                                     schedule (useful for windows-style
                                     retrospective analysis).

    Returns a dict mapping activityId → baseline snapshot data, or None when
    no baseline should be overlaid.
    """
    if baseline_id == CURRENT_SCHEDULE_SENTINEL:
        return None

    if baseline_id:
        # An explicit selection never falls back to the current schedule:
        # a missing or empty baseline is an error, not a silent swap.
        bl = (
            session.query(Baseline)
            .filter(Baseline.id == baseline_id, Baseline.projectId == project_id)
            .first()
        )
        if not bl:
            raise ValueError(f"Baseline {baseline_id} not found for project {project_id}")
    else:
        # Legacy default: Find the ORIGINAL baseline (BL-0) for this project
        bl = (
            session.query(Baseline)
            .filter(
                Baseline.projectId == project_id,
                Baseline.baselineType == "ORIGINAL",
            )
            .order_by(Baseline.createdAt.asc(), Baseline.id)
            .first()
        )

    if not bl:
        return None

    bl_activities = (
        session.query(BaselineActivity)
        .filter(BaselineActivity.baselineId == bl.id)
        .all()
    )

    if not bl_activities:
        if baseline_id:
            raise ValueError(f"Baseline {baseline_id} has no baseline activities")
        return None

    return {
        ba.activityId: {
            "plannedStart": ba.plannedStart,
            "plannedFinish": ba.plannedFinish,
            "duration": ba.duration or 0,
            "totalFloat": ba.totalFloat,
            "isCritical": ba.isCritical or False,
        }
        for ba in bl_activities
    }


def _load_delay_events(
    session: Session,
    project_id: str,
    delay_event_ids: Optional[List[str]] = None,
) -> List[dict]:
    """Load delay events with their affected activities, sorted chronologically."""
    query = (
        session.query(DelayEvent)
        .filter(DelayEvent.projectId == project_id)
    )
    if delay_event_ids:
        query = query.filter(DelayEvent.id.in_(delay_event_ids))

    events_orm = query.order_by(DelayEvent.startDate.asc(), DelayEvent.id).all()
    if delay_event_ids and set(delay_event_ids) != {ev.id for ev in events_orm}:
        raise ValueError("One or more delay events do not belong to this project")

    events = []
    for ev in events_orm:
        affected_acts = (
            session.query(DelayEventActivity)
            .filter(DelayEventActivity.delayEventId == ev.id)
            .all()
        )
        events.append({
            "id": ev.id,
            "name": ev.name,
            "description": ev.description or "",
            "delayType": (ev.delayType or "DURATION_EXTENSION").upper(),
            "responsibility": (ev.responsibility or "EMPLOYER").upper(),
            "category": (ev.category or "OTHER").upper(),
            "startDate": ev.startDate,
            "durationDays": ev.durationDays or 0,
            "status": (ev.status or "DRAFT").upper(),
            "affectedActivityIds": [a.activityId for a in affected_acts],
        })

    return events


def _chain_roots(
    affected_ids: Set[str], dependencies: List[dict]
) -> Set[str]:
    """Return the activities in `affected_ids` that have NO transitive
    predecessor also in `affected_ids`.

    Used by the added-activity model so we attach the synthetic
    blocker only to the "leading edge" of each affected chain. Downstream
    affected activities propagate through their existing dependencies.
    Parallel chains each get their own anchor.

    Implementation: BFS upstream from each affected node, stop at the
    first hit inside `affected_ids`. Caches the predecessor adjacency
    to keep this linear in the dependency count.
    """
    if len(affected_ids) <= 1:
        return set(affected_ids)

    # Predecessor adjacency: succ_id -> {pred_ids}
    pred_of: Dict[str, Set[str]] = {}
    for d in dependencies:
        s = d.get("successorId")
        p = d.get("predecessorId")
        if s and p:
            pred_of.setdefault(s, set()).add(p)

    def has_affected_ancestor(start: str) -> bool:
        # BFS so we can short-circuit on the first hit. `start` itself
        # is not considered (the caller already knows it's in
        # `affected_ids` — we want to know about its ANCESTORS).
        stack = list(pred_of.get(start, ()))
        seen: Set[str] = set()
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            if cur in affected_ids:
                return True
            stack.extend(pred_of.get(cur, ()))
        return False

    return {aid for aid in affected_ids if not has_affected_ancestor(aid)}


def _movable_start(cpm, aid: str) -> Optional[date]:
    """The start a delay can actually move.

    For in-progress work under a data date the early start is the historic
    actualStart and never moves; the remaining-work start is what a delay
    shifts. Comparing early starts there measures nothing.
    """
    if cpm is None:
        return None
    return cpm.early_remaining_start.get(aid) or cpm.early_start.get(aid)


def _completed_days(act: dict) -> int:
    """Working days already done on ``act``: floor(duration × percentComplete).

    percentComplete is normalised the same way inmemory_cpm reads it —
    None is 0, a value above 1 is a percentage, and it is clamped to 0..1.
    """
    dur = act.get("duration", 0) or 0
    pct = act.get("percentComplete")
    if pct is None:
        pct = 0.0
    try:
        pct_f = float(pct)
    except (TypeError, ValueError):
        pct_f = 0.0
    if pct_f > 1.0:
        pct_f = pct_f / 100.0
    pct_f = max(0.0, min(1.0, pct_f))
    return math.floor(dur * pct_f + 1e-9)


def _normalise_inline_events(
    inline: list, data: dict
) -> tuple[List[dict], List[str]]:
    """Turn request inline events into ``_load_delay_events``-shaped dicts.

    Each gets ``id = "__INLINE_<i>"`` (its request index) and
    ``"inline": True``. Events naming an activity the project doesn't have,
    and DURATION_CHANGE what-ifs the schedule can't take, are skipped with
    a named warning — the same way ``_validate_events`` reports skips.
    """
    acts_by_id = {a["id"]: a for a in data["activities"]}
    events: List[dict] = []
    warnings: List[str] = []
    for i, ev in enumerate(inline):
        affected = list(dict.fromkeys(ev.affected_activity_ids))
        missing = [aid for aid in affected if aid not in acts_by_id]
        if missing:
            warnings.append(
                f'Delay event "{ev.name}" was skipped — affected activity '
                f'{", ".join(missing)} is not in this project.'
            )
            continue

        out = {
            "id": f"__INLINE_{i}",
            "name": ev.name,
            "description": ev.description or "",
            "delayType": ev.delay_type.upper(),
            "responsibility": (ev.responsibility or "EMPLOYER").upper(),
            "category": (ev.category or "OTHER").upper(),
            "startDate": ev.start_date,
            "durationDays": ev.duration_days or 0,
            "status": "DRAFT",
            "affectedActivityIds": affected,
            "inline": True,
        }

        if out["delayType"] == "DURATION_CHANGE":
            act = acts_by_id[affected[0]]
            code = act.get("code") or act["id"]
            current = act.get("duration", 0) or 0
            in_progress = bool(act.get("actualStart")) and not act.get("actualFinish")
            if act.get("actualFinish") or (act.get("status") or "").upper() == "COMPLETE":
                warnings.append(
                    f'Duration change "{ev.name}" was skipped — {code} is '
                    "already complete."
                )
                continue
            if current == 0:
                warnings.append(
                    f'Duration change "{ev.name}" was skipped — {code} is a '
                    "milestone (0d duration)."
                )
                continue
            done = _completed_days(act)
            if in_progress and ev.new_duration <= done:
                warnings.append(
                    f'Duration change "{ev.name}" was skipped — {code} has '
                    f"{done}d already completed, so the new duration must be "
                    f"greater than {done}d."
                )
                continue
            start = data["cpm_data_date"] or data["project_start"]
            if start is None:
                warnings.append(
                    f'Duration change "{ev.name}" was skipped — the project '
                    "has no data date or start date."
                )
                continue
            out["newDuration"] = ev.new_duration
            out["durationDays"] = ev.new_duration - current
            out["startDate"] = start

        events.append(out)
    return events, warnings


def _apply_delay_to_activities(
    activities: List[dict],
    dependencies: List[dict],
    delay_event: dict,
    cal_cache,
    cpm_result=None,
) -> None:
    """Apply a single delay event to the schedule (mutates activities & dependencies in place).

    Delay types:
    - DURATION_EXTENSION: If exactly one activity is affected, add durationDays
      to its duration (that activity genuinely takes longer). If multiple
      activities are affected, the event represents a single physical delay
      that blocks them all — handled as a SUSPENSION so the impact doesn't
      multiply across serial activities on the critical path.
    - LATE_START: Push each affected activity's start forward by durationDays
      from its current CPM early start (site access restriction, permit delay, etc.)
    - SUSPENSION: Attach the delay window (see `_suspension_window`) to every
      affected activity as a suspension. The CPM treats those dates as
      non-working for that activity's own work: work pauses inside the
      window and resumes after it, without multiplying the delay across
      serial activities. No activity or dependency is added.
    - ADDED_ACTIVITY: Insert a synthetic predecessor activity that blocks the
      affected chain roots for the added work's duration.
    """
    affected_ids = set(delay_event["affectedActivityIds"])
    delay_type = delay_event["delayType"]
    delay_days = delay_event["durationDays"]
    delay_start = delay_event["startDate"]
    if isinstance(delay_start, str):
        delay_start = date.fromisoformat(delay_start)

    # A DURATION_EXTENSION affecting more than one activity is physically one
    # delay event blocking several activities, not an independent duration
    # increase on each. Handle it via the SUSPENSION model so the impact is a
    # single delay_days shift instead of N × delay_days when the affected
    # activities are serial on the critical path.
    if _uses_window_model(delay_event):
        delay_type = "SUSPENSION"

    # NOTE: We deliberately do NOT collapse multi-activity LATE_START into
    # SUSPENSION. The SUSPENSION model only pushes activities whose work
    # overlaps the delay window — activities planned to start AFTER the
    # window ends are unchanged. For an EOT claim
    # like "Client Suspension of Work" the user's mental model is "every
    # affected activity slips by delay_days", which is exactly what
    # per-activity LATE_START does (each activity's startNotBefore pushed
    # by delay_days from its OWN current_start). Forcing SUSPENSION
    # here previously regressed real claim outputs from ~150d EOT to 0d.

    if delay_type == "DURATION_EXTENSION":
        # Exactly one activity affected — it genuinely takes longer
        for act in activities:
            if act["id"] in affected_ids:
                dur = act.get("duration", 0) or 0
                done = _completed_days(act)
                act["duration"] = dur + delay_days
                if act.get("actualStart") and not act.get("actualFinish"):
                    # The CPM re-applies percentComplete to the NEW total,
                    # which would count part of the extension as already
                    # done (a 10d extension on 50%-done work moved the
                    # finish 5d). Keep the completed days fixed instead, so
                    # remaining grows by exactly the extension.
                    if dur + delay_days > 0:
                        act["percentComplete"] = done / (dur + delay_days)

    elif delay_type == "SUSPENSION":
        # Work stops for the window and resumes after it: every affected
        # activity loses the window's dates from its own working time. The
        # CPM unions overlapping windows, so a repeated day is lost once.
        if delay_days > 0:
            window = _suspension_window(delay_event, cal_cache)
            for act in activities:
                if act["id"] in affected_ids:
                    act.setdefault("suspensions", []).append(window)

    elif delay_type == "ADDED_ACTIVITY":
        # Insert a synthetic predecessor that all affected activities must wait for.
        # This models "no work can proceed until the added work is done"
        # without inflating each activity's duration individually.
        synth_id = f"__DELAY_{delay_event['id']}"

        # Use the calendar of the first affected activity
        cal_id = None
        for act in activities:
            if act["id"] in affected_ids:
                cal_id = act.get("calendarId")
                break

        activities.append({
            "id": synth_id,
            "code": f"DELAY-{delay_event['name'][:20]}",
            "name": delay_event["name"],
            "calendarId": cal_id,
            "duration": delay_days,
            "actualStart": None,
            "actualFinish": None,
            "plannedStart": delay_start,
            "startNotBefore": delay_start,
            "plannedFinish": None,
            "earlyStart": None,
            "earlyFinish": None,
            "totalFloat": None,
            "isCritical": False,
            "status": "NOT_STARTED",
            "constraintType": None,
            "constraintDate": None,
        })

        # ── Single-anchor model (Option B) ──
        # Previously we attached the synthetic predecessor (FS+0) to EVERY
        # affected activity. That gave each one TWO upstream constraints:
        # (1) the synthetic blocker, (2) its original chain predecessor.
        # The result was an internally consistent but visually misleading
        # Gantt where serial activities on the SAME critical chain showed
        # *decreasing* shifts (100, 96, 90, 85, ...) — the chain
        # propagation worked, but each downstream activity's "shift from
        # ITS pre-state" depended on the gap between its own pre-ES and
        # the suspension-end date. Headline EOT was right but the
        # row-by-row numbers were a UX disaster.
        #
        # Fix: only attach the synthetic predecessor to "chain roots" —
        # affected activities that have NO transitive predecessor inside
        # the affected set. Downstream affected activities are pushed by
        # their own pre-existing chain predecessor (same physical delay,
        # same impact). Net effect on the project finish is identical;
        # per-activity shifts come out uniform on a single chain, and
        # parallel chains each get their own anchor.
        roots = _chain_roots(affected_ids, dependencies)

        # Add FS dependencies: synthetic → each chain-root affected activity
        for aid in roots:
            dependencies.append({
                "id": f"__DEP_{synth_id}_{aid}",
                "predecessorId": synth_id,
                "successorId": aid,
                "type": "FS",
                "lagDays": 0,
            })

    elif delay_type == "LATE_START":
        # Push the activity's start forward by delay_days from its current
        # CPM early start.  This models a restriction that prevents the
        # activity from progressing for delay_days working days.
        for act in activities:
            if act["id"] not in affected_ids:
                continue

            cid = act.get("calendarId")

            # Determine current start from CPM result, then raw fields
            current_start = _movable_start(cpm_result, act["id"])
            if current_start is None:
                current_start = act.get("plannedStart") or act.get("earlyStart")
            if current_start and isinstance(current_start, str):
                current_start = date.fromisoformat(current_start)

            if current_start:
                new_start = cal_cache.add_days(current_start, delay_days, cid)
                act["startNotBefore"] = new_start
            else:
                new_start = cal_cache.add_days(delay_start, delay_days, cid)
                act["startNotBefore"] = new_start

    elif delay_type == "DURATION_CHANGE":
        # Inline what-if: the activity's total duration becomes newDuration.
        # Completed days are facts — they stay fixed and the new duration
        # is the new TOTAL (20d at 50% changed to 15d leaves 5d remaining).
        new_duration = delay_event["newDuration"]
        for act in activities:
            if act["id"] not in affected_ids:
                continue
            done = _completed_days(act)
            if act.get("actualStart") and not act.get("actualFinish"):
                act["percentComplete"] = done / new_duration
            act["duration"] = new_duration


def _event_span(
    ev: dict, cal_cache=None, cal_id: Optional[str] = None
) -> tuple[int, int]:
    """Half-open ``[start, end)`` ordinal span of a delay event.

    Without a calendar cache the end is plain calendar-day arithmetic
    (start + durationDays), which is what concurrency detection has
    always used. With one, the duration is walked in WORKING days — a
    2d delay starting on a Friday runs to Tuesday, not Sunday — so two
    events separated by a weekend are correctly seen as concurrent.
    """
    start = ev["startDate"]
    if isinstance(start, str):
        start = date.fromisoformat(start)
    duration = ev["durationDays"]
    if cal_cache is not None:
        # A delay beginning on a weekend or holiday starts consuming its
        # duration on the next working day.
        start = cal_cache.next_working(start, cal_id)
        return start.toordinal(), cal_cache.add_days(start, duration, cal_id).toordinal()
    return start.toordinal(), start.toordinal() + duration


def _uses_window_model(event: dict) -> bool:
    """Whether ``event`` is modelled as a suspension window.

    SUSPENSION, and a DURATION_EXTENSION on more than one distinct
    activity (one physical delay blocking them all), pause the affected
    work for a window of dates. Every other type keeps its own model.
    """
    delay_type = event.get("delayType")
    if delay_type == "SUSPENSION":
        return True
    return (
        delay_type == "DURATION_EXTENSION"
        and len(set(event.get("affectedActivityIds") or ())) > 1
    )


def _suspension_window(event: dict, cal_cache) -> tuple[date, date]:
    """Inclusive ``(start, end)`` calendar dates a window-model event suspends.

    ``durationDays`` is working days of the project DEFAULT calendar, the
    same span concurrency detection uses. The window opens on the event's
    own start date (a weekend there is non-working anyway) and closes on
    the last default-calendar working day of the span.
    """
    start = event["startDate"]
    if isinstance(start, str):
        start = date.fromisoformat(start)
    _, end_ord = _event_span(event, cal_cache, None)
    return start, cal_cache.add_days(date.fromordinal(end_ord), -1, None)


def _activity_movement(pre_cpm, post_cpm, aid: str, cal_cache, cal_id) -> int:
    """Signed working days ``aid`` moved, without counting one shift twice.

    Both endpoints are compared — the movable start and the early finish —
    because a suspension can hold the start and push only the finish. The
    shift is counted in the activity's BASE calendar. The largest positive
    shift wins; with none, the most negative (0 when nothing moved).
    """
    endpoints = (
        (_movable_start(pre_cpm, aid), _movable_start(post_cpm, aid)),
        (pre_cpm.early_finish.get(aid), post_cpm.early_finish.get(aid)),
    )
    shifts = []
    for before, after in endpoints:
        if before is None or after is None or before == after:
            continue
        shifts.append(cal_cache.signed_days(before, after, cal_id))
    return max(shifts) if any(shift > 0 for shift in shifts) else min(shifts, default=0)


def _detect_concurrency(
    events: List[dict], current_idx: int, cal_cache=None, cal_id: Optional[str] = None
) -> List[str]:
    """Find delay events that overlap in time with the current one (Malmaison)."""
    c_start_ord, c_end_ord = _event_span(events[current_idx], cal_cache, cal_id)

    concurrent = []
    for i, ev in enumerate(events):
        if i == current_idx:
            continue
        ev_start_ord, ev_end_ord = _event_span(ev, cal_cache, cal_id)

        # Check overlap
        if ev_start_ord < c_end_ord and ev_end_ord > c_start_ord:
            concurrent.append(ev["name"])

    return concurrent


def _validate_events(events: List[dict]) -> tuple[List[dict], List[str]]:
    """Filter out delay events the TIA can't model, with user-visible reasons.

    Before this guard, an event with a NULL start date crashed the whole
    run: `_detect_concurrency` calls `.toordinal()` on the date, the
    AttributeError bubbled into the broad handler, and the user got a
    bare `status="failed"` with no hint which event was broken.
    Non-positive durations were similarly undefined. Skipped events are
    reported in RunTiaResponse.warnings so nothing disappears silently.

    REJECTED events are dropped for a different reason: the run loads
    every event on the project, so an event the team explicitly threw
    out still inflated the EOT. DRAFT and APPROVED events both stay —
    a TIA on drafts is the point of running one.
    """
    valid: List[dict] = []
    warnings: List[str] = []
    for ev in events:
        if (ev.get("status") or "").upper() == "REJECTED":
            warnings.append(
                f'Delay event "{ev["name"]}" was skipped — its status is '
                "REJECTED."
            )
        elif ev.get("startDate") is None:
            warnings.append(
                f'Delay event "{ev["name"]}" was skipped — it has no start date. '
                "Set a start date to include it in the analysis."
            )
        elif ev.get("delayType") == "DURATION_CHANGE":
            # A what-if's durationDays is the signed duration delta, so a
            # shortening (≤ 0) is legitimate.
            valid.append(ev)
        elif (ev.get("durationDays") or 0) <= 0:
            warnings.append(
                f'Delay event "{ev["name"]}" was skipped — its duration is '
                f'{ev.get("durationDays") or 0}d (must be greater than 0).'
            )
        else:
            valid.append(ev)
    return valid, warnings


def _classify_entitlement(
    events: List[dict],
    current_idx: int,
    impact_days: int,
    cal_cache=None,
    cal_id: Optional[str] = None,
) -> tuple[int, bool, str]:
    """EOT entitlement + Malmaison concurrency classification for one event.

    Pure extraction of the inline block previously in run_tia_postgres —
    no logic change — so concurrency scenarios can be unit-tested without
    a database. Returns (eot_entitled, concurrent_employer,
    concurrency_note). The responsibility totals stay accumulated by the
    caller.
    """
    event = events[current_idx]
    resp = event["responsibility"]
    concurrent = _detect_concurrency(events, current_idx, cal_cache, cal_id)

    # EOT entitlement per SCL Protocol.
    if resp == "EMPLOYER":
        # Employer delay → contractor gets EOT for the full impact.
        eot_entitled = impact_days
    elif resp == "CONTRACTOR":
        # Contractor delay → no EOT. Under Malmaison, a concurrent
        # employer delay shields the contractor from LDs (note below)
        # but never creates entitlement.
        eot_entitled = 0
    else:  # NEUTRAL
        # Neutral/force majeure — EOT per contract terms.
        eot_entitled = impact_days

    # Concurrent employer delay check (Malmaison dominant cause). Same
    # half-open [start, end) overlap rule as _detect_concurrency, so it
    # shares the span helper rather than repeating the arithmetic.
    concurrent_employer = False
    ev_start_ord, ev_end_ord = _event_span(event, cal_cache, cal_id)
    for ci, cev in enumerate(events):
        if ci != current_idx and cev["responsibility"] == "EMPLOYER":
            cev_start_ord, cev_end_ord = _event_span(cev, cal_cache, cal_id)
            if cev_start_ord < ev_end_ord and cev_end_ord > ev_start_ord:
                concurrent_employer = True
                break

    concurrency_note = ""
    if concurrent:
        if resp == "CONTRACTOR" and concurrent_employer:
            concurrency_note = (
                "Concurrent employer delay detected — per Malmaison approach, "
                "contractor not liable for LDs during this period."
            )
        elif resp == "EMPLOYER":
            concurrency_note = (
                "Concurrent delays present — employer delay remains valid for EOT "
                "per dominant cause principle."
            )
        else:
            concurrency_note = f"Concurrent with {len(concurrent)} other event(s)."

    return eot_entitled, concurrent_employer, concurrency_note


def _generate_narrative(
    event: dict,
    impact_days: int,
    float_before: int,
    float_after: int,
    was_critical: bool,
    concurrent_names: List[str],
    eot_entitled: int,
    affected_codes: List[str],
    moved_count: int = -1,
    affected_count: int = 0,
    no_impact_buckets: dict | None = None,
    float_consumed_min: int | None = None,
    float_consumed_max: int | None = None,
    concurrent_employer: bool = False,
) -> str:
    """Generate a human-readable narrative per SCL Protocol.

    `concurrent_employer` comes from `_classify_entitlement` and is the
    only thing that can add the Malmaison LD-shield note to a contractor
    delay — a concurrent CONTRACTOR delay shields nobody.

    `no_impact_buckets` (when provided) is a map from `no_impact_reason`
    to the count of selected activities in that bucket. We use it to
    swap the previous vague "most likely they're complete or planned
    outside the window" sentence with a structured breakdown the user
    can act on. Falls back to the legacy message when not provided so
    older callers keep working.
    """
    resp = event["responsibility"]
    parts = []

    codes_str = ", ".join(affected_codes[:5])
    if len(affected_codes) > 5:
        codes_str += f" (+{len(affected_codes) - 5} more)"

    parts.append(
        f"Delay event \"{event['name']}\" ({event['delayType'].replace('_', ' ').title()}) "
        f"affects activities: {codes_str}."
    )

    if event["durationDays"] > 0:
        parts.append(
            f"Duration: {event['durationDays']} working days from "
            f"{event['startDate'] if isinstance(event['startDate'], str) else event['startDate'].isoformat()}."
        )

    if was_critical:
        parts.append("Affected activities were on the critical path.")
    else:
        parts.append(
            f"Affected activities had {float_before}d total float before the delay."
        )

    # Distinguish three outcomes per SCL Protocol:
    #   - impact > 0: delay pushed the project finish
    #   - impact = 0 AND float_consumed > 0: float absorbed the push
    #   - impact = 0 AND float_consumed = 0: delay did not bind to the
    #     selected activities (completed, or planned outside the delay window)
    float_consumed = max(0, float_before - float_after)
    delay_did_not_bind = impact_days == 0 and float_consumed == 0

    if impact_days > 0:
        parts.append(
            f"Net impact on project completion: +{impact_days} working days."
        )
    elif float_consumed > 0:
        range_note = ""
        if (
            float_consumed_min is not None
            and float_consumed_max is not None
            and float_consumed_min != float_consumed_max
        ):
            range_note = f" (ranging {float_consumed_min}d–{float_consumed_max}d across affected activities)"
        parts.append(
            f"No impact on project completion date — {float_consumed}d of "
            f"activity float absorbed the delay{range_note}."
        )
    else:
        # Delay had no effect on the schedule. Most common causes:
        #   - All selected activities are already COMPLETE (can't un-finish).
        #   - Selected activities are NOT_STARTED but planned to begin AFTER
        #     the delay window ends.
        #   - Selected activities are IN_PROGRESS but no progress-derived
        #     data date applied, so the CPM pins them at their actual start
        #     (legacy mode).
        if no_impact_buckets and affected_count > 0:
            # Render a structured count of why each activity was no-impact.
            # The order matches the worst-to-best journey for an EOT claim:
            # "complete" is hardest to recover, "starts_after_window" is
            # often a date-picking error, "float_absorbed" is the cleanest
            # "schedule was robust enough" outcome.
            label_map = {
                "complete": "already complete",
                "in_progress_pinned":
                    "in-progress and pinned at their actual start (no "
                    "progress-derived data date applied)",
                "starts_after_window": "scheduled to start AFTER the delay window ends",
                "finishes_before_window":
                    "scheduled to finish BEFORE the delay window starts",
                "started_earlier":
                    "re-planned to start earlier around the delay window, "
                    "finish unchanged (finish-driven link)",
                "no_working_days_lost":
                    "overlapping the delay window without losing a working "
                    "day (already non-working or already suspended by an "
                    "earlier event)",
                "float_absorbed": "had enough float to absorb the delay",
                "moved_no_finish":
                    "moved within the schedule but the project finish was held by a parallel path",
                "unknown": "unclassified",
            }
            order = [
                "complete",
                "in_progress_pinned",
                "starts_after_window",
                "finishes_before_window",
                "started_earlier",
                "no_working_days_lost",
                "float_absorbed",
                "moved_no_finish",
                "unknown",
            ]
            line_parts = []
            for code in order:
                n = no_impact_buckets.get(code, 0)
                if n > 0:
                    line_parts.append(f"{n} {label_map[code]}")
            breakdown = "; ".join(line_parts) if line_parts else "no breakdown available"
            if _uses_window_model(event):
                # A window pauses work wherever it overlaps it, so the
                # start date alone is not what decides whether it binds.
                advice = (
                    "For a meaningful EOT, re-pick activities whose "
                    "remaining work overlaps the delay window AND whose "
                    "total float is less than the delay duration."
                )
            else:
                advice = (
                    "For a meaningful EOT, re-pick activities that are "
                    "in-progress or NOT-STARTED with planned start inside the "
                    "delay window AND total float less than the delay duration."
                )
            parts.append(
                f"No impact on project completion. Of {affected_count} "
                f"selected activities: {breakdown}. "
                f"{advice}"
            )
        elif moved_count >= 0 and affected_count > 0:
            # Legacy path — bucket counts not supplied.
            parts.append(
                f"No impact on project completion: 0 of {affected_count} "
                f"selected activities were rescheduled by this delay. Most "
                f"likely they are already complete or planned outside the "
                f"delay window — re-check the activity selection."
            )
        else:
            parts.append(
                "No impact on project completion: the delay did not bind to "
                "the selected activities. Verify that the affected activities "
                "are not already complete and that their planned/remaining "
                "work overlaps the delay window."
            )

    if concurrent_names:
        parts.append(
            f"Concurrent with: {', '.join(concurrent_names)}. "
            "Per Malmaison approach, dominant cause analysis applied."
        )

    if resp == "EMPLOYER":
        if eot_entitled > 0:
            parts.append(
                f"Employer-responsible delay — Contractor entitled to {eot_entitled}d EOT."
            )
        elif delay_did_not_bind:
            parts.append(
                "Employer-responsible delay — no EOT impact (delay did not affect "
                "the current schedule)."
            )
        else:
            parts.append(
                f"Employer-responsible delay — no EOT impact "
                f"({float_consumed}d absorbed by activity float)."
            )
    elif resp == "CONTRACTOR":
        parts.append("Contractor-responsible delay — no EOT entitlement.")
        if concurrent_employer:
            parts.append(
                "Note: a concurrent employer delay may shield the contractor "
                "from LD liability (Malmaison)."
            )
    else:
        parts.append("Neutral/force majeure delay — EOT may be granted per contract terms.")

    return " ".join(parts)


def run_tia_postgres(payload: RunTiaRequest) -> RunTiaResponse:
    """Run SCL Protocol Time Impact Analysis against Postgres data."""
    factory = postgres_session_factory()
    session = factory()

    # Declared out here so the failure paths below can still report the
    # non-fatal warnings collected before the run went wrong — a failed
    # TIA used to drop every skipped-event message on the floor.
    event_warnings: List[str] = []

    try:
        # Load all project data
        data = _load_project_data(session, payload.project_id)

        # Load BL-0 (Original Baseline) activity snapshots. Resolved before
        # the no-events early returns so a bad explicit baseline is always
        # reported, never masked by an empty event list.
        explicit_current = (
            payload.use_current_schedule
            or payload.baseline_id == CURRENT_SCHEDULE_SENTINEL
        )
        bl0_map = _load_baseline_activities(
            session,
            payload.project_id,
            CURRENT_SCHEDULE_SENTINEL if explicit_current else payload.baseline_id or None,
        )
        schedule_source = "baseline" if bl0_map else "current"

        # Load delay events (chronologically sorted)
        stored = (
            _load_delay_events(
                session,
                payload.project_id,
                payload.delay_event_ids,
            )
            if payload.include_stored_events
            else []
        )
        # The __INLINE_ prefix marks request-index ids; a stored id carrying
        # it would make impact rows ambiguous.
        if any(str(ev["id"]).startswith("__INLINE_") for ev in stored):
            raise ValueError(
                "Stored delay event ids must not start with __INLINE_"
            )

        if not stored and not payload.inline_events:
            return RunTiaResponse(
                project_id=payload.project_id,
                status="completed",
                schedule_source=schedule_source,
                errors=["No delay events found for this project"],
            )

        # Drop events the engine can't model (no start date, non-positive
        # duration) BEFORE anything touches them — a null start date used
        # to crash the whole run inside _detect_concurrency. Named
        # warnings replace the silent drop / hard failure.
        events, event_warnings = _validate_events(stored)

        # Inline (unsaved) events run through the same path. They are
        # never persisted, and never REJECTED (they are always DRAFT).
        if payload.inline_events:
            inline_events, inline_warnings = _normalise_inline_events(
                payload.inline_events, data
            )
            event_warnings.extend(inline_warnings)
            inline_valid, inline_warnings = _validate_events(inline_events)
            event_warnings.extend(inline_warnings)
            if inline_valid:
                # Stable sort: stored events stay first on a tied start.
                events = sorted(
                    events + inline_valid, key=lambda e: e["startDate"]
                )

        if not events:
            return RunTiaResponse(
                project_id=payload.project_id,
                status="completed",
                schedule_source=schedule_source,
                errors=["No valid delay events found for this project"],
                warnings=event_warnings,
            )

        if TIA_DB_FLOAT_ANCHOR and any(
            ev["delayType"] == "DURATION_CHANGE" for ev in events
        ):
            raise ValueError(
                "Duration what-if is not supported in TIA_DB_FLOAT_ANCHOR mode"
            )

        # Hard date constraints the loader turns into startNotBefore floors
        # (START_FLOOR_CONSTRAINTS) ARE modelled now, so only the rest are
        # unmodelled (see tests/parity/test_constraint_behavior.py). Warn
        # once up front so results carrying such activities aren't mistaken
        # for a P6-identical forensic result.
        HARD_CONSTRAINTS = {"SNET", "SNLT", "FNET", "FNLT", "MSO", "MFO"}
        UNMODELLED_CONSTRAINTS = HARD_CONSTRAINTS - START_FLOOR_CONSTRAINTS
        # A constraint type with no date does nothing in P6 either, so it
        # cannot be a source of divergence — counting it would be noise.
        constrained_count = sum(
            1
            for a in data["activities"]
            if (a.get("constraintType") or "").upper() in UNMODELLED_CONSTRAINTS
            and a.get("constraintDate")
        )
        if constrained_count:
            event_warnings.append(
                f"{constrained_count} activities have date constraints "
                "(SNLT/FNET/FNLT/MFO) that the TIA engine does not model — "
                "results may differ from P6."
            )

        # If BL-0 exists, overlay the baseline's DURATIONS and wipe actuals
        # so the pre-delay state is the as-planned schedule rather than the
        # current, progressed one.
        #
        # The overlay deliberately does NOT turn the snapshot's planned
        # starts into startNotBefore floors, and that is worth explaining
        # because it looks like an obvious improvement.
        #
        # Flooring every activity at its snapshot date pins the EARLY dates
        # to the snapshot while the backward pass still derives LATE dates
        # from our own logic and calendars. Total float is then measured
        # between two different schedules, and the result is incoherent:
        # on CFSPP_1X660_BTG it manufactured 42 days of float on activities
        # P6 itself reports at zero float and on its critical path, cutting
        # a 150-day extension-of-time claim to 108. That is the same defect
        # TIA_DB_FLOAT_ANCHOR was built to paper over, one layer down.
        #
        # It is also the wrong cure for the right complaint. The reason a
        # logic-derived baseline drifts from the snapshot is that imported
        # projects carry no calendars (the XER importer does not read the
        # CALENDAR table), so the engine falls back to Mon–Sat. Given the
        # correct calendar the engine reproduces P6's project finish to the
        # day from logic alone, with coherent float and no floors at all.
        # Fix the calendars, not the dates.
        #
        # An auto-created BL-0 is in any case a verbatim copy of the import,
        # not a separately agreed programme: on BTG its plannedStart equals
        # the activity's own earlyStart on 527 of 527 rows.
        #
        # Progress is wiped on EVERY activity, not only the snapshot's rows:
        # the whole run has no data date, so an in-progress activity added
        # after the baseline would otherwise be legacy-pinned at its actual
        # start with its full duration. Status and percentComplete go with
        # the actuals so nothing downstream reads an as-planned row as
        # complete. The constraint floor is recomputed as if the activity
        # had not started — the loader withholds it from started work, and
        # once the actual start is gone the SNET/MSO binds again.
        # The activities that actually lost progress are counted so the
        # baseline-drift disclosure below can say why the finish moved.
        stripped_progress_count = 0
        if bl0_map:
            for act in data["activities"]:
                if (
                    act.get("actualStart") is not None
                    or act.get("actualFinish") is not None
                    or (act.get("status") or "NOT_STARTED") != "NOT_STARTED"
                    or (act.get("percentComplete") or 0) > 0
                ):
                    stripped_progress_count += 1
                bl_data = bl0_map.get(act["id"])
                if bl_data:
                    act["plannedStart"] = bl_data["plannedStart"]
                    act["plannedFinish"] = bl_data["plannedFinish"]
                    act["duration"] = bl_data["duration"]
                    # Only the legacy TIA_DB_FLOAT_ANCHOR blocks read these.
                    act["totalFloat"] = bl_data["totalFloat"]
                    act["isCritical"] = bl_data["isCritical"]
                # Reset progress so baseline CPM starts clean
                act["actualStart"] = None
                act["actualFinish"] = None
                act["status"] = "NOT_STARTED"
                act["percentComplete"] = 0.0
                act["startNotBefore"] = start_not_before_for_constraint(
                    act.get("constraintType"), act.get("constraintDate"), None
                )

        # MSO is honoured, but only as a start FLOOR. Must-Start-On is
        # really a floor AND a ceiling, and the missing ceiling is the half
        # with claim consequence: a delay that pushes logic PAST the MSO
        # date propagates straight through the activity here, where a
        # mandatory constraint would hold it and surface the pressure as
        # negative float upstream.
        # The warning says a floor WAS applied, so only MSOs that actually
        # became one count: dated, and either not started or wiped back to
        # as-planned by the overlay. Counted here, after the overlay, from
        # the final startNotBefore values for exactly that reason.
        mso_count = sum(
            1
            for a in data["activities"]
            if (a.get("constraintType") or "").upper() == "MSO"
            and a.get("startNotBefore") is not None
        )
        if mso_count:
            event_warnings.append(
                f"{mso_count} activities have Must-Start-On constraints; the "
                "engine applies them as start floors only. An MSO that pulls "
                "work earlier than its logic allows is not reproduced, and a "
                "delay pushing work past the MSO date propagates through it "
                "instead of surfacing as negative float."
            )

        # The baseline overlay has just wiped every actual, so the schedule
        # is as-planned again — feeding it a data date would re-schedule
        # "remaining" work that the overlay says hasn't started. Only a
        # contemporaneous (no-overlay) run gets the progress-gated date.
        tia_data_date = None if bl0_map else data["cpm_data_date"]

        # ── Data quality: an actual recorded AFTER the status date ──
        # Only this direction is worth a warning. The compute worker stamps
        # Project.dataDate with `now` after every run, so a derived date
        # EARLIER than the project date is true of every project a week
        # after its last progress update and would fire permanently. An
        # actual recorded AFTER the status date is the genuine signal —
        # someone typed a stray start/finish the status report doesn't know
        # about, and it drags the whole remaining schedule with it.
        #
        # The 7 days is one reporting cycle: progress is normally recorded
        # weekly, so an actual up to a week past the stamped status date is
        # ordinary lag between the site and the update, while anything
        # beyond it is a date nobody reported. It is a disclosure threshold,
        # not a correctness one — the schedule is computed from the derived
        # date either way; this only governs whether we say so.
        STRAY_ACTUAL_TOLERANCE_DAYS = 7
        proj_data_date = data["data_date"]
        cpm_data_date = data["cpm_data_date"]
        if (
            data["data_date_source"] == "project"
            and cpm_data_date
            and (cpm_data_date - proj_data_date).days > STRAY_ACTUAL_TOLERANCE_DAYS
        ):
            drift = (cpm_data_date - proj_data_date).days
            stray = (
                f"Recorded actuals imply a data date of "
                f"{cpm_data_date.isoformat()} — {drift} days after the "
                f"project data date {proj_data_date.isoformat()}. Check for "
                f"a stray actual start/finish date."
            )
            if not bl0_map:
                stray += f" The TIA scheduled against {cpm_data_date.isoformat()}."
            event_warnings.append(stray)

        # Step 1: Run baseline CPM (pre-delay state from BL-0)
        baseline_activities = deepcopy(data["activities"])
        baseline_cpm = run_inmemory_cpm(
            baseline_activities,
            data["dependencies"],
            data["calendars"],
            data["project_start"],
            data_date=tia_data_date,
        )

        if baseline_cpm.errors:
            return RunTiaResponse(
                project_id=payload.project_id,
                status="failed",
                schedule_source=schedule_source,
                errors=baseline_cpm.errors,
                warnings=event_warnings,
            )

        # ── Reconcile baseline_cpm with the DB's stored totalFloat /
        # isCritical (P6's exported CPM result) ──
        # The in-memory CPM occasionally diverges from P6 — calendar
        # subtleties, constraint handling, multi-path closures — and the
        # divergence makes critical-path activities appear to have
        # hundreds of days of float in TIA results, which silently
        # collapses real EOT to 0d (verified on the user's HYDRO_EPC
        # case: EM-PRO-05/06 stored TF=0/critical=true in DB,
        # in-memory CPM said TF=167/163). P6 is the contractually
        # agreed schedule, so trust it. We override the per-activity
        # `total_float` and `is_critical` maps with DB values where
        # available; downstream code (per-event impact, residual
        # delay, EOT calc) reads from these maps.
        # Gated on TIA_DB_FLOAT_ANCHOR — with the switch off the CPM's
        # own backward pass stands.
        if TIA_DB_FLOAT_ANCHOR:
            for a in baseline_activities:
                aid = a["id"]
                db_tf = a.get("totalFloat")
                if db_tf is not None:
                    baseline_cpm.total_float[aid] = int(db_tf)
                    baseline_cpm.is_critical[aid] = (
                        int(db_tf) <= 0 or bool(a.get("isCritical"))
                    )

        baseline_finish = baseline_cpm.project_finish

        # The overlay takes the snapshot's durations but re-derives its
        # DATES from logic (see the overlay comment above for why it must
        # not floor them). That re-derivation can drift from the snapshot
        # the user thinks they are measuring against — on an imported
        # project with no calendars it drifts by months, because the engine
        # falls back to a six-day week. Reporting a "baseline finish" that
        # is not the baseline's own finish, silently, is the same class of
        # misstatement as reporting a data date the engine never used.
        # Two causes, disclosed differently. If the overlay stripped
        # progress (a progressed snapshot used as BL-0), the as-planned
        # re-derivation differs for that reason, so any drift at all is
        # reported as such. Otherwise drift beyond a week points at missing
        # calendars; the cure is importing them, not bending these dates.
        if bl0_map and baseline_finish is not None:
            snapshot_finishes = [
                bl["plannedFinish"]
                for bl in bl0_map.values()
                if bl.get("plannedFinish") is not None
            ]
            if snapshot_finishes:
                snapshot_finish = max(snapshot_finishes)
                if isinstance(snapshot_finish, str):
                    snapshot_finish = date.fromisoformat(snapshot_finish)
                if hasattr(snapshot_finish, "date"):
                    snapshot_finish = snapshot_finish.date()
                # Calendar days, deliberately: the per-activity calendars
                # are exactly what is in doubt when this fires, so counting
                # in them would beg the question.
                drift = (baseline_finish - snapshot_finish).days
                n = stripped_progress_count
                if n > 0 and drift != 0:
                    event_warnings.append(
                        f"Baseline finish {baseline_finish.isoformat()} was "
                        "re-derived as-planned, without the progress recorded "
                        f"on {n} activit{'y' if n == 1 else 'ies'}, and differs "
                        "from the snapshot's own finish "
                        f"{snapshot_finish.isoformat()} by {drift} calendar "
                        "days. Delay is measured against the as-planned finish."
                    )
                elif abs(drift) > 7:
                    event_warnings.append(
                        f"Baseline finish {baseline_finish.isoformat()} was "
                        "re-derived from logic and differs from the snapshot's "
                        f"own finish {snapshot_finish.isoformat()} by {drift} "
                        "calendar days. Check the project's calendars — an "
                        "imported schedule with no calendar records is "
                        "scheduled on a default working week."
                    )

        # Build code lookup
        act_code_map: Dict[str, str] = {
            a["id"]: a.get("code", a["id"]) for a in data["activities"]
        }

        # Step 2: Iterative delay insertion per SCL Protocol
        # Start with a clean copy — each delay builds on the previous
        current_activities = deepcopy(data["activities"])
        current_dependencies = deepcopy(data["dependencies"])
        current_finish = baseline_finish

        delay_impacts: List[DelayImpactResponse] = []
        waterfall_steps: List[WaterfallStep] = []
        total_employer = 0
        total_contractor = 0
        total_neutral = 0

        from app.services.inmemory_cpm import InMemoryCalCache
        cal_cache = InMemoryCalCache(data["calendars"])

        # Reuse baseline CPM as the initial "pre" state — avoids redundant
        # re-computation at the start of each iteration.  After each delay
        # event the post_cpm becomes the next iteration's pre_cpm.
        prev_cpm = baseline_cpm

        for idx, event in enumerate(events):
            finish_before = current_finish
            is_scenario = event["delayType"] == "DURATION_CHANGE"
            if is_scenario:
                # Captured before the apply mutates the duration.
                scenario_old_duration = next(
                    (
                        a.get("duration", 0) or 0
                        for a in current_activities
                        if a["id"] == event["affectedActivityIds"][0]
                    ),
                    0,
                )

            # Reuse previous CPM result instead of running a redundant pass
            pre_cpm = prev_cpm

            # Window-model events (see _uses_window_model) suspend one
            # window of dates; the classification below measures every
            # event type against the same event-level window.
            window_model = _uses_window_model(event)
            window = (
                _suspension_window(event, cal_cache)
                if (event.get("durationDays") or 0) > 0
                else None
            )

            # Get float for affected activities before the delay
            affected_ids = set(event["affectedActivityIds"])
            affected_codes = [
                act_code_map.get(aid, aid)
                for aid in event["affectedActivityIds"]
            ]

            was_any_critical = any(
                pre_cpm.is_critical.get(aid, False) for aid in affected_ids
            )
            min_float_before = min(
                (pre_cpm.total_float.get(aid, 0) for aid in affected_ids),
                default=0,
            )

            # Snapshot the schedule BEFORE mutating it so we can roll back
            # cleanly if the post-delay CPM fails (see restore below).
            pre_apply_activities = deepcopy(current_activities)
            pre_apply_dependencies = deepcopy(current_dependencies)

            # Apply the delay event to the current schedule
            _apply_delay_to_activities(current_activities, current_dependencies, event, cal_cache, pre_cpm)

            # Re-run CPM on the impacted schedule
            post_cpm = run_inmemory_cpm(
                deepcopy(current_activities),
                deepcopy(current_dependencies),
                data["calendars"],
                data["project_start"],
                data_date=tia_data_date,
            )

            if post_cpm.errors:
                # _apply_delay_to_activities mutates current_activities /
                # current_dependencies in place, so a bare `continue` here
                # would leave the schedule half-mutated with a broken event
                # baked in — every SUBSEQUENT event would then compute its
                # impact against a corrupted schedule (and prev_cpm /
                # current_finish would be stale relative to it). Restore
                # the pre-mutation snapshot so the schedule stays
                # consistent for the rest of the loop, and surface a
                # warning instead of silently dropping the event.
                current_activities = pre_apply_activities
                current_dependencies = pre_apply_dependencies
                event_warnings.append(
                    f"Delay event '{event.get('name', 'unnamed')}' was skipped: "
                    f"CPM failed after applying it ({post_cpm.errors[0]})."
                )
                continue

            # Recorded progress already says what happened before the data
            # date, so the CPM cannot pause work there. Say so rather than
            # let the window's early days silently drop out. The first
            # default-calendar working day of the window is what counts: a
            # weekend start just before a Monday data date loses nothing.
            if (
                window_model
                and window is not None
                and tia_data_date is not None
                and cal_cache.next_working(window[0], None) < tia_data_date
            ):
                if window[1] < tia_data_date:
                    event_warnings.append(
                        f"Delay event '{event['name']}': its window "
                        f"{window[0].isoformat()} to {window[1].isoformat()} "
                        f"lies wholly before the data date "
                        f"{tia_data_date.isoformat()}. Those days are taken "
                        "as already reflected in recorded progress, so the "
                        "window suspends no remaining work."
                    )
                else:
                    event_warnings.append(
                        f"Delay event '{event['name']}': its window "
                        f"{window[0].isoformat()} to {window[1].isoformat()} "
                        f"starts before the data date "
                        f"{tia_data_date.isoformat()}. Only the days on or "
                        "after the data date suspend remaining work; the "
                        "earlier days are taken as already reflected in "
                        "recorded progress."
                    )

            # ── Anchor post_cpm floats to the DB → pre_cpm view ──
            # The post-CPM has run with the delay applied, so its
            # early/late dates are CORRECT for the delayed schedule. But its float values come from its own
            # backward pass, which (like baseline_cpm) can diverge from
            # P6. Recipe: DELTA the moved_days against the DB-anchored
            # pre-state float to get a calibrated post-state float.
            #
            #   true_post_float = max(0, true_pre_float - moved_days)
            #
            # This keeps the downstream code (residual delay, EOT calc,
            # per-activity bucket classification) working with values
            # that match P6 + the actual movement the CPM computed.
            # Gated on TIA_DB_FLOAT_ANCHOR — off, post_cpm keeps the
            # floats its own backward pass produced.
            # Known limit: with the anchor ON, float consumption is still
            # measured on the early-start shift only, so a suspension that
            # pauses work without moving the start shows no float
            # consumption here (nor a residual below). The flag defaults OFF.
            if TIA_DB_FLOAT_ANCHOR:
                for a in current_activities:
                    aid = a["id"]
                    pre_es = pre_cpm.early_start.get(aid)
                    post_es = post_cpm.early_start.get(aid)
                    pre_tf = pre_cpm.total_float.get(aid, 0)
                    if pre_es and post_es:
                        cid = a.get("calendarId")
                        try:
                            shift_d = cal_cache.signed_days(pre_es, post_es, cid)
                        except Exception:
                            shift_d = 0
                        post_cpm.total_float[aid] = max(0, pre_tf - shift_d)
                        post_cpm.is_critical[aid] = post_cpm.total_float[aid] <= 0

            prev_cpm = post_cpm

            # ── Project-finish impact (DB-anchored) ──
            # The naive calculation `post.project_finish - pre.project_finish`
            # works only when the in-memory CPM's `project_finish` is the
            # SAME chain as P6's. It often isn't — a loose civil chain ending
            # 2028-09-29 can hold the in-memory finish steady while a real
            # critical-path procurement push of 100d goes silently un-counted.
            # Fix: derive impact_days from the MAX residual push across
            # DB-critical affected activities. Residual = moved_days minus
            # the activity's pre-state float (per the DB-anchored map we
            # populated above). For a critical activity (TF=0), residual =
            # moved_days. That's the EOT.
            # Gated on TIA_DB_FLOAT_ANCHOR — off, the residual stays 0 and
            # impact is the CPM's own finish delta (below).
            cascade_residual = 0
            if TIA_DB_FLOAT_ANCHOR:
                for aid in affected_ids:
                    pre_es = pre_cpm.early_start.get(aid)
                    post_es = post_cpm.early_start.get(aid)
                    if not pre_es or not post_es:
                        continue
                    cid = next(
                        (a.get("calendarId") for a in current_activities if a["id"] == aid),
                        None,
                    )
                    try:
                        moved = cal_cache.signed_days(pre_es, post_es, cid)
                    except Exception:
                        moved = 0
                    pre_tf = pre_cpm.total_float.get(aid, 0)
                    # Activities NOT critical in DB don't push project finish
                    # even if moved — their float absorbs. DB-critical ones do.
                    if pre_cpm.is_critical.get(aid, False):
                        residual = max(0, moved - pre_tf)
                    else:
                        residual = 0
                    if residual > cascade_residual:
                        cascade_residual = residual

            # Reconcile: the *higher* of (DB-anchored residual) and the
            # in-memory CPM's project-finish delta. Using max() means we
            # never UNDER-state impact when one signal is wrong.
            cpm_finish = post_cpm.project_finish
            naive_delta = 0
            if finish_before and cpm_finish:
                naive_delta = cal_cache.signed_days(finish_before, cpm_finish, None)
            if TIA_DB_FLOAT_ANCHOR:
                impact_days = max(cascade_residual, naive_delta)

                # Update current_finish + finish_after to reflect the corrected
                # impact so the next iteration's finish_before is accurate.
                if impact_days > naive_delta and finish_before:
                    current_finish = cal_cache.add_days(
                        finish_before, impact_days, None
                    )
                else:
                    current_finish = cpm_finish
                if cascade_residual != naive_delta:
                    # Make the disagreement visible: this fires on ANY
                    # difference between the two signals, whichever is
                    # larger. When the residual is the bigger one the
                    # reported EOT is not what the CPM computed; when it is
                    # the smaller one the CPM delta was reported as-is. The
                    # message carries which figure was reported either way.
                    event_warnings.append(
                        f"Delay event '{event['name']}': DB-anchored residual "
                        f"{cascade_residual}d disagrees with the CPM finish delta "
                        f"{naive_delta}d (impact reported as {impact_days}d)."
                    )
            else:
                impact_days = naive_delta
                current_finish = cpm_finish
            finish_after = current_finish

            min_float_after = min(
                (post_cpm.total_float.get(aid, 0) for aid in affected_ids),
                default=0,
            )
            float_consumed = max(0, min_float_before - min_float_after)

            # Range across affected activities — float_consumed above is
            # the conservative min-based figure (kept for compatibility);
            # when activities carry heterogeneous float, the per-activity
            # spread is more informative than a single number.
            per_activity_consumed = [
                max(
                    0,
                    pre_cpm.total_float.get(aid, 0)
                    - post_cpm.total_float.get(aid, 0),
                )
                for aid in affected_ids
            ]
            float_consumed_min = min(per_activity_consumed, default=0)
            float_consumed_max = max(per_activity_consumed, default=0)

            # Did the delay actually bind? Compare pre vs post start AND
            # finish for every affected activity (_activity_movement). If
            # zero activities moved, the delay had no effect — usually
            # because selected activities are already complete or planned
            # outside the delay window.
            moved_count = 0
            for aid in affected_ids:
                cid = next(
                    (a.get("calendarId") for a in data["activities"] if a["id"] == aid),
                    None,
                )
                try:
                    moved = _activity_movement(pre_cpm, post_cpm, aid, cal_cache, cid)
                except Exception:
                    moved = 0
                if moved != 0:
                    moved_count += 1
            unbound = (
                len(affected_ids) > 0 and moved_count == 0 and impact_days == 0
            )

            # Detect concurrency (Malmaison). Spans are measured in the
            # project's default calendar (cal_id=None) — a delay's
            # duration is working days like any other duration, so two
            # events split by a weekend are still concurrent.
            concurrent = _detect_concurrency(events, idx, cal_cache=cal_cache, cal_id=None)

            # EOT entitlement + Malmaison classification (pure helper —
            # see _classify_entitlement); responsibility totals stay here.
            resp = event["responsibility"]
            eot_entitled, concurrent_employer, concurrency_note = (
                _classify_entitlement(
                    events, idx, impact_days, cal_cache=cal_cache, cal_id=None
                )
            )
            if is_scenario:
                # A what-if is not a delay event: it never creates or
                # reduces entitlement and stays out of every total.
                eot_entitled = 0
                concurrency_note = ""
            elif resp == "EMPLOYER":
                total_employer += impact_days
            elif resp == "CONTRACTOR":
                total_contractor += impact_days
            else:  # NEUTRAL
                total_neutral += impact_days

            # ── Per-activity impact transparency ──
            # For each affected activity, show pre/post early-start, working
            # days moved, and whether/why it was pinned. Lets the user see
            # exactly why a delay produced the EOT it did, instead of
            # guessing from a "0 of N rescheduled" headline.
            #
            # We also classify each activity into one of the buckets via
            # `no_impact_reason` so the web can render a structured "0 of
            # 14 selected activities — 8 complete, 4 start after the delay
            # window, 2 absorbed by float" breakdown rather than a single
            # vague paragraph. See ActivityImpact schema for the bucket list.
            act_impacts: list[ActivityImpact] = []
            for aid in event["affectedActivityIds"]:
                # Locate the activity's static data (status, etc.) — use the
                # ORIGINAL data["activities"] list since current_activities
                # may have added-activity delay rows appended.
                act_static = next(
                    (a for a in data["activities"] if a["id"] == aid), None
                )
                if act_static is None:
                    continue
                # For an in-progress row these two dates are the
                # REMAINING-work start, not the historic actual start: the
                # actual start never moves, so comparing early starts there
                # reports every delay as zero movement. They feed moved_days,
                # pre/post_early_start, the window classification and
                # pinned_reason below. The Gantt's activity_dates stay on
                # ES/EF — the historic start is the right bar start, it is
                # just not the date a delay can push.
                pre_es = _movable_start(pre_cpm, aid)
                post_es = _movable_start(post_cpm, aid)
                pre_tf = pre_cpm.total_float.get(aid, 0)
                post_tf = post_cpm.total_float.get(aid, 0)
                # Working-day shift of the start or the finish, in this
                # activity's own (base) calendar — a suspension can hold
                # the start and push only the finish.
                cid = act_static.get("calendarId")
                try:
                    shift = _activity_movement(pre_cpm, post_cpm, aid, cal_cache, cid)
                except Exception:
                    shift = 0
                # Pinned reason — explain WHY a row didn't move.
                pinned = False
                pinned_reason = None
                status = (act_static.get("status") or "").upper()
                if act_static.get("actualFinish"):
                    pinned = True
                    pinned_reason = (
                        f"Already complete (actualFinish "
                        f"{act_static['actualFinish']}). "
                        f"Cannot be re-scheduled by a future delay."
                    )
                elif act_static.get("actualStart") and not act_static.get("actualFinish"):
                    # Defensive only: unreachable from run_tia_postgres today.
                    # Overlay runs wipe actualStart, and a contemporaneous run always
                    # has a derived data date whenever any actualStart exists.
                    if tia_data_date is None:
                        pinned = True
                        pinned_reason = (
                            f"In-progress (started {act_static['actualStart']}) "
                            f"and pinned at its actual start — no "
                            f"progress-derived data date applied, so its "
                            f"remaining work could not be rescheduled."
                        )
                    # else: in-progress with data_date is re-schedulable for
                    # remaining work — not pinned.
                elif (
                    not window_model
                    and shift == 0
                    and pre_es
                    and post_es == pre_es
                ):
                    # NotStart but not moved — likely outside the delay window.
                    pinned_reason = (
                        f"Planned ES {pre_es} is outside the delay's "
                        f"binding window — the delay is over before this "
                        f"activity was due to start, so it doesn't push it."
                    )
                # ── Classify the no-impact bucket ──
                # The buckets mirror the schema doc on ActivityImpact and
                # drive the structured breakdown panel in the web UI.
                pre_crit = pre_cpm.is_critical.get(aid, False)
                post_crit = post_cpm.is_critical.get(aid, False)
                fc = max(0, pre_tf - post_tf)

                if shift > 0 and (post_crit or pre_crit):
                    # Moved AND on/became critical → drove the project finish.
                    no_impact_reason = "impacted_finish"
                elif shift > 0:
                    # Moved but parallel path absorbed it.
                    no_impact_reason = "moved_no_finish"
                elif fc > 0:
                    # Stayed put because float bought it time.
                    no_impact_reason = "float_absorbed"
                elif status == "COMPLETE" or act_static.get("actualFinish"):
                    no_impact_reason = "complete"
                elif (
                    act_static.get("actualStart")
                    and not act_static.get("actualFinish")
                    and tia_data_date is None
                ):
                    # Defensive only: unreachable from run_tia_postgres today.
                    # Overlay runs wipe actualStart, and a contemporaneous run always
                    # has a derived data date whenever any actualStart exists.
                    no_impact_reason = "in_progress_pinned"
                else:
                    # Last branch: NOT_STARTED but didn't move and float
                    # didn't budge. Decide whether the activity sat AFTER
                    # the delay window or BEFORE it — the difference
                    # matters for the narrative ("scheduled later" vs
                    # "already finished by then"). A window-model event
                    # that overlaps the activity yet cost it nothing gets
                    # its own bucket.
                    pre_ef = pre_cpm.early_finish.get(aid)
                    if window is not None and pre_es and pre_es > window[1]:
                        no_impact_reason = "starts_after_window"
                        if pinned_reason is None:
                            pinned_reason = (
                                f"Planned to start {pre_es.isoformat()} — "
                                f"after the delay's binding window ends "
                                f"({window[1].isoformat()}). "
                                f"The delay is over before this activity "
                                f"was due to start, so no push."
                            )
                    elif window is not None and pre_ef and pre_ef < window[0]:
                        no_impact_reason = "finishes_before_window"
                        if pinned_reason is None:
                            pinned_reason = (
                                f"Planned to finish {pre_ef.isoformat()} — "
                                f"before the delay window opens "
                                f"({window[0].isoformat()}). "
                                f"The activity was due to be done by the "
                                f"time the delay starts."
                            )
                    elif window_model and shift < 0:
                        # A finish-driven link held the finish, so the
                        # kernel re-planned the paused work earlier.
                        no_impact_reason = "started_earlier"
                        if pinned_reason is None:
                            pinned_reason = (
                                "The delay window paused this activity, but "
                                "its finish is held by a finish-driven link, "
                                "so its work was re-planned to start earlier "
                                "and the finish did not move."
                            )
                    elif window_model:
                        no_impact_reason = "no_working_days_lost"
                        if pinned_reason is None:
                            pinned_reason = (
                                "The delay window overlaps this activity, "
                                "but it lost no working day — those days "
                                "were already non-working or already "
                                "suspended by an earlier event."
                            )
                    elif pinned_reason and "outside" in pinned_reason.lower():
                        # Existing "outside the delay's binding window"
                        # message: same bucket without computed window.
                        no_impact_reason = "starts_after_window"
                    else:
                        no_impact_reason = "unknown"

                act_impacts.append(ActivityImpact(
                    id=aid,
                    code=act_static.get("code") or aid,
                    name=act_static.get("name") or "",
                    status=status or "NOT_STARTED",
                    pre_early_start=pre_es.isoformat() if pre_es else None,
                    post_early_start=post_es.isoformat() if post_es else None,
                    moved_days=shift,
                    pinned=pinned,
                    pinned_reason=pinned_reason,
                    pre_total_float=pre_tf,
                    post_total_float=post_tf,
                    float_consumed=fc,
                    pre_critical=pre_crit,
                    post_critical=post_crit,
                    no_impact_reason=no_impact_reason,
                ))

            # ── Build the narrative AFTER per-activity classification ──
            # Aggregate bucket counts from `act_impacts` so the narrative
            # can render a structured "8 complete; 4 start after window;
            # 2 absorbed by float" line instead of the previous vague hint.
            bucket_counts: dict[str, int] = {}
            for ai in act_impacts:
                bucket_counts[ai.no_impact_reason] = (
                    bucket_counts.get(ai.no_impact_reason, 0) + 1
                )
            narrative = _generate_narrative(
                event,
                impact_days,
                min_float_before,
                min_float_after,
                was_any_critical,
                concurrent,
                eot_entitled,
                affected_codes,
                moved_count=moved_count,
                affected_count=len(affected_ids),
                no_impact_buckets=bucket_counts,
                float_consumed_min=float_consumed_min,
                float_consumed_max=float_consumed_max,
                concurrent_employer=concurrent_employer,
            )
            eot_reason = f"{'Employer' if resp == 'EMPLOYER' else 'Neutral' if resp == 'NEUTRAL' else 'Contractor'}-responsible: {'+' + str(eot_entitled) + 'd EOT' if eot_entitled > 0 else 'no EOT'}"
            if is_scenario:
                eot_reason = (
                    "Scenario change — not a delay event; no entitlement assessed"
                )
                before_s = finish_before.isoformat() if finish_before else "—"
                after_s = finish_after.isoformat() if finish_after else "—"
                narrative = (
                    f"Scenario: {affected_codes[0]} duration "
                    f"{scenario_old_duration}d → {event['newDuration']}d. "
                    f"Project finish {before_s} → {after_s} "
                    f"({impact_days:+d} working days)."
                )

            delay_impacts.append(DelayImpactResponse(
                delay_event_id=event["id"],
                delay_event_name=event["name"],
                responsibility=resp.lower(),
                category=event["category"].lower(),
                delay_type=event["delayType"].lower(),
                start_date=event["startDate"].isoformat() if isinstance(event["startDate"], date) else event["startDate"],
                duration_days=event["durationDays"],
                affected_activity_codes=affected_codes,
                project_finish_before=finish_before.isoformat() if finish_before else None,
                project_finish_after=finish_after.isoformat() if finish_after else None,
                impact_days=impact_days,
                was_critical=was_any_critical,
                float_before=min_float_before,
                float_after=min_float_after,
                float_consumed=float_consumed,
                float_consumed_min=float_consumed_min,
                float_consumed_max=float_consumed_max,
                eot_entitled=eot_entitled,
                eot_reason=eot_reason,
                concurrent_with=concurrent,
                concurrency_note=concurrency_note,
                narrative=narrative,
                activity_impacts=[] if is_scenario else act_impacts,
            ))

            waterfall_steps.append(WaterfallStep(
                event_name=event["name"],
                delta_days=impact_days,
                responsibility=resp.lower(),
            ))

        # Net EOT = employer delays + neutral delays
        net_eot = total_employer + total_neutral

        # Real activity IDs (drop the synthetic __DELAY_* predecessors that
        # _apply_delay_to_activities inserts — they're not real rows).
        real_ids = {a["id"] for a in data["activities"]}

        # ── Propagate the project-finish push onto every DB-critical
        # activity the in-memory CPM left alone. ──
        # Previously: when cascade_residual > naive_delta we'd OVERWRITE
        # `current_finish` to reflect the DB-anchored push, but
        # `prev_cpm.early_start[aid]` for the tail of the chain
        # (INT-005, EM-COM-*, EM-PRE-*) stayed at baseline because the
        # in-memory CPM thinks a parallel chain holds the finish. The
        # headline EOT then disagreed with the per-row Gantt — finish
        # moves +105d but INT-005's bar shows zero shift.
        #
        # Fix: at the end of the loop, walk DB-baseline-critical
        # activities. If P6 says they're critical (TF=0 / isCritical=true)
        # and they're not complete and the in-memory CPM left them at
        # their baseline ES, project the cumulative finish push onto them
        # in their own calendar. Their post-state ES/EF then reflect
        # what P6's CPM would have done given the delay events.
        # Gated on TIA_DB_FLOAT_ANCHOR — off, the Gantt shows exactly what
        # the in-memory CPM produced, projections and all.
        projected_count = 0
        if TIA_DB_FLOAT_ANCHOR and (
            baseline_cpm is not None
            and prev_cpm is not None
            and baseline_finish is not None
            and current_finish is not None
            and current_finish > baseline_finish
        ):
            try:
                finish_push_wd = cal_cache.days_between(
                    baseline_finish, current_finish, None
                )
            except Exception:
                finish_push_wd = 0
            if finish_push_wd > 0:
                for a in data["activities"]:
                    aid = a["id"]
                    # Only act on real activities — skip the synthetic
                    # __DELAY_* rows the added-activity model injects.
                    if aid not in real_ids:
                        continue
                    # Skip already-complete activities (pinned to actuals).
                    status = (a.get("status") or "").upper()
                    if status == "COMPLETE":
                        continue
                    if a.get("actualFinish"):
                        continue
                    # Only push activities P6 marked critical at import
                    # time (DB.isCritical=true). Float-bearing activities
                    # absorb their own portion of any cascade and the
                    # in-memory CPM already handled them correctly.
                    if not a.get("isCritical"):
                        continue
                    b_es = baseline_cpm.early_start.get(aid)
                    p_es = prev_cpm.early_start.get(aid)
                    if b_es is None or p_es is None:
                        continue
                    # If the in-memory CPM already moved this activity
                    # forward, trust its own arithmetic (it knows about
                    # local lag/dependency math we don't replicate here).
                    # Only project the finish push onto activities the
                    # CPM left at their baseline position.
                    if p_es != b_es:
                        continue
                    cid = a.get("calendarId")
                    try:
                        new_es = cal_cache.add_days(b_es, finish_push_wd, cid)
                    except Exception:
                        continue
                    prev_cpm.early_start[aid] = new_es
                    b_ef = baseline_cpm.early_finish.get(aid)
                    if b_ef is not None:
                        try:
                            prev_cpm.early_finish[aid] = cal_cache.add_days(
                                b_ef, finish_push_wd, cid
                            )
                        except Exception:
                            pass
                    # Activities that were critical at baseline stay critical
                    # post-cascade — they all moved by the same finish push.
                    prev_cpm.is_critical[aid] = True
                    prev_cpm.total_float[aid] = 0
                    projected_count += 1

        if projected_count:
            # These rows' impacted dates are an extrapolation, not CPM
            # output — say so rather than letting the Gantt imply the
            # engine computed them.
            event_warnings.append(
                f"{projected_count} activities' impacted dates were projected "
                "from DB criticality rather than CPM output."
            )

        def _critical_ids(cpm) -> list[str]:
            if cpm is None:
                return []
            return [
                aid
                for aid, crit in cpm.is_critical.items()
                if crit and aid in real_ids
            ]

        def _activity_dates(cpm, activities: List[dict]) -> list[ActivityDates]:
            """ES/EF plus the duration scheduled in that pass. `activities`
            is the list the pass ran on, so a what-if's new duration shows."""
            if cpm is None:
                return []
            duration_of = {
                a["id"]: (a.get("duration", 0) or 0) for a in activities
            }
            out: list[ActivityDates] = []
            for aid in real_ids:
                es = cpm.early_start.get(aid)
                ef = cpm.early_finish.get(aid)
                out.append(
                    ActivityDates(
                        id=aid,
                        early_start=es.isoformat() if es else None,
                        early_finish=ef.isoformat() if ef else None,
                        duration=duration_of.get(aid),
                    )
                )
            return out

        def _activity_shifts() -> list[ActivityShift]:
            """Signed working-day shift per activity, in THAT activity's own
            calendar. Positive = pushed later; negative = pulled earlier.
            Mirrors the CPM engine's per-activity calendar arithmetic so the
            Gantt's per-row '+Nd' labels add up to the headline Net EOT
            even when calendars differ across activities.

            The shift is measured on the movable start. A suspension can
            hold the start and push only the finish, so when the activity
            carries suspensions and its scheduled duration is unchanged,
            the `_activity_movement` value (start and finish both
            compared, base calendar) is reported instead, matching the
            row's moved_days.
            """
            if baseline_cpm is None or prev_cpm is None:
                return []
            cal_of = {
                a["id"]: a.get("calendarId") for a in data["activities"]
            }
            baseline_duration = {
                a["id"]: (a.get("duration", 0) or 0) for a in baseline_activities
            }
            current_of = {a["id"]: a for a in current_activities}
            out: list[ActivityShift] = []
            for aid in real_ids:
                b = _movable_start(baseline_cpm, aid)
                s = _movable_start(prev_cpm, aid)
                if b is None or s is None:
                    continue
                # Coerce ISO strings to date — early_start should always hold
                # date objects, but a row carrying a string shouldn't crash
                # the whole TIA response.
                if isinstance(b, str):
                    try:
                        b = date.fromisoformat(b)
                    except ValueError:
                        continue
                if isinstance(s, str):
                    try:
                        s = date.fromisoformat(s)
                    except ValueError:
                        continue
                cid = cal_of.get(aid)
                try:
                    shift = cal_cache.signed_days(b, s, cid)
                except Exception:
                    logger.warning(
                        "activity_shifts: skipping %s due to calendar error",
                        aid,
                        exc_info=True,
                    )
                    continue
                current = current_of.get(aid)
                if (
                    current is not None
                    and current.get("suspensions")
                    and aid in baseline_duration
                    and (current.get("duration", 0) or 0) == baseline_duration[aid]
                ):
                    b_ef = baseline_cpm.early_finish.get(aid)
                    s_ef = prev_cpm.early_finish.get(aid)
                    if b_ef is not None and s_ef is not None:
                        try:
                            shift = _activity_movement(
                                baseline_cpm, prev_cpm, aid, cal_cache, cid
                            )
                        except Exception:
                            logger.warning(
                                "activity_shifts: skipping %s due to calendar error",
                                aid,
                                exc_info=True,
                            )
                            continue
                if shift != 0:
                    out.append(ActivityShift(id=aid, shift_days=shift))
            return out

        # Report the data date the ENGINE ran with, not the one the loader
        # resolved for provenance. `Project.dataDate` is stamped with `now`
        # by the compute worker after every run, so reporting it told the
        # user the TIA scheduled against a date it never saw.
        return RunTiaResponse(
            project_id=payload.project_id,
            status="completed",
            schedule_source=schedule_source,
            baseline_finish=baseline_finish.isoformat() if baseline_finish else None,
            impacted_finish=current_finish.isoformat() if current_finish else None,
            total_employer_delay=total_employer,
            total_contractor_delay=total_contractor,
            total_neutral_delay=total_neutral,
            net_eot=net_eot,
            # Signed, never clamped: a shortening what-if is negative.
            finish_delta_days=(
                cal_cache.signed_days(baseline_finish, current_finish, None)
                if baseline_finish and current_finish
                else None
            ),
            delay_impacts=delay_impacts,
            waterfall_steps=waterfall_steps,
            warnings=event_warnings,
            data_date=tia_data_date.isoformat() if tia_data_date else None,
            data_date_source=(
                "baseline_overlay"
                if bl0_map
                else ("derived_actuals" if tia_data_date else "none")
            ),
            baseline_critical_ids=_critical_ids(baseline_cpm),
            impacted_critical_ids=_critical_ids(prev_cpm),
            baseline_activity_dates=_activity_dates(
                baseline_cpm, baseline_activities
            ),
            impacted_activity_dates=_activity_dates(
                prev_cpm, current_activities
            ),
            activity_shifts=_activity_shifts(),
        )

    except ValueError as e:
        return RunTiaResponse(
            project_id=payload.project_id,
            status="failed",
            errors=[str(e)],
            warnings=event_warnings,
        )
    except Exception as e:
        # Don't let an engine bug surface as an opaque 500. Log the traceback,
        # then return a structured failed response with a real diagnostic so
        # the UI's error banner shows something actionable.
        logger.exception(
            "TIA engine crashed for project %s", payload.project_id
        )
        return RunTiaResponse(
            project_id=payload.project_id,
            status="failed",
            errors=[f"{type(e).__name__}: {e}"],
            warnings=event_warnings,
        )
    finally:
        session.close()
