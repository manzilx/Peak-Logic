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
from app.services.project_loader import load_project_data as _load_project_data


CURRENT_SCHEDULE_SENTINEL = "__CURRENT__"

# Master switch for the DB-float "anchoring" heuristics — the blocks that
# override the in-memory CPM's float/criticality with P6's stored values,
# derive impact from a DB-anchored residual instead of the CPM finish
# delta, and project the finish push onto DB-critical activities the CPM
# left alone. They exist because the in-memory CPM diverges from P6 on
# real imports (see the HYDRO_EPC case documented at each site), but they
# make the engine's own arithmetic invisible. Default ON (unchanged
# behaviour); set TIA_DB_FLOAT_ANCHOR=0 to run pure CPM and compare.
TIA_DB_FLOAT_ANCHOR: bool = os.environ.get(
    "TIA_DB_FLOAT_ANCHOR", "1"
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
        bl = session.query(Baseline).filter(Baseline.id == baseline_id).first()
    else:
        # Legacy default: Find the ORIGINAL baseline (BL-0) for this project
        bl = (
            session.query(Baseline)
            .filter(
                Baseline.projectId == project_id,
                Baseline.baselineType == "ORIGINAL",
            )
            .order_by(Baseline.createdAt.asc())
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

    events_orm = query.order_by(DelayEvent.startDate.asc()).all()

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

    Used by the suspension/added-activity model so we attach the synthetic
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
    - SUSPENSION: Insert a synthetic predecessor activity that blocks all affected
      activities for the suspension duration. This correctly models work stoppage
      without multiplying the delay across serial activities.
    - ADDED_ACTIVITY: Insert a synthetic predecessor (same as suspension)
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
    if delay_type == "DURATION_EXTENSION" and len(affected_ids) > 1:
        delay_type = "SUSPENSION"

    # NOTE: We deliberately do NOT collapse multi-activity LATE_START into
    # SUSPENSION. The SUSPENSION model only pushes activities whose work
    # overlaps the synthetic blocker window — activities planned to start
    # AFTER `delay_start + delay_days` are unchanged. For an EOT claim
    # like "Client Suspension of Work" the user's mental model is "every
    # affected activity slips by delay_days", which is exactly what
    # per-activity LATE_START does (each activity's plannedStart pushed
    # by delay_days from its OWN current_start). Forcing SUSPENSION
    # here previously regressed real claim outputs from ~150d EOT to 0d.

    if delay_type == "DURATION_EXTENSION":
        # Exactly one activity affected — it genuinely takes longer
        for act in activities:
            if act["id"] in affected_ids:
                act["duration"] = (act.get("duration", 0) or 0) + delay_days

    elif delay_type in ("SUSPENSION", "ADDED_ACTIVITY"):
        # Insert a synthetic predecessor that all affected activities must wait for.
        # This models "no work can proceed until the suspension/added work is done"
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
            "plannedStart": delay_start,  # SNET constraint via plannedStart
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
            current_start = None
            if cpm_result and act["id"] in cpm_result.early_start:
                current_start = cpm_result.early_start[act["id"]]
            if current_start is None:
                current_start = act.get("plannedStart") or act.get("earlyStart")
            if current_start and isinstance(current_start, str):
                current_start = date.fromisoformat(current_start)

            if current_start:
                new_start = cal_cache.add_days(current_start, delay_days, cid)
                act["plannedStart"] = new_start
            else:
                new_start = cal_cache.add_days(delay_start, delay_days, cid)
                act["plannedStart"] = new_start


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
        return start.toordinal(), cal_cache.add_days(start, duration, cal_id).toordinal()
    return start.toordinal(), start.toordinal() + duration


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
) -> str:
    """Generate a human-readable narrative per SCL Protocol.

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
        #   - Selected activities are IN_PROGRESS but Project.dataDate is not
        #     set, so the CPM pins them in place (legacy mode).
        if no_impact_buckets and affected_count > 0:
            # Render a structured count of why each activity was no-impact.
            # The order matches the worst-to-best journey for an EOT claim:
            # "complete" is hardest to recover, "starts_after_window" is
            # often a date-picking error, "float_absorbed" is the cleanest
            # "schedule was robust enough" outcome.
            label_map = {
                "complete": "already complete",
                "in_progress_pinned":
                    "in-progress and pinned (set Project.dataDate to allow rescheduling)",
                "starts_after_window": "scheduled to start AFTER the delay window ends",
                "finishes_before_window":
                    "scheduled to finish BEFORE the delay window starts",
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
            parts.append(
                f"No impact on project completion. Of {affected_count} "
                f"selected activities: {breakdown}. "
                f"For a meaningful EOT, re-pick activities that are "
                f"in-progress or NOT-STARTED with planned start inside the "
                f"delay window AND total float less than the delay duration."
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
        if concurrent_names:
            employer_concurrent = any(
                True for n in concurrent_names
                # We can't check responsibility here, but the note is informational
            )
            if employer_concurrent:
                parts.append(
                    "Note: Concurrent employer delays may shield contractor from LD liability."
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

        # Load delay events (chronologically sorted)
        events = _load_delay_events(
            session,
            payload.project_id,
            payload.delay_event_ids,
        )

        if not events:
            return RunTiaResponse(
                project_id=payload.project_id,
                status="completed",
                errors=["No delay events found for this project"],
            )

        # Drop events the engine can't model (no start date, non-positive
        # duration) BEFORE anything touches them — a null start date used
        # to crash the whole run inside _detect_concurrency. Named
        # warnings replace the silent drop / hard failure.
        events, event_warnings = _validate_events(events)

        if not events:
            return RunTiaResponse(
                project_id=payload.project_id,
                status="completed",
                errors=["No valid delay events found for this project"],
                warnings=event_warnings,
            )

        # Hard date constraints (SNET/SNLT/FNET/FNLT/MSO/MFO) aren't
        # modelled by the in-memory CPM (see
        # tests/parity/test_constraint_behavior.py) — only plannedStart
        # is honoured. Warn once up front so results carrying such
        # activities aren't mistaken for a P6-identical forensic result.
        HARD_CONSTRAINTS = {"SNET", "SNLT", "FNET", "FNLT", "MSO", "MFO"}
        constrained_count = sum(
            1
            for a in data["activities"]
            if (a.get("constraintType") or "").upper() in HARD_CONSTRAINTS
        )
        if constrained_count:
            event_warnings.append(
                f"{constrained_count} activities have date constraints "
                "(SNET/MSO/…) that the TIA engine does not model — "
                "results may differ from P6."
            )

        # Load BL-0 (Original Baseline) activity snapshots
        bl0_map = _load_baseline_activities(
            session, payload.project_id, payload.baseline_id or None
        )

        # If BL-0 exists, overlay baseline dates onto activities for the
        # "pre-delay" state — this ensures TIA measures impact relative to
        # the original as-planned schedule, not the current (possibly updated) one.
        if bl0_map:
            for act in data["activities"]:
                bl_data = bl0_map.get(act["id"])
                if bl_data:
                    act["plannedStart"] = bl_data["plannedStart"]
                    act["plannedFinish"] = bl_data["plannedFinish"]
                    act["earlyStart"] = bl_data["plannedStart"]
                    act["earlyFinish"] = bl_data["plannedFinish"]
                    act["duration"] = bl_data["duration"]
                    act["totalFloat"] = bl_data["totalFloat"]
                    act["isCritical"] = bl_data["isCritical"]
                    # Reset actuals so baseline CPM starts clean
                    act["actualStart"] = None
                    act["actualFinish"] = None

        # The baseline overlay has just wiped every actual, so the schedule
        # is as-planned again — feeding it a data date would re-schedule
        # "remaining" work that the overlay says hasn't started. Only a
        # contemporaneous (no-overlay) run gets the progress-gated date.
        tia_data_date = None if bl0_map else data["cpm_data_date"]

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

            # Reuse previous CPM result instead of running a redundant pass
            pre_cpm = prev_cpm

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

            # ── Anchor post_cpm floats to the DB → pre_cpm view ──
            # The post-CPM has run with the synthetic delay predecessor
            # injected, so its early/late dates are CORRECT for the
            # delayed schedule. But its float values come from its own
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
            if TIA_DB_FLOAT_ANCHOR:
                for a in current_activities:
                    aid = a["id"]
                    pre_es = pre_cpm.early_start.get(aid)
                    post_es = post_cpm.early_start.get(aid)
                    pre_tf = pre_cpm.total_float.get(aid, 0)
                    if pre_es and post_es:
                        cid = a.get("calendarId")
                        try:
                            if post_es > pre_es:
                                shift_d = cal_cache.days_between(pre_es, post_es, cid)
                            elif post_es < pre_es:
                                shift_d = -cal_cache.days_between(post_es, pre_es, cid)
                            else:
                                shift_d = 0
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
                        if post_es > pre_es:
                            moved = cal_cache.days_between(pre_es, post_es, cid)
                        elif post_es < pre_es:
                            moved = -cal_cache.days_between(post_es, pre_es, cid)
                        else:
                            moved = 0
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
                if cpm_finish > finish_before:
                    naive_delta = cal_cache.days_between(finish_before, cpm_finish, None)
                elif cpm_finish < finish_before:
                    naive_delta = -cal_cache.days_between(cpm_finish, finish_before, None)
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
                if impact_days != naive_delta:
                    # Make the override visible: when the two signals
                    # disagree the reported EOT is NOT what the CPM
                    # computed, and the user deserves to know which
                    # number they're looking at.
                    event_warnings.append(
                        f"Delay event '{event['name']}': DB-anchored residual "
                        f"{cascade_residual}d overrode the CPM finish delta "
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

            # Did the delay actually bind? Compare pre vs post ES for every
            # affected activity. If zero activities moved, the synthetic
            # suspension predecessor / LATE_START push had no effect —
            # usually because selected activities are already complete or
            # planned outside the delay window.
            moved_count = 0
            for aid in affected_ids:
                pre_es = pre_cpm.early_start.get(aid)
                post_es = post_cpm.early_start.get(aid)
                if pre_es and post_es and post_es != pre_es:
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
            if resp == "EMPLOYER":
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
            # We also classify each activity into one of seven buckets via
            # `no_impact_reason` so the web can render a structured "0 of
            # 14 selected activities — 8 complete, 4 start after the delay
            # window, 2 absorbed by float" breakdown rather than a single
            # vague paragraph. See ActivityImpact schema for the bucket list.
            ev_start_for_window = event["startDate"]
            if isinstance(ev_start_for_window, str):
                ev_start_for_window = date.fromisoformat(ev_start_for_window)
            ev_duration = max(0, int(event.get("durationDays") or 0))
            # End of the delay's binding window in the calendar of the
            # FIRST affected activity (a reasonable proxy when activities
            # use mixed calendars). Computed on demand below.
            act_impacts: list[ActivityImpact] = []
            for aid in event["affectedActivityIds"]:
                # Locate the activity's static data (status, etc.) — use the
                # ORIGINAL data["activities"] list since current_activities
                # has synthetic delay rows appended.
                act_static = next(
                    (a for a in data["activities"] if a["id"] == aid), None
                )
                if act_static is None:
                    continue
                pre_es = pre_cpm.early_start.get(aid)
                post_es = post_cpm.early_start.get(aid)
                pre_tf = pre_cpm.total_float.get(aid, 0)
                post_tf = post_cpm.total_float.get(aid, 0)
                # Working-day shift in this activity's own calendar.
                shift = 0
                if pre_es and post_es and post_es != pre_es:
                    cid = act_static.get("calendarId")
                    try:
                        if post_es > pre_es:
                            shift = cal_cache.days_between(pre_es, post_es, cid)
                        else:
                            shift = -cal_cache.days_between(post_es, pre_es, cid)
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
                    if tia_data_date is None:
                        pinned = True
                        pinned_reason = (
                            f"In-progress (started {act_static['actualStart']}) "
                            f"but project has no data date set — legacy CPM "
                            f"pins it to actualStart. Set Project.dataDate to "
                            f"reschedule remaining work."
                        )
                    # else: in-progress with data_date is re-schedulable for
                    # remaining work — not pinned.
                elif shift == 0 and pre_es and post_es == pre_es:
                    # NotStart but not moved — likely outside the delay window.
                    pinned_reason = (
                        f"Planned ES {pre_es} is outside the delay's "
                        f"binding window — the synthetic predecessor "
                        f"finishes before this activity was due to start, "
                        f"so the delay doesn't push it."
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
                    no_impact_reason = "in_progress_pinned"
                else:
                    # Last branch: NOT_STARTED but didn't move and float
                    # didn't budge. Decide whether the activity sat AFTER
                    # the delay window or BEFORE it — the difference
                    # matters for the narrative ("scheduled later" vs
                    # "already finished by then").
                    cid = act_static.get("calendarId")
                    delay_window_end = None
                    if ev_duration > 0:
                        try:
                            delay_window_end = cal_cache.add_days(
                                ev_start_for_window, ev_duration, cid
                            )
                        except Exception:
                            delay_window_end = None

                    pre_ef = pre_cpm.early_finish.get(aid)
                    if delay_window_end and pre_es and pre_es > delay_window_end:
                        no_impact_reason = "starts_after_window"
                        if pinned_reason is None:
                            pinned_reason = (
                                f"Planned to start {pre_es.isoformat()} — "
                                f"after the delay's binding window ends "
                                f"({delay_window_end.isoformat()}). "
                                f"The synthetic predecessor finishes before "
                                f"this activity was due to start, so no push."
                            )
                    elif pre_ef and pre_ef < ev_start_for_window:
                        no_impact_reason = "finishes_before_window"
                        if pinned_reason is None:
                            pinned_reason = (
                                f"Planned to finish {pre_ef.isoformat()} — "
                                f"before the delay window opens "
                                f"({ev_start_for_window.isoformat()}). "
                                f"The activity was due to be done by the "
                                f"time the delay starts."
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
                eot_reason=f"{'Employer' if resp == 'EMPLOYER' else 'Neutral' if resp == 'NEUTRAL' else 'Contractor'}-responsible: {'+' + str(eot_entitled) + 'd EOT' if eot_entitled > 0 else 'no EOT'}",
                concurrent_with=concurrent,
                concurrency_note=concurrency_note,
                narrative=narrative,
                activity_impacts=act_impacts,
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
                    # __DELAY_* rows the suspension model injects.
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

        def _activity_dates(cpm) -> list[ActivityDates]:
            if cpm is None:
                return []
            out: list[ActivityDates] = []
            for aid in real_ids:
                es = cpm.early_start.get(aid)
                ef = cpm.early_finish.get(aid)
                out.append(
                    ActivityDates(
                        id=aid,
                        early_start=es.isoformat() if es else None,
                        early_finish=ef.isoformat() if ef else None,
                    )
                )
            return out

        def _activity_shifts() -> list[ActivityShift]:
            """Signed working-day shift per activity, in THAT activity's own
            calendar. Positive = pushed later; negative = pulled earlier.
            Mirrors the CPM engine's per-activity calendar arithmetic so the
            Gantt's per-row '+Nd' labels add up to the headline Net EOT
            even when calendars differ across activities.
            """
            if baseline_cpm is None or prev_cpm is None:
                return []
            cal_of = {
                a["id"]: a.get("calendarId") for a in data["activities"]
            }
            out: list[ActivityShift] = []
            for aid in real_ids:
                b = baseline_cpm.early_start.get(aid)
                s = prev_cpm.early_start.get(aid)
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
                    if s > b:
                        shift = cal_cache.days_between(b, s, cid)
                    elif s < b:
                        shift = -cal_cache.days_between(s, b, cid)
                    else:
                        shift = 0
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

        data_date_val = data.get("data_date")
        return RunTiaResponse(
            project_id=payload.project_id,
            status="completed",
            baseline_finish=baseline_finish.isoformat() if baseline_finish else None,
            impacted_finish=current_finish.isoformat() if current_finish else None,
            total_employer_delay=total_employer,
            total_contractor_delay=total_contractor,
            total_neutral_delay=total_neutral,
            net_eot=net_eot,
            delay_impacts=delay_impacts,
            waterfall_steps=waterfall_steps,
            warnings=event_warnings,
            data_date=data_date_val.isoformat() if data_date_val else None,
            data_date_source=data.get("data_date_source"),
            baseline_critical_ids=_critical_ids(baseline_cpm),
            impacted_critical_ids=_critical_ids(prev_cpm),
            baseline_activity_dates=_activity_dates(baseline_cpm),
            impacted_activity_dates=_activity_dates(prev_cpm),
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
