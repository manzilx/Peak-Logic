"""Postgres adapter — provides a SQLAlchemy session connected to the
Prisma-managed Postgres database so the CPM engine can read/write
activity dates directly.
"""

from __future__ import annotations

import os
from functools import lru_cache

from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker


@lru_cache(maxsize=1)
def postgres_session_factory():
    database_url = make_url(os.environ.get(
        "DATABASE_URL",
        "postgresql://schedulepro:schedulepro@localhost:5432/schedulepro",
    ))
    if database_url.drivername == "postgresql":
        database_url = database_url.set(drivername="postgresql+psycopg2")
    engine = create_engine(database_url, echo=False, pool_pre_ping=True)
    return sessionmaker(bind=engine)
