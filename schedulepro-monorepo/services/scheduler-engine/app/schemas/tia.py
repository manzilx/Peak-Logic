from __future__ import annotations

from datetime import date
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator


STANDARD_DELAY_TYPES = (
    "DURATION_EXTENSION",
    "LATE_START",
    "SUSPENSION",
    "ADDED_ACTIVITY",
)
# Inline-only what-if: set one activity's total duration. Not a delay
# event — it never creates or reduces entitlement.
DURATION_CHANGE = "DURATION_CHANGE"
RESPONSIBILITIES = ("EMPLOYER", "CONTRACTOR", "NEUTRAL")


class InlineDelayEvent(BaseModel):
    """An unsaved delay event sent with the request instead of loaded from the DB.

    Runs through the same TIA code path as a stored event. Never persisted.
    """

    name: str = Field(min_length=1)
    description: str = ""
    delay_type: str
    responsibility: str | None = None
    category: str = "OTHER"
    start_date: date | None = None
    duration_days: int | None = None  # working days
    new_duration: int | None = None  # DURATION_CHANGE only
    affected_activity_ids: list[str] = Field(min_length=1)

    @field_validator("delay_type")
    @classmethod
    def _upper_delay_type(cls, v: str) -> str:
        v = v.upper()
        if v not in STANDARD_DELAY_TYPES and v != DURATION_CHANGE:
            raise ValueError(f"unknown delay_type {v!r}")
        return v

    @field_validator("responsibility")
    @classmethod
    def _upper_responsibility(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.upper()
        if v not in RESPONSIBILITIES:
            raise ValueError(f"unknown responsibility {v!r}")
        return v

    @model_validator(mode="after")
    def _check_type_fields(self) -> "InlineDelayEvent":
        if self.delay_type == DURATION_CHANGE:
            if self.new_duration is None or self.new_duration < 1:
                raise ValueError("DURATION_CHANGE requires new_duration >= 1")
            if len(self.affected_activity_ids) != 1:
                raise ValueError(
                    "DURATION_CHANGE requires exactly one affected activity"
                )
            if self.duration_days is not None:
                raise ValueError("DURATION_CHANGE does not take duration_days")
        else:
            if self.responsibility is None:
                raise ValueError(f"{self.delay_type} requires responsibility")
            if self.duration_days is None:
                raise ValueError(f"{self.delay_type} requires duration_days")
            if self.new_duration is not None:
                raise ValueError(f"{self.delay_type} does not take new_duration")
        return self


class RunTiaRequest(BaseModel):
    project_id: str
    baseline_id: str | None = None
    # None or [] = every stored event on the project.
    delay_event_ids: list[str] | None = None
    include_stored_events: bool = True
    inline_events: list[InlineDelayEvent] | None = None
    use_current_schedule: bool = False

    @model_validator(mode="after")
    def _check_event_sources(self) -> "RunTiaRequest":
        if self.use_current_schedule and self.baseline_id is not None:
            raise ValueError("Choose either a baseline or the current schedule")
        if not self.include_stored_events:
            if not self.inline_events:
                raise ValueError(
                    "include_stored_events=False requires non-empty inline_events"
                )
            if self.delay_event_ids:
                raise ValueError(
                    "include_stored_events=False forbids delay_event_ids"
                )
        if any(ev.delay_type == DURATION_CHANGE for ev in self.inline_events or []):
            if self.include_stored_events:
                raise ValueError(
                    "DURATION_CHANGE requires include_stored_events=False"
                )
            if len(self.inline_events or []) != 1:
                raise ValueError(
                    "DURATION_CHANGE must be the only inline event"
                )
            if self.baseline_id != "__CURRENT__" and not self.use_current_schedule:
                raise ValueError('DURATION_CHANGE requires baseline_id="__CURRENT__"')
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

    For an IN_PROGRESS row `pre_early_start` / `post_early_start` are the
    REMAINING-work start, not the historic actual start: the actual start
    never moves, so it is the remaining work a delay can push. The Gantt's
    ActivityDates stay on ES/EF, where the historic start is the correct
    bar start.
    """

    id: str
    code: str
    name: str
    status: str  # COMPLETE | IN_PROGRESS | NOT_STARTED
    pre_early_start: str | None = None
    post_early_start: str | None = None
    # Signed working days, in this activity's BASE calendar, that its
    # movable start or its early finish moved — the larger positive shift
    # (a suspension can hold the start and push only the finish).
    moved_days: int = 0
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
    #   - "started_earlier"        suspension-window event paused the
    #                              activity, but a finish-driven link held
    #                              its finish, so its work was re-planned to
    #                              start earlier (moved < 0, finish unchanged)
    #   - "no_working_days_lost"   suspension-window event overlapping the
    #                              activity, but every day it covers was
    #                              already non-working or already suspended
    #                              by an earlier event
    #   - "unknown"                fallback (should never fire — a
    #                              non-zero count means we missed a bucket)
    no_impact_reason: str = "unknown"


class DelayImpactResponse(BaseModel):
    # The DelayEvent's own CUID (Postgres ids are strings, not ints) — the
    # response used to hardcode 0 here, so a client had no way to link an
    # impact row back to the event it came from.
    delay_event_id: str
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
    # Total duration scheduled in that pass.
    duration: int | None = None


class ActivityShift(BaseModel):
    """Signed working-day shift of a single activity from baseline → scenario.

    Computed server-side using the activity's OWN calendar (mirrors the
    backend CPM engine), so per-row "+Nd" labels on the Gantt match the
    headline Net EOT / Total Slip even when activities use different
    calendars from the project default (e.g. a Mon–Fri engineering
    calendar vs. a Mon–Sat construction calendar).

    Measured on the movable start. When the start did not move but the
    activity carries a suspension window and kept its duration, the
    early-finish shift is reported instead — a suspension that holds the
    start still pushes the finish.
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
    # Signed working days baseline_finish → impacted_finish in the project
    # default calendar. Negative when a what-if pulls the finish earlier.
    finish_delta_days: int | None = None
    delay_impacts: list[DelayImpactResponse] = []
    waterfall_steps: list[WaterfallStep] = []
    errors: list[str] = []
    # Non-fatal issues the user should see: skipped events (no start
    # date / non-positive duration) and modelling gaps (hard date
    # constraints the engine ignores). Additive — old clients unaffected.
    warnings: list[str] = []
    # Provenance of the data date the TIA actually SCHEDULED against — not
    # the loader's always-populated provenance date. One of:
    #   - "baseline_overlay"  a baseline was overlaid, so the actuals were
    #                         wiped and the CPM ran date-less (data_date None)
    #   - "derived_actuals"   derived from recorded actual start/finish dates
    #   - "none"              no baseline and no actuals, so no data date
    # "project" and "today" are no longer emitted: the engine never
    # schedules against Project.dataDate (the compute worker stamps it with
    # `now`) nor against today. Lets the UI say "TIA used data date X".
    data_date: str | None = None
    data_date_source: str | None = None
    # Critical-path activity ID sets + per-activity dates for the Gantt.
    # Optional so older callers that don't need them aren't forced to handle
    # the extra payload; the web's Critical Path Impact chart draws nothing
    # without them.
    baseline_critical_ids: list[str] = []
    impacted_critical_ids: list[str] = []
    baseline_activity_dates: list[ActivityDates] = []
    impacted_activity_dates: list[ActivityDates] = []
    activity_shifts: list[ActivityShift] = []
