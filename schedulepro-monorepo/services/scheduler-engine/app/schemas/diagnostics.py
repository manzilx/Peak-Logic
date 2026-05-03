from __future__ import annotations

from pydantic import BaseModel


class ScheduleQualityRequest(BaseModel):
    project_id: str


class FloatBucket(BaseModel):
    label: str
    min_days: int | None = None
    max_days: int | None = None
    count: int


class OpenEndActivity(BaseModel):
    id: str
    code: str
    name: str
    early_finish: str | None = None
    total_float_days: int


class ScheduleQualityResponse(BaseModel):
    project_id: str
    status: str  # "completed" | "failed"
    errors: list[str] = []

    # Top-line
    activity_count: int = 0
    completed_count: int = 0   # already-finished work (status=COMPLETE or actuals set)
    remaining_count: int = 0   # everything else
    project_finish: str | None = None

    # Critical path coverage — a healthy schedule typically has 5–25% of
    # remaining activities on (or near) the critical path. Tiny coverage
    # often means the network is missing successor links and float is
    # artificially huge. We expose both totals (incl. completed work,
    # which is float==0 by definition) and remaining-only (the meaningful
    # forward-looking number).
    critical_count: int = 0
    critical_pct: float = 0.0
    remaining_critical_count: int = 0
    remaining_critical_pct: float = 0.0

    # Open ends — activities with no successor at all. Every schedule should
    # converge on a single "project complete" milestone. Any other activity
    # without a successor inherits the project finish as its late finish,
    # and its float balloons to fill the gap. This is the #1 cause of
    # absurdly high float values in EPC P6 imports.
    open_end_count: int = 0
    open_ends: list[OpenEndActivity] = []  # capped at 50

    # Float distribution
    float_buckets: list[FloatBucket] = []
    avg_float_days: float = 0.0
    median_float_days: float = 0.0
    max_float_days: int = 0
    suspicious_high_float_count: int = 0  # > 200 working days

    # Plain-English warnings & recommendations the UI can surface verbatim.
    warnings: list[str] = []
