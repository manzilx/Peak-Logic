"""Schemas for AI-enhanced TIA analysis."""

from __future__ import annotations

from pydantic import BaseModel


class EnhanceTiaRequest(BaseModel):
    project_id: str
    tia_result: dict  # Raw TIA result JSON


class EnhanceTiaResponse(BaseModel):
    executive_summary: str
    eot_recommendation: str
    risk_assessment: str
    per_event_narratives: list[dict]  # [{event_name, enhanced_narrative}]
