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

from copy import deepcopy
from datetime import date
from typing import List, Optional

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
            "isDefault": c.isDefault,
            "exceptions": exceptions,
        })

    project_start = project.startDate or date.today()

    return {
        "project_start": project_start,
        "activities": activities,
        "dependencies": dependencies,
        "calendars": calendars,
    }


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
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError(f"Baseline {baseline.id} has an invalid schedule snapshot: {error}") from error

    return {**snapshot, "project_start": start}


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
    if delay_event_ids is not None and set(delay_event_ids) != {ev.id for ev in events_orm}:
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


def _apply_delay_to_activities(
    activities: List[dict],
    dependencies: List[dict],
    delay_event: dict,
    cal_cache: InMemoryCalCache,
    cpm_result=None,
) -> None:
    """Apply a single delay event to the schedule (mutates activities & dependencies in place).

    Multi-activity duration extensions and suspensions block work in a
    single time window. Added work is modeled as a separate predecessor.
    """
    affected_ids = set(delay_event["applicableActivityIds"])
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
    if delay_type == "DURATION_EXTENSION" and len(set(delay_event["affectedActivityIds"])) > 1:
        delay_type = "SUSPENSION"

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

        # Add FS dependencies: synthetic → each affected activity
        for aid in affected_ids:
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


