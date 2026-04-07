from __future__ import annotations

from pydantic import BaseModel


class RunResourceLevelingRequest(BaseModel):
    project_id: str
    max_shift_days: int = 0
    apply_shifts: bool = False


class ShiftResponse(BaseModel):
    activity_id: int
    activity_code: str
    activity_name: str
    shift_days: int
    available_float: int | None = None
    original_start: str
    new_start: str
    original_finish: str
    new_finish: str
    reason: str


class RunResourceLevelingResponse(BaseModel):
    project_id: str
    status: str
    before_overallocations: int = 0
    after_overallocations: int = 0
    before_peak: dict[str, float] = {}
    after_peak: dict[str, float] = {}
    project_finish_before: str | None = None
    project_finish_after: str | None = None
    activities_shifted: int = 0
    total_shift_days: int = 0
    shifts: list[ShiftResponse] = []
    errors: list[str] = []
