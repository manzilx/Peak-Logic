import os
from secrets import compare_digest
from typing import Annotated

from fastapi import Header, HTTPException

from app.adapters.postgres_models import Project
from app.adapters.postgres_runtime import postgres_session_factory


def require_engine_token(authorization: Annotated[str | None, Header()] = None) -> None:
    token = os.environ.get("SCHEDULER_ENGINE_TOKEN", "")
    if len(token) < 32:
        raise HTTPException(status_code=503, detail="Scheduler credentials are not configured")

    scheme, _, supplied = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not compare_digest(supplied.encode(), token.encode()):
        raise HTTPException(
            status_code=401,
            detail="Invalid scheduler credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )


def require_project_access(project_id: str) -> None:
    organization_id = os.environ.get("SCHEDULER_ENGINE_ORGANIZATION_ID", "demo-org")
    session_factory = postgres_session_factory()
    with session_factory() as session:
        project = (
            session.query(Project.id)
            .filter(Project.id == project_id, Project.organizationId == organization_id)
            .first()
        )
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")


def is_legacy_project_id(project_id: str) -> bool:
    return project_id.isascii() and project_id.isdecimal()


def require_legacy_access() -> None:
    if os.environ.get("SCHEDULER_ENGINE_ENABLE_LEGACY") != "true":
        raise HTTPException(status_code=501, detail="Legacy scheduling is disabled")
