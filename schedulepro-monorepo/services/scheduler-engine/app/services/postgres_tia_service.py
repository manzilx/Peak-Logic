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
from copy import deepcopy
from datetime import date, timedelta
from typing import Dict, List, Optional, Set

logger = logging.getLogger(__name__)

from sqlalchemy.orm import Session

from app.adapters.postgres_runtime import postgres_session_factory
from app.adapters.postgres_models import (
    Activity,
    Baseline,
    Calendar,
    DelayEvent,
    DelayEventActivity,
    Dependency,
    Project,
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
from app.services.inmemory_cpm import InMemoryCalCache, run_inmemory_cpm


def _load_project_data(session: Session, project_id: str) -> dict:
    """Load all schedule data needed for TIA into plain dicts."""
    project = session.query(Project).filter(Project.id == project_id).first()
    if not project:
        raise ValueError(f"Project {project_id} not found")

    activities_orm = (
        session.query(Activity)
        .filter(Activity.projectId == project_id)
        .all()
    )
    act_ids = {a.id for a in activities_orm}

    dependencies_orm = (
        session.query(Dependency)
        .filter(
            Dependency.predecessorId.in_(act_ids),
            Dependency.successorId.in_(act_ids),
        )
        .all()
    )

    calendars_orm = (
        session.query(Calendar)
        .filter(Calendar.projectId == project_id)
        .order_by(Calendar.id)
        .all()
    )

    activities = []
    for a in activities_orm:
        activities.append({
            "id": a.id,
            "code": a.code,
            "name": a.name,
            "calendarId": a.calendarId,
            "duration": a.duration or 0,
            "actualStart": a.actualStart,
            "actualFinish": a.actualFinish,
            "plannedStart": a.plannedStart,
            "plannedFinish": a.plannedFinish,
            "earlyStart": a.earlyStart,
            "earlyFinish": a.earlyFinish,
            "totalFloat": a.totalFloat,
            "isCritical": a.isCritical or False,
            "status": a.status or "NOT_STARTED",
            "percentComplete": getattr(a, "percentComplete", 0.0) or 0.0,
            "constraintType": a.constraintType,
            "constraintDate": a.constraintDate,
        })

    dependencies = []
    for d in dependencies_orm:
        dependencies.append({
            "id": d.id,
            "predecessorId": d.predecessorId,
            "successorId": d.successorId,
            "type": d.type or "FS",
            "lagDays": d.lagDays or 0,
        })

    calendars = []
    for c in calendars_orm:
        exceptions = []
        for exc in c.exceptions:
            exceptions.append({
                "date": exc.date,
                "isWorking": exc.isWorking or False,
            })
        calendars.append({
            "id": c.id,
            "workDays": c.workDays,
            "isDefault": bool(getattr(c, "isDefault", False)),
            "exceptions": exceptions,
        })

    project_start = project.startDate or date.today()
    data_date, data_date_source = _resolve_data_date(activities, project.dataDate, date.today())

    return {
        "project_start": project_start,
        "data_date": data_date,
        "data_date_source": data_date_source,
        "activities": activities,
        "dependencies": dependencies,
        "calendars": calendars,
    }


CURRENT_SCHEDULE_SENTINEL = "__CURRENT__"


def _as_date(value: date | str | None) -> date | None:
    return date.fromisoformat(value) if isinstance(value, str) else value


def _resolve_data_date(activities, project_date: date | None, fallback: date | None):
    if project_date is not None:
        return project_date, "project"
    if fallback is None:
        # Older snapshots did not record a data date and used actual-start anchors.
        return None, None
    latest_finish = max((_as_date(a["actualFinish"]) for a in activities if a.get("actualFinish")), default=None)
    if latest_finish is not None:
        return latest_finish + timedelta(days=1), "derived_actuals"
    latest_start = max((_as_date(a["actualStart"]) for a in activities if a.get("actualStart")), default=None)
    if latest_start is not None:
        return latest_start, "derived_actuals"
    return fallback, "today"


def _load_baseline_snapshot(session: Session, project_id: str, baseline_id: str | None) -> dict | None:
    query = session.query(Baseline).filter(Baseline.projectId == project_id)
    if baseline_id is not None:
        baseline = query.filter(Baseline.id == baseline_id).first()
        if baseline is None:
            raise ValueError(f"Baseline {baseline_id} not found for project {project_id}")
    else:
        baseline = (
            query.filter(Baseline.baselineType == "ORIGINAL")
            .order_by(Baseline.createdAt.asc(), Baseline.id)
            .first()
        )
        if baseline is None:
            return None

    snapshot = baseline.scheduleSnapshot
    if (
        not isinstance(snapshot, dict)
        or snapshot.get("version") != 1
        or not isinstance(snapshot.get("project_start"), str)
        or not all(isinstance(snapshot.get(key), list) for key in ("activities", "dependencies", "calendars"))
        or not snapshot["activities"]
    ):
        raise ValueError(
            f"Baseline {baseline.id} has no reproducible schedule snapshot. "
            "Select a newer baseline or run on the current schedule."
        )

    try:
        start = date.fromisoformat(snapshot["project_start"])
        activity_ids = {act["id"] for act in snapshot["activities"]}
        calendar_ids = {cal["id"] for cal in snapshot["calendars"]}
        if len(activity_ids) != len(snapshot["activities"]) or len(calendar_ids) != len(snapshot["calendars"]):
            raise ValueError("duplicate activity or calendar IDs")
        for act in snapshot["activities"]:
            if type(act["duration"]) is not int:
                raise ValueError("missing or invalid activity duration")
            calendar_id = act["calendarId"]
            if calendar_id is not None and calendar_id not in calendar_ids:
                raise ValueError(f"unknown calendar {calendar_id}")
            for key in ("plannedStart", "actualStart", "actualFinish", "constraintDate"):
                if act.get(key) is not None:
                    date.fromisoformat(act[key])
        for dep in snapshot["dependencies"]:
            if dep["predecessorId"] not in activity_ids or dep["successorId"] not in activity_ids:
                raise ValueError("dependency refers to a missing activity")
            if dep["type"] not in {"FS", "SS", "FF", "SF"} or type(dep["lagDays"]) is not int:
                raise ValueError("invalid dependency type or lag")
        for cal in snapshot["calendars"]:
            if type(cal["workDays"]) is not int or not 1 <= cal["workDays"] <= 127:
                raise ValueError("invalid calendar workdays")
            if not isinstance(cal["isDefault"], bool) or not isinstance(cal["exceptions"], list):
                raise ValueError("invalid calendar default or exceptions")
            for exc in cal["exceptions"]:
                date.fromisoformat(exc["date"])
                if not isinstance(exc["isWorking"], bool):
                    raise ValueError("invalid working day exception")
        data_date, source = _resolve_data_date(
            snapshot["activities"],
            _as_date(snapshot.get("data_date")),
            _as_date(snapshot.get("captured_date")),
        )
    except (KeyError, TypeError, ValueError, OverflowError) as error:
        raise ValueError(f"Baseline {baseline.id} has an invalid schedule snapshot: {error}") from error

    return {
        **snapshot,
        "project_start": start,
        "data_date": data_date,
        "data_date_source": source,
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
    if delay_event_ids is not None:
        query = query.filter(DelayEvent.id.in_(delay_event_ids))

    events_orm = query.order_by(DelayEvent.startDate.asc(), DelayEvent.id).all()
    if delay_event_ids is not None and set(delay_event_ids) != {event.id for event in events_orm}:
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


def _apply_delay_to_activities(
    activities: List[dict],
    dependencies: List[dict],
    delay_event: dict,
    cal_cache: InMemoryCalCache,
    cpm_result,
) -> None:
    """Apply a single delay event to the schedule (mutates activities & dependencies in place).

    Multi-activity duration extensions and suspensions block work in one
    time window. Added work is modeled as a separate predecessor.
    """
    affected_ids = set(delay_event["target_ids"])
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
    if delay_type == "DURATION_EXTENSION" and len(delay_event["affectedActivityIds"]) > 1:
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

    elif delay_type == "SUSPENSION":
        start, end = delay_event["interval"]
        for act in activities:
            if act["id"] in affected_ids:
                act.setdefault("suspensions", []).append((start, end))

    elif delay_type == "ADDED_ACTIVITY":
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

        # Attach the added work to each affected chain's first activity.
        # Existing dependencies propagate its impact downstream.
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

            current_start = cpm_result.remaining_start.get(act["id"]) or cpm_result.early_start.get(act["id"])
            current_start = current_start or _as_date(act.get("plannedStart") or act.get("earlyStart")) or delay_start
            act["plannedStart"] = cal_cache.add_days(current_start, delay_days, cid)


def _overlapping_events(events: List[dict], current_idx: int) -> List[dict]:
    def bounds(event):
        if "interval" in event:
            start, end = event["interval"]
            return start.toordinal(), end.toordinal() + 1
        start = _as_date(event["startDate"]).toordinal()
        return start, start + event["durationDays"]

    start, end = bounds(events[current_idx])
    concurrent = []
    for idx, event in enumerate(events):
        if idx == current_idx:
            continue
        event_start, event_end = bounds(event)
        if event_start < end and start < event_end:
            concurrent.append(event)
    return concurrent


def _detect_concurrency(events: List[dict], current_idx: int) -> List[str]:
    return [event["name"] for event in _overlapping_events(events, current_idx)]


def _validate_events(events: List[dict]) -> tuple[List[dict], List[str]]:
    """Filter out delay events the TIA can't model, with user-visible reasons.

    Before this guard, an event with a NULL start date crashed the whole
    run: `_detect_concurrency` calls `.toordinal()` on the date, the
    AttributeError bubbled into the broad handler, and the user got a
    bare `status="failed"` with no hint which event was broken.
    Non-positive durations were similarly undefined. Skipped events are
    reported in RunTiaResponse.warnings so nothing disappears silently.
    """
    valid: List[dict] = []
    warnings: List[str] = []
    for ev in events:
        if ev.get("startDate") is None:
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
    events: List[dict], current_idx: int, impact_days: int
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
    concurrent = _overlapping_events(events, current_idx)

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

    concurrent_employer = any(item["responsibility"] == "EMPLOYER" for item in concurrent)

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


def _activity_movement(pre_cpm, post_cpm, aid: str, cal_cache: InMemoryCalCache, calendar_id: str | None) -> int:
    """Use the largest endpoint delay without counting one shift twice."""
    endpoints = (
        (pre_cpm.early_start, post_cpm.early_start),
        (pre_cpm.remaining_start, post_cpm.remaining_start),
        (pre_cpm.early_finish, post_cpm.early_finish),
    )
    shifts = []
    for before_dates, after_dates in endpoints:
        before, after = before_dates.get(aid), after_dates.get(aid)
        if before is None or after is None or before == after:
            continue
        if before < after:
            shifts.append(cal_cache.days_between(before, after, calendar_id))
        else:
            shifts.append(-cal_cache.days_between(after, before, calendar_id))
    return max(shifts) if any(shift > 0 for shift in shifts) else min(shifts, default=0)


def _generate_narrative(
    event: dict,
    impact_days: int,
    float_before: int,
    float_after: int,
    was_critical: bool,
    concurrent_names: List[str],
    concurrent_employer: bool,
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
        if concurrent_employer:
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

    try:
        explicit_current = payload.use_current_schedule or payload.baseline_id == CURRENT_SCHEDULE_SENTINEL
        data = None if explicit_current else _load_baseline_snapshot(
            session, payload.project_id, payload.baseline_id
        )
        schedule_source = "current" if data is None else "baseline"
        if data is None:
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
                status="failed",
                schedule_source=schedule_source,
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
                schedule_source=schedule_source,
                errors=["No valid delay events found for this project"],
                warnings=event_warnings,
            )

        baseline_activities = deepcopy(data["activities"])
        baseline_cpm = run_inmemory_cpm(
            baseline_activities,
            data["dependencies"],
            data["calendars"],
            data["project_start"],
            data_date=data.get("data_date"),
        )

        if baseline_cpm.errors:
            return RunTiaResponse(
                project_id=payload.project_id,
                status="failed",
                schedule_source=schedule_source,
                errors=baseline_cpm.errors,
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
        anchored = {
            act["id"]: act for act in baseline_activities
            if schedule_source == "current" and act.get("totalFloat") is not None
        }
        for aid, act in anchored.items():
            db_tf = int(act["totalFloat"])
            baseline_cpm.total_float[aid] = db_tf
            baseline_cpm.is_critical[aid] = db_tf <= 0 or bool(act.get("isCritical"))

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

        cal_cache = InMemoryCalCache(data["calendars"])
        activity_map = {act["id"]: act for act in data["activities"]}
        applicable_events = []
        for event in events:
            linked = list(dict.fromkeys(event["affectedActivityIds"]))
            if set(linked) - activity_map.keys():
                message = f"Delay event {event['name']}: activities are missing from the selected schedule"
                if payload.delay_event_ids is not None:
                    raise ValueError(message)
                event_warnings.append(message)
                continue
            targets = [
                aid for aid in linked
                if not activity_map[aid].get("actualFinish")
                and not (
                    activity_map[aid].get("actualStart")
                    and (
                        (data["data_date"] is not None and aid not in baseline_cpm.remaining_start)
                        or (data["data_date"] is None and event["delayType"] in ("LATE_START", "ADDED_ACTIVITY"))
                    )
                )
            ]
            if not targets:
                event_warnings.append(f"Skipped delay event {event['name']}: no applicable activities")
                continue
            start = _as_date(event["startDate"])
            first_working = cal_cache.next_working(start, None)
            end = cal_cache.add_days(first_working, event["durationDays"] - 1, None)
            applicable_events.append({
                **event,
                "affectedActivityIds": linked,
                "target_ids": targets,
                "interval": (start, end),
            })
        events = applicable_events
        if not events:
            return RunTiaResponse(
                project_id=payload.project_id,
                status="failed",
                schedule_source=schedule_source,
                errors=["No applicable delay events found for this schedule"],
                warnings=event_warnings,
            )

        # Reuse baseline CPM as the initial "pre" state — avoids redundant
        # re-computation at the start of each iteration.  After each delay
        # event the post_cpm becomes the next iteration's pre_cpm.
        prev_cpm = baseline_cpm

        for idx, event in enumerate(events):
            finish_before = current_finish

            # Reuse previous CPM result instead of running a redundant pass
            pre_cpm = prev_cpm

            # Get float for affected activities before the delay
            affected_ids = set(event["target_ids"])
            affected_codes = [
                act_code_map.get(aid, aid)
                for aid in event["target_ids"]
            ]

            was_any_critical = any(
                pre_cpm.is_critical.get(aid, False) for aid in affected_ids
            )
            min_float_before = min(
                (pre_cpm.total_float.get(aid, 0) for aid in affected_ids),
                default=0,
            )

            _apply_delay_to_activities(
                current_activities,
                current_dependencies,
                event,
                cal_cache,
                pre_cpm,
            )

            # Re-run CPM on the impacted schedule
            post_cpm = run_inmemory_cpm(
                deepcopy(current_activities),
                deepcopy(current_dependencies),
                data["calendars"],
                data["project_start"],
                data_date=data.get("data_date"),
            )

            if post_cpm.errors:
                return RunTiaResponse(
                    project_id=payload.project_id,
                    status="failed",
                    schedule_source=schedule_source,
                    errors=[f"Delay event {event['name']}: {error}" for error in post_cpm.errors],
                    warnings=event_warnings,
                )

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
            for aid, a in anchored.items():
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
            cascade_residual = 0
            for aid in affected_ids & anchored.keys():
                pre_es = pre_cpm.early_start.get(aid)
                post_es = post_cpm.early_start.get(aid)
                if not pre_es or not post_es:
                    continue
                try:
                    if post_es > pre_es:
                        moved = cal_cache.days_between(pre_es, post_es, None)
                    elif post_es < pre_es:
                        moved = -cal_cache.days_between(post_es, pre_es, None)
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
            impact_days = max(cascade_residual, naive_delta) if schedule_source == "current" else naive_delta

            # Update current_finish + finish_after to reflect the corrected
            # impact so the next iteration's finish_before is accurate.
            if impact_days > naive_delta and finish_before:
                current_finish = cal_cache.add_days(
                    finish_before, impact_days, None
                )
            else:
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

            # Detect concurrency (Malmaison)
            concurrent = _detect_concurrency(events, idx)

            # EOT entitlement + Malmaison classification (pure helper —
            # see _classify_entitlement); responsibility totals stay here.
            resp = event["responsibility"]
            eot_entitled, concurrent_employer, concurrency_note = (
                _classify_entitlement(events, idx, impact_days)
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
            ev_start_for_window, delay_window_end = event["interval"]
            act_impacts: list[ActivityImpact] = []
            for aid in event["affectedActivityIds"]:
                # Locate the activity's static data (status, etc.) — use the
                # ORIGINAL data["activities"] list since current_activities
                # has synthetic delay rows appended.
                act_static = activity_map[aid]
                pre_es = pre_cpm.early_start.get(aid)
                post_es = post_cpm.early_start.get(aid)
                pre_tf = pre_cpm.total_float.get(aid, 0)
                post_tf = post_cpm.total_float.get(aid, 0)
                shift = _activity_movement(
                    pre_cpm, post_cpm, aid, cal_cache, act_static.get("calendarId")
                )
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
                    if data.get("data_date") is None and event["delayType"] in ("LATE_START", "ADDED_ACTIVITY"):
                        pinned = True
                        pinned_reason = (
                            f"In-progress (started {act_static['actualStart']}) "
                            f"but project has no data date set — legacy CPM "
                            f"pins it to actualStart. Set Project.dataDate to "
                            f"reschedule remaining work."
                        )
                    # else: in-progress with data_date is re-schedulable for
                    # remaining work — not pinned.
                # ── Classify the no-impact bucket ──
                # The buckets mirror the schema doc on ActivityImpact and
                # drive the structured breakdown panel in the web UI.
                pre_crit = pre_cpm.is_critical.get(aid, False)
                post_crit = post_cpm.is_critical.get(aid, False)
                fc = max(0, pre_tf - post_tf)

                if shift > 0 and impact_days > 0 and (post_crit or pre_crit):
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
                    and pinned
                ):
                    no_impact_reason = "in_progress_pinned"
                else:
                    # Last branch: NOT_STARTED but didn't move and float
                    # didn't budge. Decide whether the activity sat AFTER
                    # the delay window or BEFORE it — the difference
                    # matters for the narrative ("scheduled later" vs
                    # "already finished by then").
                    pre_ef = pre_cpm.early_finish.get(aid)
                    if delay_window_end and pre_es and pre_es > delay_window_end:
                        no_impact_reason = "starts_after_window"
                        if pinned_reason is None:
                            pinned_reason = (
                                f"Planned to start {pre_es.isoformat()} — "
                                f"after the delay's binding window ends "
                                f"({delay_window_end.isoformat()}). "
                                f"The delay ended before this activity was due to start."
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
                concurrent_employer,
                eot_entitled,
                affected_codes,
                moved_count=sum(ai.moved_days != 0 for ai in act_impacts),
                affected_count=len(act_impacts),
                no_impact_buckets=bucket_counts,
                float_consumed_min=float_consumed_min,
                float_consumed_max=float_consumed_max,
            )

            delay_impacts.append(DelayImpactResponse(
                delay_event_id=0,  # Schema expects int; use index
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
        if (
            schedule_source == "current"
            and baseline_cpm is not None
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
                    if a.get("actualStart") or a.get("actualFinish"):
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
            schedule_source=schedule_source,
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
        )
    finally:
        session.close()
