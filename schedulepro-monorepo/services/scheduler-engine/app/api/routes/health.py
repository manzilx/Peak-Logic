from fastapi import APIRouter

from app.schemas.health import HealthResponse
from app.services.rag_service import GROK_MODEL, GROK_GENERATION_MODEL, GROK_REASONING_MODEL

router = APIRouter(tags=["health"])


@router.get("/health", response_model=HealthResponse)
def get_health() -> HealthResponse:
    return HealthResponse(
        service="scheduler-engine",
        status="ok",
        version="0.0.0",
    )


@router.get("/health/config")
def get_config():
    """Return active model config for debugging."""
    return {
        "chat_model": GROK_MODEL,
        "generation_model": GROK_GENERATION_MODEL,
        "reasoning_model": GROK_REASONING_MODEL,
    }
