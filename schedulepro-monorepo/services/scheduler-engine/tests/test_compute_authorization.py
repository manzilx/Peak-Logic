import asyncio
import json
from datetime import date

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.adapters.postgres_models import Activity, Base, Project
from app.api import authorization
from app.api.compute import router
from app.services import postgres_cpm_service


TOKEN = "test-credential-with-more-than-32-characters"
app = FastAPI()
app.include_router(router)


def post(path, project_id, token=None):
    headers = [(b"content-type", b"application/json")]
    if token is not None:
        headers.append((b"authorization", f"Bearer {token}".encode()))
    scope = {
        "type": "http", "method": "POST", "path": path, "query_string": b"",
        "headers": headers, "http_version": "1.1",
    }
    messages = []

    async def receive():
        return {"type": "http.request", "body": json.dumps({"project_id": project_id}).encode()}

    async def send(message):
        messages.append(message)

    asyncio.run(app(scope, receive, send))
    return messages[0]["status"]


@pytest.mark.parametrize("path", [
    "/cpm/run", "/tia/run", "/monte-carlo/run", "/optioneering/run",
    "/resource-leveling/run", "/optimizer/what-if", "/optimizer/crash-options",
])
def test_compute_routes_require_credentials(monkeypatch, path):
    monkeypatch.setenv("SCHEDULER_ENGINE_TOKEN", TOKEN)
    assert post(path, "project") == 401
    assert post(path, "project", "wrong") == 401


def test_inline_cpm_requires_a_token_but_no_stored_project(monkeypatch):
    monkeypatch.setenv("SCHEDULER_ENGINE_TOKEN", TOKEN)
    client = TestClient(app)
    request = {
        "project_start": "2026-01-05",
        "activities": [{
            "id": "task",
            "duration": 2,
            "constraint_type": "SNET",
            "constraint_date": "2026-01-07",
        }],
        "dependencies": [],
    }
    assert client.post("/cpm/run-inline", json=request).status_code == 401
    response = client.post(
        "/cpm/run-inline", json=request, headers={"Authorization": f"Bearer {TOKEN}"}
    )
    assert response.status_code == 200
    assert response.json()["project_finish"] == "2026-01-08"


@pytest.mark.parametrize(("calendars", "finish"), [
    ([], "2026-01-10"),
    ([{"work_days": 127, "holidays": ["2026-01-09"]}], "2026-01-11"),
])
def test_inline_cpm_uses_the_supplied_or_implicit_calendar(monkeypatch, calendars, finish):
    monkeypatch.setenv("SCHEDULER_ENGINE_TOKEN", TOKEN)
    response = TestClient(app).post(
        "/cpm/run-inline",
        headers={"Authorization": f"Bearer {TOKEN}"},
        json={
            "project_start": "2026-01-09",
            "activities": [{"id": "task", "duration": 2}],
            "dependencies": [],
            "calendars": calendars,
        },
    )
    assert response.json()["project_finish"] == finish


def test_engine_fails_closed_without_configured_credential(monkeypatch):
    monkeypatch.delenv("SCHEDULER_ENGINE_TOKEN", raising=False)
    assert post("/cpm/run", "project", TOKEN) == 503


@pytest.mark.parametrize("path", ["/cpm/run", "/tia/run"])
def test_legacy_numeric_ids_are_rejected(monkeypatch, path):
    monkeypatch.setenv("SCHEDULER_ENGINE_TOKEN", TOKEN)
    assert post(path, "4", TOKEN) == 400


def test_legacy_compute_requires_explicit_enablement(monkeypatch):
    monkeypatch.setenv("SCHEDULER_ENGINE_TOKEN", TOKEN)
    monkeypatch.delenv("SCHEDULER_ENGINE_ENABLE_LEGACY", raising=False)
    assert post("/monte-carlo/run", "4", TOKEN) == 501


def test_authorized_cpm_persists_only_in_its_organization(monkeypatch):
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(engine)
    start = date(2026, 1, 5)
    with factory.begin() as session:
        for name in ("allowed", "foreign"):
            session.add(Project(id=name, organizationId=name, name=name, startDate=start))
            session.add(Activity(id=name, projectId=name, name=name, code=name, duration=1))

    monkeypatch.setenv("SCHEDULER_ENGINE_TOKEN", TOKEN)
    monkeypatch.setenv("SCHEDULER_ENGINE_ORGANIZATION_ID", "allowed")
    monkeypatch.setattr(authorization, "postgres_session_factory", lambda: factory)
    monkeypatch.setattr(postgres_cpm_service, "postgres_session_factory", lambda: factory)
    assert post("/cpm/run", "foreign", TOKEN) == 404
    assert post("/tia/run", "foreign", TOKEN) == 404
    assert post("/cpm/run", "allowed", TOKEN) == 200
    with factory() as session:
        assert session.get(Activity, "allowed").earlyFinish == start
        assert session.get(Activity, "foreign").earlyFinish is None
    engine.dispose()
