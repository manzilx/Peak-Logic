"""Tests for the /health endpoint's database probe.

The database call is monkeypatched so these tests never touch a real
Postgres — they assert the endpoint maps a passing probe to 200/"ok" and
a failing probe to 503/"down". The "down" string must stay within the
zod enum a Node worker parses this body against.
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)


def test_health_ok_when_database_reachable(monkeypatch):
    monkeypatch.setattr(
        "app.api.routes.health._check_database",
        lambda: (True, None),
    )
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json()["status"] == "ok"


def test_health_down_when_database_unreachable(monkeypatch):
    monkeypatch.setattr(
        "app.api.routes.health._check_database",
        lambda: (False, "OperationalError: connection refused"),
    )
    resp = client.get("/health")
    assert resp.status_code == 503
    assert resp.json()["status"] == "down"
