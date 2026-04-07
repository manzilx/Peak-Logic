from fastapi import APIRouter, HTTPException

from app.schemas.optioneering import RunOptioneeringRequest, RunOptioneeringResponse
from app.services.optioneering_service import run_optioneering

router = APIRouter()


@router.post("/run", response_model=RunOptioneeringResponse)
def run_optioneering_endpoint(payload: RunOptioneeringRequest) -> RunOptioneeringResponse:
    try:
        return run_optioneering(payload)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
