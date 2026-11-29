from dotenv import load_dotenv
# override=True so an empty DEEPSEEK_API_KEY="" inherited from the parent
# shell can't shadow the real key in .env — several AI endpoints silently
# 401 when that happens, and the frontend falls back to keyword matching
# with no UI hint.
load_dotenv(override=True)

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.authorization import require_engine_token
from app.api.compute import router as compute_router
from app.api.routes.ai import router as ai_router
from app.api.routes.diagnostics import router as diagnostics_router
from app.api.routes.generate_schedule import router as generate_schedule_router
from app.api.routes.health import router as health_router

app = FastAPI(title="SchedulePro Scheduler Engine", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(health_router)
app.include_router(compute_router)
app.include_router(ai_router, prefix="/ai", tags=["ai"])
app.include_router(generate_schedule_router, prefix="/ai", tags=["ai"])
app.include_router(
    diagnostics_router,
    prefix="/diagnostics",
    tags=["diagnostics"],
    dependencies=[Depends(require_engine_token)],
)
