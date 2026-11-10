from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, model_validator


class RunTiaRequest(BaseModel):
    project_id: str
    baseline_id: str | None = None
    delay_event_ids: list[str] | None = None
    use_current_schedule: bool = False

    @model_validator(mode="after")
    def validate_schedule_source(self) -> RunTiaRequest:
        if self.use_current_schedule and self.baseline_id is not None:
            raise ValueError("Choose either a baseline or the current schedule")
        return self


class ActivityImpact(BaseModel):
    """Per-activity transparency for a single delay event.

    Surfaces the actual pre/post early-start dates the CPM computed for
    each affected activity so the user can SEE why an activity did or
    didn't move — instead of having to take the headline "0 of N
    rescheduled" narrative on faith. Critical for trust when a delay
    appears to have no impact: the user can immediately tell whether
    each affected activity was pinned (completed / in-progress) or
    simply outside the delay window.
    """

    id: str
    code: str
    name: str
    status: str  # COMPLETE | IN_PROGRESS | NOT_STARTED
    pre_early_start: str | None = None
    post_early_start: str | None = None
    moved_days: int = 0  # working days, in this activity's calendar
    pinned: bool = False  # true if the activity's ES couldn't move
    pinned_reason: str | None = None  # human-readable why
    pre_total_float: int = 0
    post_total_float: int = 0
    float_consumed: int = 0
    pre_critical: bool = False
    post_critical: bool = False
    # Explicit categorisation of why an activity did or didn't drive impact.
    # Drives the structured "no-impact breakdown" the web UI shows under the
    # narrative when impact_days = 0. One of:
    #   - "impacted_finish"        moved AND on/became critical → drove
    #                              the project finish push
    #   - "moved_no_finish"        moved > 0 but parallel path absorbed it
    #   - "float_absorbed"         moved = 0, float_consumed > 0 (float
    #                              bought time without the row moving)
    #   - "complete"               status=COMPLETE → pinned to actuals
    #   - "in_progress_pinned"     IN_PROGRESS + no data_date → legacy pin
    #   - "starts_after_window"    NOT_STARTED, planned ES is past the
    #                              delay window's end
    #   - "finishes_before_window" NOT_STARTED, planned EF is before the
    #                              delay window's start
    #   - "unknown"                fallback (should never fire — a
    #                              non-zero count means we missed a bucket)
    no_impact_reason: str = "unknown"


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
    # Range across the affected activities. float_consumed (min-based,
    # conservative) is UNCHANGED for compatibility; these expose the
    # spread when affected activities carry heterogeneous float.
    # Optional + None so older engine responses/tests keep parsing.
    float_consumed_min: int | None = None
    float_consumed_max: int | None = None
    eot_entitled: int
    eot_reason: str
    concurrent_with: list[str]
    concurrency_note: str
    narrative: str
    # Per-activity transparency (added so users can see WHY a delay
    # produced 0d EOT instead of having to guess from the narrative).
    # Optional + defaults to empty list so older frontends don't break.
    activity_impacts: list[ActivityImpact] = []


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
    schedule_source: Literal["baseline", "current"] | None = None
    baseline_finish: str | None = None
    impacted_finish: str | None = None
    total_employer_delay: int = 0
    total_contractor_delay: int = 0
    total_neutral_delay: int = 0
    net_eot: int = 0
    delay_impacts: list[DelayImpactResponse] = []
    waterfall_steps: list[WaterfallStep] = []
    errors: list[str] = []
    # Non-fatal issues the user should see: skipped events (no start
    # date / non-positive duration) and modelling gaps (hard date
    # constraints the engine ignores). Additive — old clients unaffected.
    warnings: list[str] = []
    # Provenance of the data date the TIA actually used. "project" =
    # Project.dataDate was set; "derived_actuals" = derived from actual
    # start/finish dates; "today" = no signal at all. Lets the UI say
    # "TIA used data date X — set the Project data date to override".
    data_date: str | None = None
    data_date_source: str | None = None
    # Critical-path activity ID sets + per-activity dates for the Gantt.
    # Optional so older callers that don't need them aren't forced to handle
    # the extra payload; frontends that DO use them fall back to the
    # client-side simulator when absent.
    baseline_critical_ids: list[str] = []
    impacted_critical_ids: list[str] = []
    baseline_activity_dates: list[ActivityDates] = []
    impacted_activity_dates: list[ActivityDates] = []
    activity_shifts: list[ActivityShift] = []
