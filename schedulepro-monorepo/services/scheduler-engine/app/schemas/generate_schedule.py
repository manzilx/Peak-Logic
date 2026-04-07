"""Pydantic schemas for AI schedule generation."""

from __future__ import annotations

from pydantic import BaseModel


class ScopePackage(BaseModel):
    name: str
    included: bool = True
    customer_scope: bool = False  # True = on customer scope (excluded from our schedule)


class GenerateScheduleRequest(BaseModel):
    project_type: str  # e.g. "coal_thermal", "hydro", "solar", "wind", "oil_gas", "fgd"
    project_name: str
    scope_packages: list[ScopePackage] = []
    duration_months: int = 36
    notes: str = ""  # extra context from user


class WbsItem(BaseModel):
    code: str
    name: str
    parent_code: str | None = None


class ActivityItem(BaseModel):
    code: str
    name: str
    wbs_code: str
    duration: int  # working days
    activity_type: str = "task"  # task | milestone


class DependencyItem(BaseModel):
    predecessor_code: str
    successor_code: str
    dep_type: str = "FS"  # FS | SS | FF | SF
    lag: int = 0


class GenerateScheduleResponse(BaseModel):
    project_name: str
    project_type: str
    wbs: list[WbsItem]
    activities: list[ActivityItem]
    dependencies: list[DependencyItem]
    total_activities: int
    total_dependencies: int
