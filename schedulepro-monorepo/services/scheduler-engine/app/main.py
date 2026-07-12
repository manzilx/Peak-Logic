from dotenv import load_dotenv
# override=True so an empty DEEPSEEK_API_KEY="" inherited from the parent
# shell can't shadow the real key in .env — several AI endpoints silently
# 401 when that happens, and the frontend falls back to keyword matching
# with no UI hint.
load_dotenv(override=True)

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes.ai import router as ai_router
from app.api.routes.cpm import router as cpm_router
from app.api.routes.diagnostics import router as diagnostics_router
from app.api.routes.generate_schedule import router as generate_schedule_router
from app.api.routes.health import router as health_router
from app.api.routes.monte_carlo import router as monte_carlo_router
from app.api.routes.optioneering import router as optioneering_router
from app.api.routes.optimizer import router as optimizer_router
from app.api.routes.resource_leveling import router as resource_leveling_router
from app.api.routes.tia import router as tia_router

app = FastAPI(title="SchedulePro Scheduler Engine", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(health_router)
app.include_router(cpm_router, prefix="/cpm", tags=["cpm"])
app.include_router(tia_router, prefix="/tia", tags=["tia"])
app.include_router(monte_carlo_router, prefix="/monte-carlo", tags=["monte-carlo"])
app.include_router(optioneering_router, prefix="/optioneering", tags=["optioneering"])
app.include_router(resource_leveling_router, prefix="/resource-leveling", tags=["resource-leveling"])
app.include_router(optimizer_router, prefix="/optimizer", tags=["optimizer"])
app.include_router(ai_router, prefix="/ai", tags=["ai"])
app.include_router(generate_schedule_router, prefix="/ai", tags=["ai"])
app.include_router(diagnostics_router, prefix="/diagnostics", tags=["diagnostics"])
