"""Time Impact Analysis engine — SCL Protocol 2nd Edition.

Implements the 'Impacted As-Planned' / Time Impact Analysis methodology:
  1. Start from a baseline programme
  2. Insert delay events chronologically
  3. Re-run CPM after each event
  4. Measure incremental impact on project completion
  5. Allocate Extension of Time (EOT) by responsibility
  6. Handle concurrency via Malmaison approach

References:
  - Society of Construction Law, Delay and Disruption Protocol, 2nd Edition (2017)
  - Henry Boot v Malmaison [1999] — concurrent delay principle
  - SCL Protocol Section 10.6 — float ownership ("float belongs to the project")
"""

from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Dict, List, Optional, Set, Tuple

from sqlalchemy.orm import Session

from db.models import (
    BaselineActivity, DelayEvent, DelayEventActivity, Project,
)
from engine.cpm_inmemory import (
    CalendarCache,
    MemActivity,
    MemCPMResult,
    MemDependency,
    deep_copy_snapshot,
    run_cpm_inmemory,
    snapshot_from_db,
)
from engine.scheduler import schedule_add_days, schedule_next_working_day
from utils.date_utils import working_days_between, get_work_day_set


# ── Data Structures ──────────────────────────────────────────────────────

@dataclass
class DelayImpact:
    """Result of applying a single delay event to the schedule."""
    delay_event_id: int
    delay_event_name: str
    responsibility: str
    category: str
    delay_type: str
    start_date: date
    duration_days: int
    affected_activity_codes: List[str]

    # Impact on project
    project_finish_before: Optional[date] = None
    project_finish_after: Optional[date] = None
    impact_days: int = 0             # positive = project pushed out
    was_critical: bool = False       # did this delay affect the critical path?

    # Float analysis (for the primary affected activity)
    float_before: Optional[int] = None
    float_after: Optional[int] = None
    float_consumed: int = 0

    # EOT entitlement
    eot_entitled: int = 0
    eot_reason: str = ""

    # Concurrency
    concurrent_with: List[str] = field(default_factory=list)
    concurrency_note: str = ""

    # Narrative
    narrative: str = ""


@dataclass
class TIAOutput:
    """Complete TIA analysis output."""
    baseline_id: int
    baseline_finish: Optional[date] = None

    # Per-delay results (chronological order)
    delay_impacts: List[DelayImpact] = field(default_factory=list)

    # Aggregates
    total_employer_delay: int = 0
    total_contractor_delay: int = 0
    total_neutral_delay: int = 0
    net_eot: int = 0                # total entitled Extension of Time

    # Final impacted schedule
    impacted_finish: Optional[date] = None
    impacted_activities: Dict[int, MemActivity] = field(default_factory=dict)

    # Waterfall chart data: [(label, delta_days, responsibility)]
    waterfall_steps: List[Tuple[str, int, str]] = field(default_factory=list)

    errors: List[str] = field(default_factory=list)


# ── Main TIA Algorithm ───────────────────────────────────────────────────

