from dotenv import load_dotenv
load_dotenv()  # Load .env before anything else

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.compute import router as compute_router
from app.api.routes.ai import router as ai_router
from app.api.routes.generate_schedule import router as generate_schedule_router
from app.api.routes.health import router as health_router

app = FastAPI(title="SchedulePro Scheduler Engine", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(health_router)
app.include_router(compute_router)
app.include_router(ai_router, prefix="/ai", tags=["ai"])
app.include_router(generate_schedule_router, prefix="/ai", tags=["ai"])
