from fastapi import APIRouter, Depends

from app.api.authorization import require_engine_token, require_legacy_access
from app.api.routes import cpm, monte_carlo, optioneering, optimizer, resource_leveling, tia

router = APIRouter(dependencies=[Depends(require_engine_token)])
router.include_router(cpm.router, prefix="/cpm", tags=["cpm"])
router.include_router(tia.router, prefix="/tia", tags=["tia"])

for module, name in (
    (monte_carlo, "monte-carlo"),
    (optioneering, "optioneering"),
    (resource_leveling, "resource-leveling"),
    (optimizer, "optimizer"),
):
    router.include_router(
        module.router, prefix=f"/{name}", tags=[name],
        dependencies=[Depends(require_legacy_access)],
    )
