"""SQLAlchemy models mapped to the Prisma-managed Postgres tables.

These models mirror the Prisma schema so the legacy CPM engine can read/write
the same Postgres database that the NestJS API uses.  Column names use the
exact Prisma conventions (camelCase) since Prisma writes them verbatim to
Postgres.

The CPM engine references these attributes:
  Activity: id, wbs_id, calendar_id, duration, planned_start, actual_start,
            actual_finish, early_start, early_finish, late_start, late_finish,
            total_float, free_float, is_critical, activity_code, constraint_type,
            constraint_date, status, percent_complete
  Dependency: id, predecessor_id, successor_id, dependency_type, lag
  Project: id, start_date
  Calendar: id, work_days
  CalendarException: calendar_id, date, is_working

We use hybrid_property / column_property to expose snake_case attributes
that the engine expects while reading from the camelCase Postgres columns.
"""

from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import Column, String, Integer, Float, Boolean, Date, DateTime, ForeignKey, JSON
from sqlalchemy.orm import relationship, declarative_base

Base = declarative_base()


class Project(Base):
    __tablename__ = "Project"

    id = Column(String, primary_key=True)
    organizationId = Column("organizationId", String, nullable=False)
    name = Column(String, nullable=False)
    description = Column(String)
    status = Column(String, default="DRAFT")
    startDate = Column("startDate", Date)
    finishDate = Column("finishDate", Date)
    dataDate = Column("dataDate", Date)
    createdAt = Column("createdAt", DateTime)
    updatedAt = Column("updatedAt", DateTime)

    calendars = relationship("Calendar", back_populates="project", foreign_keys="Calendar.projectId")
    wbs_nodes = relationship("WBSNode", back_populates="project", foreign_keys="WBSNode.projectId")

    # Snake_case aliases used by the CPM engine
    @property
    def start_date(self) -> date | None:
        return self.startDate

    @property
    def finish_date(self) -> date | None:
        return self.finishDate

    @property
    def data_date(self) -> date | None:
        return self.dataDate


class Calendar(Base):
    __tablename__ = "Calendar"

    id = Column(String, primary_key=True)
    projectId = Column("projectId", String, ForeignKey("Project.id"), nullable=False)
    name = Column(String, nullable=False)
    workDays = Column("workDays", Integer, default=31)
    hoursPerDay = Column("hoursPerDay", Float, default=8.0)
    isDefault = Column("isDefault", Boolean, default=False)

    project = relationship("Project", back_populates="calendars", foreign_keys=[projectId])
    exceptions = relationship("CalendarException", back_populates="calendar", foreign_keys="CalendarException.calendarId")
    activities = relationship("Activity", back_populates="calendar", foreign_keys="Activity.calendarId")

    @property
    def work_days(self) -> int:
        return self.workDays or 31

    @property
    def project_id(self) -> str:
        return self.projectId


class CalendarException(Base):
    __tablename__ = "CalendarException"

    id = Column(String, primary_key=True)
    calendarId = Column("calendarId", String, ForeignKey("Calendar.id"), nullable=False)
    date = Column(Date, nullable=False)
    isWorking = Column("isWorking", Boolean, default=False)
    description = Column(String, default="")

    calendar = relationship("Calendar", back_populates="exceptions", foreign_keys=[calendarId])

    @property
    def is_working(self) -> bool:
        return self.isWorking or False

    @property
    def calendar_id(self):
        return self.calendarId


class WBSNode(Base):
    __tablename__ = "WBSNode"

    id = Column(String, primary_key=True)
    projectId = Column("projectId", String, ForeignKey("Project.id"), nullable=False)
    parentId = Column("parentId", String, ForeignKey("WBSNode.id"))
    code = Column(String, nullable=False)
    name = Column(String, nullable=False)
    sortOrder = Column("sortOrder", Integer, default=0)

    project = relationship("Project", back_populates="wbs_nodes", foreign_keys=[projectId])
    activities = relationship("Activity", back_populates="wbs_node", foreign_keys="Activity.wbsId")

    @property
    def project_id(self) -> str:
        return self.projectId


