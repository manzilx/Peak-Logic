"""Database engine, session management, and initialization."""

import os
import stat
import streamlit as st
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from db.models import Base

DB_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "schedule.db")
DATABASE_URL = f"sqlite:///{DB_PATH}"

engine = create_engine(
    DATABASE_URL,
    echo=False,
    connect_args={"check_same_thread": False},  # allow Streamlit's threading
)
SessionLocal = sessionmaker(bind=engine)


# Enable WAL mode for better concurrent read/write and avoid locking issues
@event.listens_for(engine, "connect")
def _set_sqlite_pragma(dbapi_conn, connection_record):
    cursor = dbapi_conn.cursor()
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA busy_timeout=5000")
    cursor.close()


@st.cache_resource
def init_db():
    """Create all tables if they don't exist, with proper file permissions."""
    Base.metadata.create_all(engine)
    # Ensure the DB file is writable
    if os.path.exists(DB_PATH):
        try:
            os.chmod(DB_PATH, stat.S_IRUSR | stat.S_IWUSR | stat.S_IRGRP | stat.S_IWGRP | stat.S_IROTH)
        except OSError:
            pass  # ignore if we can't change permissions


def get_session():
    """Get a new database session."""
    return SessionLocal()


def reset_db():
    """Drop and recreate all tables. Use with caution."""
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)


def bump_data_version():
    """Increment the data version counter to invalidate all @st.cache_data caches.

    Call this after any data mutation: import, CPM run, edit, delete.
    """
    st.session_state["_data_version"] = st.session_state.get("_data_version", 0) + 1


def data_version() -> int:
    """Current data version — pass to cached functions as a cache-busting key."""
    return st.session_state.get("_data_version", 0)
