from fastapi import APIRouter

from app.api.authorization import is_legacy_project_id, require_legacy_access, require_project_access
from app.schemas.cpm import RunCpmRequest, RunCpmResponse
from app.services.cpm_service import run_cpm as run_cpm_legacy
from app.services.postgres_cpm_service import run_cpm_postgres

router = APIRouter()


@router.post("/run", response_model=RunCpmResponse)
def run_cpm_endpoint(payload: RunCpmRequest) -> RunCpmResponse:
    """Run CPM calculation.

    Accepts either:
      - A Prisma CUID project ID (e.g. "demo-project") → runs against Postgres
      - A numeric legacy project ID (e.g. "4") → runs against SQLite
    """
    if is_legacy_project_id(payload.project_id):
        require_legacy_access()
        return run_cpm_legacy(payload)
    require_project_access(payload.project_id)
    return run_cpm_postgres(payload)
