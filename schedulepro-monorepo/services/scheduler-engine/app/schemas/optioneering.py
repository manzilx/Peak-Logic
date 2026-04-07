from __future__ import annotations

from pydantic import BaseModel


class RunOptioneeringRequest(BaseModel):
    project_id: str
    baseline_id: str | None = None
    max_scenarios: int = 300
    weight_schedule: float = 0.5
    weight_cost: float = 0.3
    weight_risk: float = 0.2


class MutationResponse(BaseModel):
    activity_id: int
    activity_code: str
    activity_name: str
    mutation_type: str
    description: str
    original_value: float
    new_value: float
    compression_pct: float
    cost_factor: float


class ScenarioResponse(BaseModel):
    id: int
    name: str
    mutations: list[MutationResponse]
    project_finish: str | None = None
    days_saved: int
    critical_count: int
    avg_float: float
    min_float: int
    cost_score: float
    risk_score: float
    schedule_score: float
    overall_score: float
    strategy: str


class CriticalActivityResponse(BaseModel):
    id: int
    code: str
    name: str
    duration: int
    total_float: int | None = None


class RunOptioneeringResponse(BaseModel):
    project_id: str
    status: str
    baseline_finish: str | None = None
    total_generated: int = 0
    total_evaluated: int = 0
    elapsed_seconds: float = 0.0
    max_possible_compression: int = 0
    scenarios: list[ScenarioResponse] = []
    critical_activities: list[CriticalActivityResponse] = []
    errors: list[str] = []
