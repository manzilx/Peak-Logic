from fastapi import APIRouter, HTTPException

from app.schemas.monte_carlo import RunMonteCarloRequest, RunMonteCarloResponse
from app.services.monte_carlo_service import run_monte_carlo

router = APIRouter()


@router.post("/run", response_model=RunMonteCarloResponse)
def run_monte_carlo_endpoint(payload: RunMonteCarloRequest) -> RunMonteCarloResponse:
    try:
        return run_monte_carlo(payload)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
