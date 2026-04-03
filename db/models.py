"""SQLAlchemy ORM models for the scheduling application."""

from datetime import date, datetime
from sqlalchemy import (
    Column, Integer, String, Float, Date, DateTime, Boolean,
    ForeignKey, Text, Enum, UniqueConstraint, CheckConstraint
)
from sqlalchemy.orm import relationship, declarative_base

Base = declarative_base()


class Project(Base):
    __tablename__ = "projects"

    id = Column(Integer, primary_key=True)
    name = Column(String(200), nullable=False)
    description = Column(Text, default="")
    start_date = Column(Date, nullable=False)
    finish_date = Column(Date)
    data_date = Column(Date)
    status = Column(String(20), default="Active")
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    calendars = relationship("Calendar", back_populates="project", cascade="all, delete-orphan")
    wbs_nodes = relationship("WBSNode", back_populates="project", cascade="all, delete-orphan")
    resources = relationship("Resource", back_populates="project", cascade="all, delete-orphan")
    baselines = relationship("Baseline", back_populates="project", cascade="all, delete-orphan")
    delay_events = relationship("DelayEvent", back_populates="project", cascade="all, delete-orphan")


class Calendar(Base):
    __tablename__ = "calendars"

    id = Column(Integer, primary_key=True)
    project_id = Column(Integer, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(100), nullable=False)
    # Bitmask: Mon=1, Tue=2, Wed=4, Thu=8, Fri=16, Sat=32, Sun=64
    work_days = Column(Integer, default=31)  # Mon-Fri = 1+2+4+8+16
    hours_per_day = Column(Float, default=8.0)
    is_default = Column(Boolean, default=False)

    project = relationship("Project", back_populates="calendars")
    exceptions = relationship("CalendarException", back_populates="calendar", cascade="all, delete-orphan")
    activities = relationship("Activity", back_populates="calendar")


class CalendarException(Base):
    __tablename__ = "calendar_exceptions"

    id = Column(Integer, primary_key=True)
    calendar_id = Column(Integer, ForeignKey("calendars.id", ondelete="CASCADE"), nullable=False)
    date = Column(Date, nullable=False)
    is_working = Column(Boolean, default=False)
    description = Column(String(200), default="")

    calendar = relationship("Calendar", back_populates="exceptions")

    __table_args__ = (
        UniqueConstraint("calendar_id", "date", name="uq_calendar_date"),
    )


