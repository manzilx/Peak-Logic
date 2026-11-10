from __future__ import annotations

from app.adapters.legacy_runtime import legacy_session_factory
from app.schemas.cpm import RunCpmRequest, RunCpmResponse


def _run_legacy_cpm(project_id: int):
    session_factory = legacy_session_factory("cpm")
    from engine.cpm import run_cpm as legacy_run_cpm

    session = session_factory()
    try:
        return legacy_run_cpm(session, project_id)
    finally:
        session.close()

def run_cpm(payload: RunCpmRequest) -> RunCpmResponse:
    try:
        legacy_project_id = int(payload.project_id)
    except ValueError as error:
        raise ValueError("project_id must be a numeric legacy project id") from error

    result = _run_legacy_cpm(legacy_project_id)

    if result.errors:
        return RunCpmResponse(
            project_id=payload.project_id,
            status="failed",
            project_finish=None,
            errors=result.errors,
        )

    return RunCpmResponse(
        project_id=payload.project_id,
        status="completed",
        project_finish=result.project_finish.isoformat()
        if result.project_finish
        else None,
    )
