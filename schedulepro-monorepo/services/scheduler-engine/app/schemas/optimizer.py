from __future__ import annotations

from pydantic import BaseModel


# ── What-If ─────────────────────────────────────

class DurationChange(BaseModel):
    activity_id: str
    new_duration: int


class RunWhatIfRequest(BaseModel):
    project_id: str
    duration_changes: list[DurationChange] | None = None
    delay_activity_id: str | None = None
    delay_days: int = 0


class ChangeDetail(BaseModel):
    type: str
    activity_id: int
    code: str
    name: str
    old_value: str
    new_value: str


class AffectedActivity(BaseModel):
    code: str
    name: str
    original_finish: str
    new_finish: str
    delta_days: int
    is_critical: bool


class RunWhatIfResponse(BaseModel):
    project_id: str
    status: str
    scenario_name: str = ""
    original_finish: str | None = None
    new_finish: str | None = None
    finish_delta_days: int = 0
    critical_path_changed: bool = False
    new_critical_count: int = 0
    changes: list[ChangeDetail] = []
    affected_activities: list[AffectedActivity] = []
    errors: list[str] = []


# ── Crash Analysis ──────────────────────────────

class GetCrashOptionsRequest(BaseModel):
    project_id: str
    max_crash_pct: float = 0.3


class CrashOptionResponse(BaseModel):
    activity_id: int
    activity_code: str
    activity_name: str
    current_duration: int
    crashed_duration: int
    days_saved: int
    cost_per_day: float
    total_crash_cost: float
    is_critical: bool
    successors: int


class GetCrashOptionsResponse(BaseModel):
    project_id: str
    status: str
    options: list[CrashOptionResponse] = []
    errors: list[str] = []