def run_tia(
    session: Session,
    project_id: int,
    baseline_id: int,
    delay_event_ids: Optional[List[int]] = None,
) -> TIAOutput:
    """Run Time Impact Analysis per SCL Protocol.

    Args:
        session: Database session
        project_id: Project to analyse
        baseline_id: Baseline to use as the as-planned programme
        delay_event_ids: If given, analyse only these events (else all approved)

    Returns:
        TIAOutput with per-delay impacts, EOT summary, waterfall data,
        and the full impacted schedule.
    """
    output = TIAOutput(baseline_id=baseline_id)

    # ── 1. Load baseline programme ───────────────────────────────────
    project = session.get(Project, project_id)
    if not project:
        output.errors.append(f"Project {project_id} not found")
        return output

    cal_cache = CalendarCache(session)
    activities, dependencies, project_start = snapshot_from_db(
        session, project_id, baseline_id=baseline_id,
    )

    if not activities:
        output.errors.append("No activities found in baseline")
        return output

    # Run initial CPM on the as-planned programme
    baseline_result = run_cpm_inmemory(activities, dependencies, project_start, cal_cache)
    if baseline_result.errors:
        output.errors.extend(baseline_result.errors)
        return output

    output.baseline_finish = baseline_result.project_finish

    # ── 2. Load & sort delay events ──────────────────────────────────
    query = (
        session.query(DelayEvent)
        .filter(DelayEvent.project_id == project_id)
    )
    if delay_event_ids:
        query = query.filter(DelayEvent.id.in_(delay_event_ids))
    else:
        query = query.filter(DelayEvent.status == "approved")

    events = query.order_by(DelayEvent.start_date, DelayEvent.id).all()

    if not events:
        output.errors.append("No delay events found (ensure status = 'approved')")
        output.impacted_finish = output.baseline_finish
        output.impacted_activities = baseline_result.activities
        return output

    # Preload affected activity IDs per event
    event_act_ids: Dict[int, List[int]] = {}
    for evt in events:
        affected = (
            session.query(DelayEventActivity)
            .filter(DelayEventActivity.delay_event_id == evt.id)
            .all()
        )
        event_act_ids[evt.id] = [a.activity_id for a in affected]

    # ── 3. Detect concurrency windows ────────────────────────────────
    concurrency = _detect_concurrency(events, cal_cache)

    # ── 4. Iterative delay application ───────────────────────────────
    # Working copy of the schedule — mutated as each delay is applied
    work_acts = baseline_result.activities
    work_deps = dependencies  # dependencies don't change (except added_activity)
    current_finish = baseline_result.project_finish

    cumulative_eot = 0

    for evt in events:
        affected_ids = event_act_ids.get(evt.id, [])
        if not affected_ids:
            continue  # skip events with no affected activities

        # Affected activity codes for display
        affected_codes = [
            work_acts[aid].activity_code
            for aid in affected_ids
            if aid in work_acts
        ]

        # Record float before
        float_before = None
        if affected_ids and affected_ids[0] in work_acts:
            float_before = work_acts[affected_ids[0]].total_float

        # Deep-copy the current working schedule
        new_acts, new_deps = deep_copy_snapshot(work_acts, work_deps)

        # ── Apply the delay ──────────────────────────────────────────
        _apply_delay_event(evt, affected_ids, new_acts, new_deps,
                           project_start, cal_cache)

        # ── Re-run CPM ───────────────────────────────────────────────
        cpm_result = run_cpm_inmemory(new_acts, new_deps, project_start, cal_cache)
        if cpm_result.errors:
            output.errors.append(
                f"CPM error after delay '{evt.name}': {cpm_result.errors}"
            )
            continue

        new_finish = cpm_result.project_finish

        # ── Measure impact ───────────────────────────────────────────
        work_days_set = get_work_day_set(31)  # Mon-Fri default
        if new_finish and current_finish:
            if new_finish > current_finish:
                impact = working_days_between(
                    current_finish, new_finish, work_days_set
                )
            elif new_finish < current_finish:
                impact = -working_days_between(
                    new_finish, current_finish, work_days_set
                )
            else:
                impact = 0
        else:
            impact = 0

        # Float after
        float_after = None
        if affected_ids and affected_ids[0] in cpm_result.activities:
            float_after = cpm_result.activities[affected_ids[0]].total_float

        was_critical = impact > 0 or any(
            cpm_result.activities.get(aid, MemActivity(id=0)).is_critical
            for aid in affected_ids
        )

        float_consumed = 0
        if float_before is not None and float_after is not None:
            float_consumed = max(0, (float_before or 0) - (float_after or 0))

        # ── EOT / Concurrency (Malmaison) ────────────────────────────
        eot, eot_reason, conc_note, conc_names = _calculate_eot(
            evt, impact, concurrency, events,
        )

        cumulative_eot += eot

        # ── Build narrative ──────────────────────────────────────────
        narrative = _build_narrative(
            evt, affected_codes, impact, was_critical,
            float_before, float_after, float_consumed,
            current_finish, new_finish, eot, cumulative_eot,
            conc_note,
        )

        # ── Record impact ────────────────────────────────────────────
        di = DelayImpact(
            delay_event_id=evt.id,
            delay_event_name=evt.name,
            responsibility=evt.responsibility,
            category=evt.category,
            delay_type=evt.delay_type,
            start_date=evt.start_date,
            duration_days=evt.duration_days,
            affected_activity_codes=affected_codes,
            project_finish_before=current_finish,
            project_finish_after=new_finish,
            impact_days=impact,
            was_critical=was_critical,
            float_before=float_before,
            float_after=float_after,
            float_consumed=float_consumed,
            eot_entitled=eot,
            eot_reason=eot_reason,
            concurrent_with=conc_names,
            concurrency_note=conc_note,
            narrative=narrative,
        )
        output.delay_impacts.append(di)

        # Waterfall step
        output.waterfall_steps.append((
            evt.name[:30],
            impact,
            evt.responsibility,
        ))

        # Update working schedule for next iteration
        work_acts = cpm_result.activities
        work_deps = new_deps
        if new_finish and (current_finish is None or new_finish > current_finish):
            current_finish = new_finish

    # ── 5. Compute aggregates ────────────────────────────────────────
    for di in output.delay_impacts:
        if di.responsibility == "employer":
            output.total_employer_delay += di.impact_days
        elif di.responsibility == "contractor":
            output.total_contractor_delay += di.impact_days
        elif di.responsibility == "neutral":
            output.total_neutral_delay += di.impact_days

    output.net_eot = sum(di.eot_entitled for di in output.delay_impacts)
    output.impacted_finish = current_finish
    output.impacted_activities = work_acts

    return output


