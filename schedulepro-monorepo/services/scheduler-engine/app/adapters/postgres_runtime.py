"""Postgres adapter — provides a SQLAlchemy session connected to the
Prisma-managed Postgres database so the CPM engine can read/write
activity dates directly.
"""

from __future__ import annotations

import logging
import os
from functools import lru_cache

from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker

logger = logging.getLogger(__name__)


def _env_int(name: str, default: int) -> int:
    """Parse an int env var, falling back to `default` on a bad value.

    A typo must not crash every session-factory call — the TS side
    deliberately falls back rather than throwing, so Python matches.
    """
    try:
        return int(os.environ.get(name, str(default)))
    except (ValueError, TypeError):
        logger.warning("Invalid int for %s; falling back to %d", name, default)
        return default


@lru_cache(maxsize=1)
def postgres_session_factory():
    database_url = os.environ.get(
        "DATABASE_URL",
        "postgresql://schedulepro:schedulepro@localhost:5432/schedulepro",
    )
    url = make_url(database_url)
    if url.drivername == "postgresql":
        url = url.set(drivername="postgresql+psycopg2")
    engine = create_engine(
        url,
        echo=False,
        pool_pre_ping=True,
        connect_args={"connect_timeout": _env_int("DB_CONNECT_TIMEOUT_SECONDS", 5)},
    )
    return sessionmaker(bind=engine)
