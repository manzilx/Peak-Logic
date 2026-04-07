from fastapi import APIRouter, HTTPException

from app.schemas.cpm import RunCpmRequest, RunCpmResponse

router = APIRouter()


@router.post("/run", response_model=RunCpmResponse)
def run_cpm_endpoint(payload: RunCpmRequest) -> RunCpmResponse:
    """Run CPM calculation.

    Accepts either:
      - A Prisma CUID project ID (e.g. "demo-project") → runs against Postgres
      - A numeric legacy project ID (e.g. "4") → runs against SQLite
    """
    # Try numeric → legacy SQLite engine
    try:
        legacy_id = int(payload.project_id)
        from app.services.cpm_service import run_cpm as run_cpm_legacy
        return run_cpm_legacy(payload)
    except (ValueError, TypeError):
        pass

    # Non-numeric → Postgres engine
    try:
        from app.services.postgres_cpm_service import run_cpm_postgres
        return run_cpm_postgres(payload)
    except Exception as error:
        raise HTTPException(status_code=500, detail=str(error)) from error
