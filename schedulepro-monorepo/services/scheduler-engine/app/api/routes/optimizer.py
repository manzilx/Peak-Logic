from fastapi import APIRouter, HTTPException

from app.schemas.optimizer import (
    GetCrashOptionsRequest,
    GetCrashOptionsResponse,
    RunWhatIfRequest,
    RunWhatIfResponse,
)
from app.services.optimizer_service import get_crash_options, run_what_if

router = APIRouter()


@router.post("/what-if", response_model=RunWhatIfResponse)
def run_what_if_endpoint(payload: RunWhatIfRequest) -> RunWhatIfResponse:
    try:
        return run_what_if(payload)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@router.post("/crash-options", response_model=GetCrashOptionsResponse)
def get_crash_options_endpoint(payload: GetCrashOptionsRequest) -> GetCrashOptionsResponse:
    try:
        return get_crash_options(payload)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