def _detect_concurrency(events: List[dict], current_idx: int) -> List[dict]:
    """Find overlapping inclusive windows measured on the project calendar."""
    start, end = events[current_idx]["interval"]
    return [
        event for idx, event in enumerate(events)
        if idx != current_idx
        and event["interval"][0] <= end
        and start <= event["interval"][1]
    ]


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
) -> str:
    """Generate a human-readable narrative per SCL Protocol."""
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

    if impact_days > 0:
        parts.append(
            f"Net impact on project completion: +{impact_days} working days."
        )
    else:
        parts.append("No impact on project completion date (absorbed by float).")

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
        else:
            parts.append("Employer-responsible delay — no EOT impact (absorbed by float).")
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
        snapshot = None
        if not payload.use_current_schedule:
            snapshot = _load_baseline_snapshot(session, payload.project_id, payload.baseline_id)
        schedule_source = "baseline" if snapshot is not None else "current"
        data = snapshot or _load_project_data(session, payload.project_id)

        events = _load_delay_events(session, payload.project_id, payload.delay_event_ids)
        if not events:
            return RunTiaResponse(
                project_id=payload.project_id,
                status="failed",
                errors=["No delay events found for this project"],
            )

        # Run CPM for the selected pre-delay schedule.
        baseline_activities = deepcopy(data["activities"])
        baseline_cpm = run_inmemory_cpm(
            baseline_activities,
            data["dependencies"],
            data["calendars"],
            data["project_start"],
        )

        if baseline_cpm.errors:
            return RunTiaResponse(
                project_id=payload.project_id,
                status="failed",
                errors=baseline_cpm.errors,
            )

        baseline_finish = baseline_cpm.project_finish

        activity_map = {act["id"]: act for act in data["activities"]}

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
        errors = []
        applicable_events = []
        for event in events:
            missing = set(event["affectedActivityIds"]) - activity_map.keys()
            if missing:
                message = f"Delay event {event['name']}: activities are missing from the selected schedule"
                if payload.delay_event_ids is not None:
                    raise ValueError(message)
                errors.append(message)
                continue
            affected = [
                activity_map[aid] for aid in dict.fromkeys(event["affectedActivityIds"])
            ]
            event["applicableActivityIds"] = [
                act["id"] for act in affected
                if not act.get("actualFinish")
                and not (act.get("actualStart") and event["delayType"] in ("LATE_START", "ADDED_ACTIVITY"))
            ]
            if not event["applicableActivityIds"]:
                errors.append(f"Skipped delay event {event['name']}: no applicable activities")
                continue
            if event["durationDays"] <= 0:
                errors.append(f"Skipped delay event {event['name']}: duration must be positive")
                continue

            start = event["startDate"]
            first_working = cal_cache.next_working(start, None)
            end = cal_cache.add_days(first_working, event["durationDays"] - 1, None)
            event["interval"] = start, end
            applicable_events.append(event)

        if not applicable_events:
            return RunTiaResponse(project_id=payload.project_id, status="failed", errors=errors)

        # Reuse baseline CPM as the initial "pre" state — avoids redundant
        # re-computation at the start of each iteration.  After each delay
        # event the post_cpm becomes the next iteration's pre_cpm.
        prev_cpm = baseline_cpm

        for idx, event in enumerate(applicable_events):
            finish_before = current_finish

            # Reuse previous CPM result instead of running a redundant pass
            pre_cpm = prev_cpm

            # Get float for affected activities before the delay
            affected_ids = set(event["applicableActivityIds"])
            affected_codes = [
                activity_map[aid].get("code", aid)
                for aid in event["applicableActivityIds"]
            ]

            was_any_critical = any(
                pre_cpm.is_critical.get(aid, False) for aid in affected_ids
            )
            min_float_before = min(
                (pre_cpm.total_float.get(aid, 0) for aid in affected_ids),
                default=0,
            )

            # Apply the delay event to the current schedule
            _apply_delay_to_activities(current_activities, current_dependencies, event, cal_cache, pre_cpm)

            # Re-run CPM on the impacted schedule
            post_cpm = run_inmemory_cpm(
                deepcopy(current_activities),
                deepcopy(current_dependencies),
                data["calendars"],
                data["project_start"],
            )

            if post_cpm.errors:
                return RunTiaResponse(
                    project_id=payload.project_id,
                    status="failed",
                    errors=errors + [f"Delay event {event['name']}: {error}" for error in post_cpm.errors],
                )

            prev_cpm = post_cpm
            current_finish = post_cpm.project_finish
            finish_after = current_finish

            # Calculate impact in working days (not calendar days)
            impact_days = 0
            if finish_before and finish_after:
                if finish_after > finish_before:
                    impact_days = cal_cache.days_between(finish_before, finish_after, None)
                elif finish_after < finish_before:
                    impact_days = -cal_cache.days_between(finish_after, finish_before, None)

            min_float_after = min(
                (post_cpm.total_float.get(aid, 0) for aid in affected_ids),
                default=0,
            )
            float_consumed = max(0, min_float_before - min_float_after)

            # Detect concurrency (Malmaison)
            concurrent_events = _detect_concurrency(applicable_events, idx)
            concurrent = [item["name"] for item in concurrent_events]
            concurrent_employer = any(item["responsibility"] == "EMPLOYER" for item in concurrent_events)

            # EOT entitlement per SCL Protocol
            resp = event["responsibility"]
            eot_entitled = 0

            if resp == "EMPLOYER":
                # Employer delay → contractor gets EOT for the full impact
                eot_entitled = impact_days
                total_employer += impact_days
            elif resp == "CONTRACTOR":
                # Contractor delay → no EOT
                # But under Malmaison: if concurrent employer delay exists,
                # contractor is shielded (employer delay is dominant)
                eot_entitled = 0
                total_contractor += impact_days
            else:  # NEUTRAL
                # Neutral/force majeure — EOT per contract terms
                eot_entitled = impact_days
                total_neutral += impact_days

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
                eot_entitled=eot_entitled,
                eot_reason=f"{'Employer' if resp == 'EMPLOYER' else 'Neutral' if resp == 'NEUTRAL' else 'Contractor'}-responsible: {'+' + str(eot_entitled) + 'd EOT' if eot_entitled > 0 else 'no EOT'}",
                concurrent_with=concurrent,
                concurrency_note=concurrency_note,
                narrative=narrative,
            ))

            waterfall_steps.append(WaterfallStep(
                event_name=event["name"],
                delta_days=impact_days,
                responsibility=resp.lower(),
            ))

        # Net EOT = employer delays + neutral delays
        net_eot = total_employer + total_neutral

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
            errors=errors,
        )

    except (ValueError, OverflowError) as e:
        return RunTiaResponse(
            project_id=payload.project_id,
            status="failed",
            errors=[str(e)],
        )
    finally:
        session.close()