class WBSNode(Base):
    __tablename__ = "wbs_nodes"

    id = Column(Integer, primary_key=True)
    project_id = Column(Integer, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    parent_id = Column(Integer, ForeignKey("wbs_nodes.id", ondelete="CASCADE"))
    code = Column(String(50), nullable=False)
    name = Column(String(200), nullable=False)
    sort_order = Column(Integer, default=0)

    project = relationship("Project", back_populates="wbs_nodes")
    parent = relationship("WBSNode", remote_side=[id], backref="children")
    activities = relationship("Activity", back_populates="wbs_node", cascade="all, delete-orphan")


class Activity(Base):
    __tablename__ = "activities"

    id = Column(Integer, primary_key=True)
    wbs_id = Column(Integer, ForeignKey("wbs_nodes.id", ondelete="CASCADE"), nullable=False)
    calendar_id = Column(Integer, ForeignKey("calendars.id", ondelete="SET NULL"))
    activity_code = Column(String(50), nullable=False)
    name = Column(String(300), nullable=False)
    description = Column(Text, default="")
    activity_type = Column(String(20), default="Task")  # Task, Milestone, LOE, Summary
    duration = Column(Integer, default=0)  # in working days
    percent_complete = Column(Float, default=0.0)
    status = Column(String(20), default="Not Started")

    # Planned dates (user-entered or imported)
    planned_start = Column(Date)
    planned_finish = Column(Date)

    # Actual dates
    actual_start = Column(Date)
    actual_finish = Column(Date)

    # Computed by CPM engine
    early_start = Column(Date)
    early_finish = Column(Date)
    late_start = Column(Date)
    late_finish = Column(Date)
    total_float = Column(Integer)
    free_float = Column(Integer)
    is_critical = Column(Boolean, default=False)

    # Constraint
    constraint_type = Column(String(30))  # ASAP, ALAP, SNET, SNLT, FNET, FNLT, MSO, MFO
    constraint_date = Column(Date)

    wbs_node = relationship("WBSNode", back_populates="activities")
    calendar = relationship("Calendar", back_populates="activities")
    resource_assignments = relationship("ResourceAssignment", back_populates="activity", cascade="all, delete-orphan")

    # Dependencies where this activity is the predecessor
    successors = relationship(
        "Dependency",
        foreign_keys="Dependency.predecessor_id",
        back_populates="predecessor",
        cascade="all, delete-orphan",
    )
    # Dependencies where this activity is the successor
    predecessors = relationship(
        "Dependency",
        foreign_keys="Dependency.successor_id",
        back_populates="successor",
        cascade="all, delete-orphan",
    )


class Dependency(Base):
    __tablename__ = "dependencies"

    id = Column(Integer, primary_key=True)
    predecessor_id = Column(Integer, ForeignKey("activities.id", ondelete="CASCADE"), nullable=False)
    successor_id = Column(Integer, ForeignKey("activities.id", ondelete="CASCADE"), nullable=False)
    dependency_type = Column(String(2), nullable=False, default="FS")  # FS, SS, FF, SF
    lag = Column(Integer, default=0)  # in working days (can be negative)

    predecessor = relationship("Activity", foreign_keys=[predecessor_id], back_populates="successors")
    successor = relationship("Activity", foreign_keys=[successor_id], back_populates="predecessors")

    __table_args__ = (
        CheckConstraint("predecessor_id != successor_id", name="ck_no_self_dep"),
    )


class Resource(Base):
    __tablename__ = "resources"

    id = Column(Integer, primary_key=True)
    project_id = Column(Integer, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(200), nullable=False)
    resource_type = Column(String(20), default="Labor")  # Labor, Material, Equipment
    max_units = Column(Float, default=1.0)  # 1.0 = 100%
    cost_per_hour = Column(Float, default=0.0)
    calendar_id = Column(Integer, ForeignKey("calendars.id", ondelete="SET NULL"))

    project = relationship("Project", back_populates="resources")
    assignments = relationship("ResourceAssignment", back_populates="resource", cascade="all, delete-orphan")


class ResourceAssignment(Base):
    __tablename__ = "resource_assignments"

    id = Column(Integer, primary_key=True)
    activity_id = Column(Integer, ForeignKey("activities.id", ondelete="CASCADE"), nullable=False)
    resource_id = Column(Integer, ForeignKey("resources.id", ondelete="CASCADE"), nullable=False)
    units = Column(Float, default=1.0)  # 1.0 = 100%
    cost = Column(Float, default=0.0)

    activity = relationship("Activity", back_populates="resource_assignments")
    resource = relationship("Resource", back_populates="assignments")

    __table_args__ = (
        UniqueConstraint("activity_id", "resource_id", name="uq_assignment"),
    )


class Baseline(Base):
    __tablename__ = "baselines"

    id = Column(Integer, primary_key=True)
    project_id = Column(Integer, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(100), nullable=False)
    description = Column(Text, default="")
    created_at = Column(DateTime, default=datetime.utcnow)

    project = relationship("Project", back_populates="baselines")
    activities = relationship("BaselineActivity", back_populates="baseline", cascade="all, delete-orphan")


class BaselineActivity(Base):
    __tablename__ = "baseline_activities"

    id = Column(Integer, primary_key=True)
    baseline_id = Column(Integer, ForeignKey("baselines.id", ondelete="CASCADE"), nullable=False)
    activity_id = Column(Integer, ForeignKey("activities.id", ondelete="CASCADE"), nullable=False)
    planned_start = Column(Date, nullable=False)
    planned_finish = Column(Date, nullable=False)
    duration = Column(Integer, nullable=False)
    total_float = Column(Integer)
    is_critical = Column(Boolean, default=False)

    baseline = relationship("Baseline", back_populates="activities")
    activity = relationship("Activity")

    __table_args__ = (
        UniqueConstraint("baseline_id", "activity_id", name="uq_baseline_activity"),
    )


# ── Delay Events (SCL Protocol Time Impact Analysis) ─────────────────

DELAY_TYPES = ["duration_extension", "late_start", "suspension", "added_activity"]
RESPONSIBILITY_TYPES = ["employer", "contractor", "neutral"]
DELAY_CATEGORIES = [
    "access", "design", "weather", "variation", "rfi",
    "material", "subcontractor", "permit", "other",
]


class DelayEvent(Base):
    """A discrete delay event for Time Impact Analysis per SCL Protocol."""
    __tablename__ = "delay_events"

    id = Column(Integer, primary_key=True)
    project_id = Column(Integer, ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(200), nullable=False)
    description = Column(Text, default="")

    # Classification
    delay_type = Column(String(30), nullable=False, default="duration_extension")
    responsibility = Column(String(20), nullable=False, default="employer")
    category = Column(String(30), default="other")

    # Timing
    start_date = Column(Date, nullable=False)
    duration_days = Column(Integer, nullable=False)  # working days

    # Workflow
    status = Column(String(20), default="draft")  # draft, approved, rejected

    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    project = relationship("Project", back_populates="delay_events")
    affected_activities = relationship(
        "DelayEventActivity", back_populates="delay_event",
        cascade="all, delete-orphan",
    )


class DelayEventActivity(Base):
    """Junction table: which activities a delay event affects."""
    __tablename__ = "delay_event_activities"

    id = Column(Integer, primary_key=True)
    delay_event_id = Column(Integer, ForeignKey("delay_events.id", ondelete="CASCADE"), nullable=False)
    activity_id = Column(Integer, ForeignKey("activities.id", ondelete="CASCADE"), nullable=False)

    delay_event = relationship("DelayEvent", back_populates="affected_activities")
    activity = relationship("Activity")

    __table_args__ = (
        UniqueConstraint("delay_event_id", "activity_id", name="uq_delay_event_activity"),
    )
