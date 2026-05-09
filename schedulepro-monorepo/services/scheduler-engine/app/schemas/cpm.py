from datetime import date

from pydantic import BaseModel


class RunCpmRequest(BaseModel):
    project_id: str


class RunCpmResponse(BaseModel):
    project_id: str
    status: str
    project_finish: str | None = None
    errors: list[str] | None = None


# ──────────────────────────────────────────────────────────────
# Stateless / inline CPM (used by the Build-from-Scratch wizard's
# live editor and any other UI that wants ES/EF/LS/LF without
# persisting the schedule first).
# ──────────────────────────────────────────────────────────────


class InlineActivity(BaseModel):
    id: str
    duration: int = 0
    calendar_id: str | None = None
    actual_start: date | None = None
    actual_finish: date | None = None
    planned_start: date | None = None
    constraint_type: str | None = None
    constraint_date: date | None = None
    status: str | None = None
    percent_complete: float | None = None


class InlineDependency(BaseModel):
    predecessor_id: str
    successor_id: str
    type: str = "FS"  # FS / SS / FF / SF
    lag_days: int = 0


class InlineCalendar(BaseModel):
    id: str | None = None
    work_days: int = 63  # bitmask: Mon=1 … Sun=64. 63 = Mon-Sat, 31 = Mon-Fri.
    holidays: list[date] = []
    extra_work_days: list[date] = []


class RunInlineCpmRequest(BaseModel):
    activities: list[InlineActivity]
    dependencies: list[InlineDependency]
    calendars: list[InlineCalendar] = []
    project_start: date
    data_date: date | None = None


class InlineActivityResult(BaseModel):
    id: str
    early_start: date | None = None
    early_finish: date | None = None
    late_start: date | None = None
    late_finish: date | None = None
    total_float: int = 0
    free_float: int = 0
    is_critical: bool = False


class RunInlineCpmResponse(BaseModel):
    status: str
    project_finish: date | None = None
    activities: list[InlineActivityResult] = []
    errors: list[str] = []
