import logging

from fastapi import APIRouter, HTTPException

from app.api.authorization import is_legacy_project_id, require_legacy_access, require_project_access
from app.schemas.tia import RunTiaRequest, RunTiaResponse
from app.services.tia_service import run_tia as run_tia_legacy
from app.services.postgres_tia_service import run_tia_postgres

router = APIRouter()
logger = logging.getLogger(__name__)


@router.post("/run", response_model=RunTiaResponse)
def run_tia_endpoint(payload: RunTiaRequest) -> RunTiaResponse:
    if is_legacy_project_id(payload.project_id):
        require_legacy_access()
        try:
            return run_tia_legacy(payload)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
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
