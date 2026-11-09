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


class DelayImpactResponse(BaseModel):
    delay_event_id: int
    delay_event_name: str
    responsibility: str
    category: str
    delay_type: str
    start_date: str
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
