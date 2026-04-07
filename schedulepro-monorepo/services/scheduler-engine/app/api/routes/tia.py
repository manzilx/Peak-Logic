from fastapi import APIRouter, HTTPException

from app.schemas.tia import RunTiaRequest, RunTiaResponse
from app.services.tia_service import run_tia as run_tia_legacy
from app.services.postgres_tia_service import run_tia_postgres

router = APIRouter()


def _is_legacy_id(val: str) -> bool:
    """Legacy SQLite IDs are numeric; Postgres CUIDs are not."""
    return val.isdigit()


@router.post("/run", response_model=RunTiaResponse)
def run_tia_endpoint(payload: RunTiaRequest) -> RunTiaResponse:
    try:
        if _is_legacy_id(payload.project_id):
            return run_tia_legacy(payload)
        else:
            return run_tia_postgres(payload)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
