import logging

from fastapi import APIRouter, HTTPException

from app.schemas.diagnostics import ScheduleQualityRequest, ScheduleQualityResponse
from app.services.schedule_quality_service import run_schedule_quality

router = APIRouter()
logger = logging.getLogger(__name__)


@router.post("/schedule", response_model=ScheduleQualityResponse)
def schedule_quality_endpoint(
    payload: ScheduleQualityRequest,
) -> ScheduleQualityResponse:
    try:
        return run_schedule_quality(payload)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except Exception as error:
        logger.exception(
            "Schedule quality endpoint failed for project %s",
            payload.project_id,
        )
        raise HTTPException(
            status_code=500,
            detail=f"{type(error).__name__}: {error}",
        ) from error
