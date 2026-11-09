from __future__ import annotations

import os
import sys
from functools import lru_cache
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker


@lru_cache(maxsize=1)
def legacy_project_root() -> Path:
    configured = os.environ.get("LEGACY_PROJECT_ROOT")
    if configured:
        return Path(configured).resolve()
    parents = Path(__file__).resolve().parents
    return parents[5] if len(parents) > 5 else Path("/")



@lru_cache(maxsize=1)
def legacy_database_path() -> Path:
    configured = os.environ.get("LEGACY_DATABASE_PATH")
    if configured:
        return Path(configured).resolve()

    return legacy_project_root() / "schedule.db"


@lru_cache(maxsize=1)
def legacy_session_factory(module: str):
    _ensure_legacy_import_path()
    if not (legacy_project_root() / "engine" / f"{module}.py").is_file():
        raise HTTPException(status_code=501, detail="Legacy engine source is unavailable")
    database_path = legacy_database_path()
    if not database_path.is_file():
        raise HTTPException(status_code=501, detail="Legacy SQLite database is unavailable")
    engine = create_engine(
        f"sqlite:///file:{database_path}?mode=rw&uri=true",
        echo=False,
        connect_args={"check_same_thread": False},
    )
    return sessionmaker(bind=engine)


def _ensure_legacy_import_path() -> None:
    root = legacy_project_root()
    if not (root / "engine" / "__init__.py").is_file():
        raise HTTPException(status_code=501, detail="Legacy engine source is unavailable")
    legacy_root = str(root)
    if legacy_root not in sys.path:
        sys.path.insert(0, legacy_root)
