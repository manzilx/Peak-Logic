import logging

from fastapi import APIRouter, HTTPException

from app.api.authorization import is_legacy_project_id, require_project_access
from app.schemas.tia import RunTiaRequest, RunTiaResponse
from app.services.postgres_tia_service import run_tia_postgres

router = APIRouter()
logger = logging.getLogger(__name__)


@router.post("/run", response_model=RunTiaResponse)
def run_tia_endpoint(payload: RunTiaRequest) -> RunTiaResponse:
    # Raised BEFORE the try: the broad `except Exception` below would
    # otherwise re-wrap this 400 as a 500.
    if is_legacy_project_id(payload.project_id):
        raise HTTPException(
            status_code=400,
            detail="Legacy numeric project ids are no longer supported",
        )
    require_project_access(payload.project_id)
    try:
        return run_tia_postgres(payload)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except HTTPException:
        raise
    except Exception as error:
        logger.exception("TIA endpoint failed for project %s", payload.project_id)
        raise HTTPException(status_code=500, detail="TIA calculation failed") from error
