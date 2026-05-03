from __future__ import annotations

from pydantic import BaseModel


class RunTiaRequest(BaseModel):
    project_id: str
    baseline_id: str | None = None
    delay_event_ids: list[str] | None = None


class DelayImpactResponse(BaseModel):
    delay_event_id: int
    delay_event_name: str
    responsibility: str
    category: str
    delay_type: str
    # Allow None: a delay event with a null start_date in the DB would
    # otherwise trip Pydantic and fail the whole TIA response.
    start_date: str | None = None
    duration_days: int
    affected_activity_codes: list[str]
    project_finish_before: str | None = None
    project_finish_after: str | None = None
    impact_days: int
    was_critical: bool
    float_before: int | None = None
    float_after: int | None = None
    float_consumed: int
    eot_entitled: int
    eot_reason: str
    concurrent_with: list[str]
    concurrency_note: str
    narrative: str


class WaterfallStep(BaseModel):
    event_name: str
    delta_days: int
    responsibility: str


class ActivityDates(BaseModel):
    """Per-activity ES/EF pair from a CPM pass.

    Used to render the Critical Path Impact Gantt from the backend's own CPM
    result rather than a client-side simulator — so the visual bars can't
    drift from the headline numbers.
    """

    id: str
    early_start: str | None = None
    early_finish: str | None = None


class ActivityShift(BaseModel):
    """Signed working-day shift of a single activity from baseline → scenario.

    Computed server-side using the activity's OWN calendar (mirrors the
    backend CPM engine), so per-row "+Nd" labels on the Gantt match the
    headline Net EOT / Total Slip even when activities use different
    calendars from the project default (e.g. a Mon–Fri engineering
    calendar vs. a Mon–Sat construction calendar).
    """

    id: str
    shift_days: int  # positive = pushed later, negative = pulled earlier


class RunTiaResponse(BaseModel):
    project_id: str
    status: str
    baseline_finish: str | None = None
    impacted_finish: str | None = None
    total_employer_delay: int = 0
    total_contractor_delay: int = 0
    total_neutral_delay: int = 0
    net_eot: int = 0
    delay_impacts: list[DelayImpactResponse] = []
    waterfall_steps: list[WaterfallStep] = []
    errors: list[str] = []
    # Critical-path activity ID sets + per-activity dates for the Gantt.
    # Optional so older callers that don't need them aren't forced to handle
    # the extra payload; frontends that DO use them fall back to the
    # client-side simulator when absent.
    baseline_critical_ids: list[str] = []
    impacted_critical_ids: list[str] = []
    baseline_activity_dates: list[ActivityDates] = []
    impacted_activity_dates: list[ActivityDates] = []
    activity_shifts: list[ActivityShift] = []