# ── Delay Application ────────────────────────────────────────────────────

def _apply_delay_event(
    evt: DelayEvent,
    affected_ids: List[int],
    activities: Dict[int, MemActivity],
    dependencies: List[MemDependency],
    project_start: date,
    cal_cache: CalendarCache,
):
    """Mutate the schedule to reflect a delay event.

    Modifies activities/dependencies in-place.
    """
    if evt.delay_type == "duration_extension":
        # Increase duration of each affected activity
        for aid in affected_ids:
            if aid in activities:
                activities[aid].duration += evt.duration_days

    elif evt.delay_type == "late_start":
        # Impose SNET constraint
        for aid in affected_ids:
            if aid in activities:
                act = activities[aid]
                new_snet = evt.start_date
                # If already has an SNET, take the later one
                if act.constraint_type == "SNET" and act.constraint_date:
                    new_snet = max(new_snet, act.constraint_date)
                act.constraint_type = "SNET"
                act.constraint_date = new_snet

    elif evt.delay_type == "suspension":
        # Model suspension as duration extension
        # SCL Protocol: suspension is effectively a duration increase
        # since the activity is stopped for N days then resumes
        for aid in affected_ids:
            if aid in activities:
                activities[aid].duration += evt.duration_days

    elif evt.delay_type == "added_activity":
        # Insert a new synthetic activity as predecessor to all affected
        synthetic_id = min(activities.keys()) - 1 if activities else -1
        # Ensure unique
        while synthetic_id in activities:
            synthetic_id -= 1

        # Use the calendar of the first affected activity
        cal_id = None
        for aid in affected_ids:
            if aid in activities:
                cal_id = activities[aid].calendar_id
                break

        new_act = MemActivity(
            id=synthetic_id,
            activity_code=f"DELAY-{evt.id}",
            name=evt.name,
            calendar_id=cal_id,
            duration=evt.duration_days,
            constraint_type="SNET",
            constraint_date=evt.start_date,
        )
        activities[synthetic_id] = new_act

        # Add FS dependencies: synthetic → each affected activity
        for aid in affected_ids:
            dependencies.append(MemDependency(
                predecessor_id=synthetic_id,
                successor_id=aid,
                dependency_type="FS",
                lag=0,
            ))


# ── Concurrency Detection & EOT ─────────────────────────────────────────

def _detect_concurrency(
    events: List[DelayEvent],
    cal_cache: CalendarCache,
) -> Dict[int, List[int]]:
    """Detect which delay events are concurrent.

    Returns: {event_id: [list of concurrent event_ids]}

    Two events are concurrent if their date ranges overlap.
    """
    concurrency: Dict[int, List[int]] = {e.id: [] for e in events}

    # Compute end dates
    end_dates: Dict[int, date] = {}
    for e in events:
        work_days, _, _ = cal_cache.get(None)
        end_dates[e.id] = e.start_date + timedelta(days=max(0, e.duration_days - 1))

    # Pairwise overlap check
    for i, a in enumerate(events):
        for b in events[i + 1:]:
            a_start, a_end = a.start_date, end_dates[a.id]
            b_start, b_end = b.start_date, end_dates[b.id]
            if a_start <= b_end and b_start <= a_end:
                concurrency[a.id].append(b.id)
                concurrency[b.id].append(a.id)

    return concurrency


