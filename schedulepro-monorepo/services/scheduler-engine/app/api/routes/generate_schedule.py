"""AI-powered schedule generation endpoint using DeepSeek."""

from __future__ import annotations

import json
import logging

from fastapi import APIRouter, HTTPException

from app.schemas.generate_schedule import (
    GenerateScheduleRequest,
    GenerateScheduleResponse,
)
from app.services.rag_service import _get_deepseek, DEEPSEEK_GENERATION_MODEL

router = APIRouter()
logger = logging.getLogger(__name__)


def _build_prompt(req: GenerateScheduleRequest) -> str:
    """Build the LLM prompt for schedule generation."""

    scope_lines = ""
    if req.scope_packages:
        included = [
            sp for sp in req.scope_packages if sp.included and not sp.customer_scope
        ]
        customer = [sp for sp in req.scope_packages if sp.customer_scope]
        excluded = [
            sp
            for sp in req.scope_packages
            if not sp.included and not sp.customer_scope
        ]

        if included:
            scope_lines += "INCLUDED scope packages (generate activities for these):\n"
            scope_lines += "\n".join(f"  - {sp.name}" for sp in included) + "\n\n"
        if customer:
            scope_lines += "ON CUSTOMER SCOPE (do NOT generate activities, but add interface milestones):\n"
            scope_lines += "\n".join(f"  - {sp.name}" for sp in customer) + "\n\n"
        if excluded:
            scope_lines += "EXCLUDED packages (ignore completely):\n"
            scope_lines += "\n".join(f"  - {sp.name}" for sp in excluded) + "\n\n"

    notes_section = ""
    if req.notes:
        notes_section = f"\nAdditional context from user:\n{req.notes}\n"

    return f"""You are an expert CPM scheduler for large EPC construction/infrastructure projects.
Generate a realistic CPM schedule for the following project:

PROJECT TYPE: {req.project_type}
PROJECT NAME: {req.project_name}
TARGET DURATION: {req.duration_months} months
{scope_lines}{notes_section}
REQUIREMENTS:
1. Generate a hierarchical WBS (Work Breakdown Structure) with 2-3 levels.
   - Level 1: Major phases/areas (e.g., "Engineering", "Procurement", "Construction", "Commissioning")
   - Level 2: Disciplines/systems within each phase
   - Level 3 (optional): Sub-systems or work packages

2. Generate activities under each WBS node. Each activity should have:
   - A unique code (format: XXXX-YYYY where XXXX is WBS prefix, YYYY is sequence)
   - A descriptive name
   - Duration in working days (realistic for the scope)
   - Type: "task" or "milestone" (milestones have 0 duration)

3. Generate dependencies (predecessor-successor relationships):
   - Use FS (Finish-to-Start), SS (Start-to-Start), FF (Finish-to-Finish), SF (Start-to-Finish)
   - Include lag days where appropriate
   - Ensure logical construction sequence
   - Create a connected network (no orphan activities)

4. Include key milestones:
   - Project Start, Engineering Complete, Material on Site, Mechanical Completion,
     First Synchronization/First Fire/First Output (as applicable), Performance Test, COD

5. For customer scope items, add only interface milestones (0-day milestones marking handover points).

6. Generate 50-200 activities depending on project complexity.

RESPOND IN JSON with exactly this structure:
{{
  "wbs": [
    {{"code": "ENG", "name": "Engineering", "parent_code": null}},
    {{"code": "ENG.CIV", "name": "Civil Engineering", "parent_code": "ENG"}}
  ],
  "activities": [
    {{"code": "ENG-0010", "name": "Detailed Design - Boiler Island", "wbs_code": "ENG.CIV", "duration": 60, "activity_type": "task"}},
    {{"code": "MS-0010", "name": "Engineering Complete", "wbs_code": "ENG", "duration": 0, "activity_type": "milestone"}}
  ],
  "dependencies": [
    {{"predecessor_code": "ENG-0010", "successor_code": "ENG-0020", "dep_type": "FS", "lag": 0}}
  ]
}}

Generate a COMPLETE, realistic schedule now."""


@router.post("/generate-schedule", response_model=GenerateScheduleResponse)
def generate_schedule_endpoint(payload: GenerateScheduleRequest):
    """Use DeepSeek AI to generate a full CPM schedule from project type and scope."""
    try:
        prompt = _build_prompt(payload)

        deepseek = _get_deepseek()
        logger.info("Generating schedule with model=%s", DEEPSEEK_GENERATION_MODEL)
        response = deepseek.chat.completions.create(
            model=DEEPSEEK_GENERATION_MODEL,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.3,
            max_tokens=16000,
            response_format={"type": "json_object"},
            # Structured JSON output — thinking would burn the budget
            # and truncate it (see rag_service.py module docstring).
            extra_body={"thinking": {"type": "disabled"}},
        )

        result_text = response.choices[0].message.content
        result = json.loads(result_text)

        wbs = result.get("wbs", [])
        activities = result.get("activities", [])
        dependencies = result.get("dependencies", [])

        return GenerateScheduleResponse(
            project_name=payload.project_name,
            project_type=payload.project_type,
            wbs=wbs,
            activities=activities,
            dependencies=dependencies,
            total_activities=len(activities),
            total_dependencies=len(dependencies),
        )
    except json.JSONDecodeError as e:
        logger.error("Failed to parse DeepSeek response: %s", e)
        raise HTTPException(
            status_code=502, detail="AI returned invalid JSON"
        ) from e
    except Exception as e:
        logger.error("Schedule generation failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e)) from e
