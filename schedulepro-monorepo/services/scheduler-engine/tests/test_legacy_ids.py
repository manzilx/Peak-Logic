"""Tests that legacy numeric project ids are rejected, not routed anywhere.

Numeric ids used to select a retired SQLite engine
(app.services.cpm_service / tia_service), whose import raised ImportError
and surfaced to the caller as an opaque 500. Both endpoints now answer 400
before any engine work — and, for /tia/run, before the broad
`except Exception` that would otherwise re-wrap the HTTPException as a 500.

No database is touched: the 400 is raised before the Postgres services run.
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)

LEGACY_DETAIL = "Legacy numeric project ids are no longer supported"
TOKEN = "test-credential-with-more-than-32-characters"
HEADERS = {"Authorization": f"Bearer {TOKEN}"}


def test_cpm_run_rejects_legacy_numeric_id(monkeypatch):
    monkeypatch.setenv("SCHEDULER_ENGINE_TOKEN", TOKEN)
    resp = client.post("/cpm/run", json={"project_id": "4"}, headers=HEADERS)
    assert resp.status_code == 400
    assert resp.json()["detail"] == LEGACY_DETAIL


def test_tia_run_rejects_legacy_numeric_id(monkeypatch):
    monkeypatch.setenv("SCHEDULER_ENGINE_TOKEN", TOKEN)
    resp = client.post(
        "/tia/run", json={"project_id": "4", "baseline_id": "1"}, headers=HEADERS
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == LEGACY_DETAIL
