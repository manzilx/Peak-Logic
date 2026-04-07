from __future__ import annotations

import sys
from functools import lru_cache
from pathlib import Path

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker


@lru_cache(maxsize=1)
def legacy_project_root() -> Path:
    configured = Path(
        __import__("os").environ.get(
            "LEGACY_PROJECT_ROOT",
            Path(__file__).resolve().parents[5],
        )
    )
    return configured.resolve()


@lru_cache(maxsize=1)
def legacy_database_path() -> Path:
    configured = __import__("os").environ.get("LEGACY_DATABASE_PATH")
    if configured:
        return Path(configured).resolve()

    return legacy_project_root() / "schedule.db"


@lru_cache(maxsize=1)
def legacy_session_factory():
    _ensure_legacy_import_path()
    engine = create_engine(
        f"sqlite:///{legacy_database_path()}",
        echo=False,
        connect_args={"check_same_thread": False},
    )
    return sessionmaker(bind=engine)


def _ensure_legacy_import_path() -> None:
    legacy_root = str(legacy_project_root())
    if legacy_root not in sys.path:
        sys.path.insert(0, legacy_root)
