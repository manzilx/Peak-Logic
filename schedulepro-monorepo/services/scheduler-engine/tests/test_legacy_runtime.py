from pathlib import Path
import sys

import pytest
from fastapi import HTTPException
from sqlalchemy import text

legacy_root = str(Path(__file__).resolve().parents[4])
if legacy_root in sys.path:
    sys.path.remove(legacy_root)

from app.adapters.legacy_runtime import (
    legacy_database_path,
    legacy_project_root,
    legacy_session_factory,
)
from app.schemas.tia import RunTiaRequest
from app.services.tia_service import run_tia

sys.path.insert(0, legacy_root)


def clear_cache():
    legacy_session_factory.cache_clear()
    legacy_database_path.cache_clear()
    legacy_project_root.cache_clear()


def test_missing_runtime_and_database_do_not_create_database(tmp_path, monkeypatch):
    monkeypatch.setenv("LEGACY_PROJECT_ROOT", str(tmp_path))
    clear_cache()
    with pytest.raises(HTTPException) as exc:
        legacy_session_factory("cpm")
    assert exc.value.status_code == 501
    engine = tmp_path / "engine"
    engine.mkdir()
    (engine / "__init__.py").touch()
    (engine / "cpm.py").touch()
    with pytest.raises(HTTPException) as exc:
        legacy_session_factory("cpm")
    assert exc.value.status_code == 501
    assert not (tmp_path / "schedule.db").exists()
    clear_cache()


def test_configured_runtime_uses_existing_database(tmp_path, monkeypatch):
    monkeypatch.setenv("LEGACY_PROJECT_ROOT", str(tmp_path))
    engine = tmp_path / "engine"
    engine.mkdir()
    (engine / "__init__.py").touch()
    (engine / "cpm.py").touch()
    database = tmp_path / "schedule.db"
    database.touch()
    clear_cache()
    session = legacy_session_factory("cpm")()
    try:
        assert session.execute(text("SELECT 1")).scalar() == 1
    finally:
        session.close()
        clear_cache()


def test_legacy_tia_requires_baseline():
    with pytest.raises(ValueError, match="baseline_id is required"):
        run_tia(RunTiaRequest(project_id="1"))
