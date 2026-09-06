import logging

from fastapi import APIRouter, Response
from sqlalchemy import text

from app.adapters.postgres_runtime import postgres_session_factory
from app.schemas.health import HealthResponse
from app.services.rag_service import DEEPSEEK_MODEL, DEEPSEEK_GENERATION_MODEL, DEEPSEEK_REASONING_MODEL

logger = logging.getLogger(__name__)

router = APIRouter(tags=["health"])


def _check_database() -> tuple[bool, str | None]:
    """Ping Postgres with a trivial query. Returns (ok, error_message)."""
    session = None
    try:
        # Acquiring the factory can itself raise (create_engine / a bad
        # DB_CONNECT_TIMEOUT_SECONDS), so it lives inside the try — a probe
        # must return "down", never bubble a 500.
        factory = postgres_session_factory()
        session = factory()
        session.execute(text("SELECT 1"))
        return True, None
    except Exception as e:
        error = f"{type(e).__name__}: {e}"[:200]
        logger.warning("Database health probe failed: %s", error)
        return False, error
    finally:
        if session is not None:
            session.close()


@router.get("/health", response_model=HealthResponse)
def get_health(response: Response) -> HealthResponse:
    ok, _error = _check_database()
    # status stays within {"ok","degraded","down"} — a Node worker parses
    # this body with a zod enum and throws on any other string.
    if not ok:
        response.status_code = 503
        return HealthResponse(
            service="scheduler-engine",
            status="down",
            version="0.0.0",
        )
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
