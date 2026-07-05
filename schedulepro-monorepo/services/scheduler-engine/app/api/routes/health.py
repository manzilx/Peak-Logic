from fastapi import APIRouter

from app.schemas.health import HealthResponse
from app.services.rag_service import DEEPSEEK_MODEL, DEEPSEEK_GENERATION_MODEL, DEEPSEEK_REASONING_MODEL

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
        "chat_model": DEEPSEEK_MODEL,
        "generation_model": DEEPSEEK_GENERATION_MODEL,
        "reasoning_model": DEEPSEEK_REASONING_MODEL,
    }