def _calculate_eot(
    evt: DelayEvent,
    impact_days: int,
    concurrency: Dict[int, List[int]],
    all_events: List[DelayEvent],
) -> Tuple[int, str, str, List[str]]:
    """Calculate EOT entitlement for a delay event.

    Implements Malmaison approach for concurrent delays:
    - When employer and contractor delays are concurrent, employer
      delay takes precedence — contractor is not penalised for delay
      during a period when employer was also causing delay.

    Returns: (eot_days, eot_reason, concurrency_note, concurrent_event_names)
    """
    evt_map = {e.id: e for e in all_events}
    concurrent_ids = concurrency.get(evt.id, [])
    concurrent_names = [evt_map[cid].name for cid in concurrent_ids if cid in evt_map]

    # Check if concurrent with an employer delay
    has_concurrent_employer = any(
        evt_map[cid].responsibility == "employer"
        for cid in concurrent_ids
        if cid in evt_map
    )
    has_concurrent_contractor = any(
        evt_map[cid].responsibility == "contractor"
        for cid in concurrent_ids
        if cid in evt_map
    )

    conc_note = ""

    if impact_days <= 0:
        # No project extension — delay absorbed by float
        return (
            0,
            f"No project extension (absorbed by float)" if impact_days == 0
            else f"No project extension",
            "",
            concurrent_names,
        )

    if evt.responsibility == "employer":
        eot = impact_days
        reason = f"Employer-responsible delay: {impact_days}d EOT entitled"
        if has_concurrent_contractor:
            conc_note = (
                f"Concurrent with contractor delay — per Malmaison, "
                f"employer delay dominates; full EOT of {impact_days}d granted"
            )
        return eot, reason, conc_note, concurrent_names

    elif evt.responsibility == "neutral":
        # Force majeure / neutral events — typically entitled to EOT
        # but not damages (SCL Protocol 2nd Ed, Section 10.5)
        eot = impact_days
        reason = f"Neutral event (force majeure): {impact_days}d EOT entitled (no damages)"
        return eot, reason, conc_note, concurrent_names

    elif evt.responsibility == "contractor":
        if has_concurrent_employer:
            # Malmaison: contractor not penalised during employer delay
            conc_note = (
                f"Concurrent with employer delay — per Malmaison, "
                f"contractor's culpable delay not assessed during this period"
            )
            return 0, "Concurrent with employer delay (Malmaison)", conc_note, concurrent_names
        else:
            return (
                0,
                f"Contractor-responsible delay: {impact_days}d culpable, no EOT",
                "",
                concurrent_names,
            )

    return 0, "Unknown responsibility", "", concurrent_names


# ── Narrative Generation ─────────────────────────────────────────────────

def _build_narrative(
    evt: DelayEvent,
    affected_codes: List[str],
    impact_days: int,
    was_critical: bool,
    float_before: Optional[int],
    float_after: Optional[int],
    float_consumed: int,
    finish_before: Optional[date],
    finish_after: Optional[date],
    eot_entitled: int,
    cumulative_eot: int,
    concurrency_note: str,
) -> str:
    """Generate SCL Protocol-style narrative for a single delay event."""
    parts = []

    # Header
    resp_label = evt.responsibility.title()
    cat_label = evt.category.replace("_", " ").title()
    type_label = evt.delay_type.replace("_", " ").title()

    acts_str = ", ".join(affected_codes[:5])
    if len(affected_codes) > 5:
        acts_str += f" (+{len(affected_codes) - 5} more)"

    parts.append(
        f"**Delay Event: '{evt.name}'** — {resp_label} responsibility, "
        f"Category: {cat_label}"
    )

    # Application
    parts.append(
        f"Applied as **{type_label}** ({evt.duration_days} working days) "
        f"starting {evt.start_date.strftime('%d-%b-%Y')} "
        f"to {'activity' if len(affected_codes) == 1 else 'activities'}: {acts_str}."
    )

    # Impact
    if impact_days > 0:
        parts.append(
            f"Prior to this event, the project completion date was "
            f"**{finish_before.strftime('%d-%b-%Y') if finish_before else 'N/A'}**. "
            f"After applying the delay, CPM recalculation shows the project completion "
            f"moved to **{finish_after.strftime('%d-%b-%Y') if finish_after else 'N/A'}**, "
            f"an impact of **{impact_days} working days** on the critical path."
        )
    elif impact_days == 0:
        parts.append(
            f"The project completion date remains unchanged at "
            f"**{finish_before.strftime('%d-%b-%Y') if finish_before else 'N/A'}**. "
            f"The delay was absorbed by available float."
        )
    else:
        parts.append(
            f"The project completion date remains "
            f"**{finish_after.strftime('%d-%b-%Y') if finish_after else 'N/A'}**."
        )

    # Float
    if float_before is not None:
        parts.append(
            f"Float analysis: the affected activity had **{float_before}d** of total float "
            f"before this event"
            + (f" (now **{float_after}d**)." if float_after is not None else ".")
            + (f" Float consumed: **{float_consumed}d**." if float_consumed > 0 else "")
        )

    # EOT
    if eot_entitled > 0:
        parts.append(
            f"**EOT entitled: {eot_entitled} working days.** "
            f"Cumulative EOT: **{cumulative_eot} working days.**"
        )
    elif evt.responsibility == "contractor" and impact_days > 0:
        parts.append(
            f"**No EOT entitled** — contractor-responsible delay. "
            f"Culpable delay of {impact_days} working days."
        )
    else:
        parts.append("No EOT arising from this event.")

    # Concurrency
    if concurrency_note:
        parts.append(f"*Concurrency: {concurrency_note}*")

    return "\n\n".join(parts)