class Activity(Base):
    __tablename__ = "Activity"

    id = Column(String, primary_key=True)
    projectId = Column("projectId", String, ForeignKey("Project.id"), nullable=False)
    wbsId = Column("wbsId", String, ForeignKey("WBSNode.id"))
    calendarId = Column("calendarId", String, ForeignKey("Calendar.id"))
    code = Column(String, nullable=False)
    name = Column(String, nullable=False)
    description = Column(String, default="")
    activityType = Column("activityType", String, default="TASK")
    duration = Column(Integer, default=0)
    percentComplete = Column("percentComplete", Float, default=0.0)
    status = Column(String, default="NOT_STARTED")

    plannedStart = Column("plannedStart", Date)
    plannedFinish = Column("plannedFinish", Date)
    actualStart = Column("actualStart", Date)
    actualFinish = Column("actualFinish", Date)

    earlyStart = Column("earlyStart", Date)
    earlyFinish = Column("earlyFinish", Date)
    lateStart = Column("lateStart", Date)
    lateFinish = Column("lateFinish", Date)
    totalFloat = Column("totalFloat", Integer)
    freeFloat = Column("freeFloat", Integer)
    isCritical = Column("isCritical", Boolean, default=False)

    constraintType = Column("constraintType", String)
    constraintDate = Column("constraintDate", Date)

    createdAt = Column("createdAt", DateTime)
    updatedAt = Column("updatedAt", DateTime)

    wbs_node = relationship("WBSNode", back_populates="activities", foreign_keys=[wbsId])
    calendar = relationship("Calendar", back_populates="activities", foreign_keys=[calendarId])

    successors = relationship(
        "Dependency",
        foreign_keys="Dependency.predecessorId",
        back_populates="predecessor",
    )
    predecessors = relationship(
        "Dependency",
        foreign_keys="Dependency.successorId",
        back_populates="successor",
    )

    # Snake_case aliases for the CPM engine
    @property
    def activity_code(self) -> str:
        return self.code

    @property
    def wbs_id(self):
        return self.wbsId

    @property
    def calendar_id(self):
        return self.calendarId

    @property
    def planned_start(self):
        return self.plannedStart

    @property
    def planned_finish(self):
        return self.plannedFinish

    @property
    def actual_start(self):
        return self.actualStart

    @property
    def actual_finish(self):
        return self.actualFinish

    @property
    def early_start(self):
        return self.earlyStart

    @early_start.setter
    def early_start(self, value):
        self.earlyStart = value

    @property
    def early_finish(self):
        return self.earlyFinish

    @early_finish.setter
    def early_finish(self, value):
        self.earlyFinish = value

    @property
    def late_start(self):
        return self.lateStart

    @late_start.setter
    def late_start(self, value):
        self.lateStart = value

    @property
    def late_finish(self):
        return self.lateFinish

    @late_finish.setter
    def late_finish(self, value):
        self.lateFinish = value

    @property
    def total_float(self):
        return self.totalFloat

    @total_float.setter
    def total_float(self, value):
        self.totalFloat = value

    @property
    def free_float(self):
        return self.freeFloat

    @free_float.setter
    def free_float(self, value):
        self.freeFloat = value

    @property
    def is_critical(self):
        return self.isCritical

    @is_critical.setter
    def is_critical(self, value):
        self.isCritical = value

    @property
    def percent_complete(self):
        return self.percentComplete

    @property
    def constraint_type(self):
        return self.constraintType

    @property
    def constraint_date(self):
        return self.constraintDate


class Dependency(Base):
    __tablename__ = "Dependency"

    id = Column(String, primary_key=True)
    predecessorId = Column("predecessorId", String, ForeignKey("Activity.id"), nullable=False)
    successorId = Column("successorId", String, ForeignKey("Activity.id"), nullable=False)
    type = Column(String, default="FS")
    lagDays = Column("lagDays", Integer, default=0)

    predecessor = relationship("Activity", foreign_keys=[predecessorId], back_populates="successors")
    successor = relationship("Activity", foreign_keys=[successorId], back_populates="predecessors")

    @property
    def predecessor_id(self):
        return self.predecessorId

    @property
    def successor_id(self):
        return self.successorId

    @property
    def dependency_type(self) -> str:
        return (self.type or "FS").upper()

    @property
    def lag(self) -> int:
        return self.lagDays or 0


class Baseline(Base):
    __tablename__ = "Baseline"

    id = Column(String, primary_key=True)
    projectId = Column("projectId", String, ForeignKey("Project.id"), nullable=False)
    name = Column(String, nullable=False)
    description = Column(String, default="")
    baselineType = Column("baselineType", String, default="ORIGINAL")
    isActive = Column("isActive", Boolean, default=False)
    createdAt = Column("createdAt", DateTime)
    scheduleSnapshot = Column("scheduleSnapshot", JSON)

    activities = relationship("BaselineActivity", back_populates="baseline", foreign_keys="BaselineActivity.baselineId")


class BaselineActivity(Base):
    __tablename__ = "BaselineActivity"

    id = Column(String, primary_key=True)
    baselineId = Column("baselineId", String, ForeignKey("Baseline.id"), nullable=False)
    activityId = Column("activityId", String, ForeignKey("Activity.id"), nullable=False)
    plannedStart = Column("plannedStart", Date)
    plannedFinish = Column("plannedFinish", Date)
    duration = Column(Integer, default=0)
    totalFloat = Column("totalFloat", Integer)
    isCritical = Column("isCritical", Boolean, default=False)

    baseline = relationship("Baseline", back_populates="activities", foreign_keys=[baselineId])
    activity = relationship("Activity", foreign_keys=[activityId])


class DelayEvent(Base):
    __tablename__ = "DelayEvent"

    id = Column(String, primary_key=True)
    projectId = Column("projectId", String, ForeignKey("Project.id"), nullable=False)
    name = Column(String, nullable=False)
    description = Column(String, default="")
    delayType = Column("delayType", String, default="DURATION_EXTENSION")
    responsibility = Column("responsibility", String, default="EMPLOYER")
    category = Column("category", String, default="OTHER")
    startDate = Column("startDate", Date, nullable=False)
    durationDays = Column("durationDays", Integer, nullable=False)
    status = Column(String, default="DRAFT")
    createdAt = Column("createdAt", DateTime)
    updatedAt = Column("updatedAt", DateTime)

    affectedActivities = relationship(
        "DelayEventActivity",
        back_populates="delay_event",
        foreign_keys="DelayEventActivity.delayEventId",
    )

    @property
    def project_id(self) -> str:
        return self.projectId

    @property
    def start_date(self) -> date | None:
        return self.startDate

    @property
    def duration_days(self) -> int:
        return self.durationDays or 0

    @property
    def delay_type(self) -> str:
        return (self.delayType or "DURATION_EXTENSION").upper()


class DelayEventActivity(Base):
    __tablename__ = "DelayEventActivity"

    id = Column(String, primary_key=True)
    delayEventId = Column("delayEventId", String, ForeignKey("DelayEvent.id"), nullable=False)
    activityId = Column("activityId", String, ForeignKey("Activity.id"), nullable=False)

    delay_event = relationship("DelayEvent", foreign_keys=[delayEventId], back_populates="affectedActivities")
    activity = relationship("Activity", foreign_keys=[activityId])
