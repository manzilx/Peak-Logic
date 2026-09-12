import logging

from fastapi import APIRouter, HTTPException

from app.schemas.tia import RunTiaRequest, RunTiaResponse
from app.services.postgres_tia_service import run_tia_postgres

router = APIRouter()
logger = logging.getLogger(__name__)


def _is_legacy_id(val: str) -> bool:
    """Legacy SQLite IDs are numeric; Postgres CUIDs are not."""
    return val.isdigit()


@router.post("/run", response_model=RunTiaResponse)
def run_tia_endpoint(payload: RunTiaRequest) -> RunTiaResponse:
    # Raised BEFORE the try: the broad `except Exception` below would
    # otherwise re-wrap this 400 as a 500.
    if _is_legacy_id(payload.project_id):
        raise HTTPException(
            status_code=400,
            detail="Legacy numeric project ids are no longer supported",
        )

    try:
        return run_tia_postgres(payload)
    except ValueError as error:
        # Caller-fixable: bad project id, missing baseline, etc.
        raise HTTPException(status_code=400, detail=str(error)) from error
    except Exception as error:
        # Anything else is an engine bug. Log the traceback so we can fix it,
        # and return a useful message to the UI instead of an opaque 500.
        logger.exception("TIA endpoint failed for project %s", payload.project_id)
        raise HTTPException(
            status_code=500,
            detail=f"{type(error).__name__}: {error}",
        ) from error
