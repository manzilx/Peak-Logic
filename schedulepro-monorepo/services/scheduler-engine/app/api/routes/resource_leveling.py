from fastapi import APIRouter, HTTPException

from app.schemas.resource_leveling import RunResourceLevelingRequest, RunResourceLevelingResponse
from app.services.resource_leveling_service import run_resource_leveling

router = APIRouter()


@router.post("/run", response_model=RunResourceLevelingResponse)
def run_resource_leveling_endpoint(payload: RunResourceLevelingRequest) -> RunResourceLevelingResponse:
    try:
        return run_resource_leveling(payload)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
