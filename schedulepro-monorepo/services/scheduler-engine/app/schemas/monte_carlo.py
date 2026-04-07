from __future__ import annotations

from pydantic import BaseModel


class RunMonteCarloRequest(BaseModel):
    project_id: str
    iterations: int = 1000
    uncertainty: float = 0.3
    seed: int | None = None


class CriticalityEntry(BaseModel):
    activity_id: int
    activity_code: str
    activity_name: str
    criticality_index: float
    sensitivity_index: float


class RunMonteCarloResponse(BaseModel):
    project_id: str
    status: str
    iterations: int = 0
    deterministic_finish: str | None = None
    p50_finish: str | None = None
    p80_finish: str | None = None
    p95_finish: str | None = None
    mean_finish: str | None = None
    std_dev_days: float = 0.0
    criticality: list[CriticalityEntry] = []
    errors: list[str] = []
