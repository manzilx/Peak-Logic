"""Delay analysis and baseline comparison engine."""

from datetime import date
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from db.models import Activity, Baseline, BaselineActivity, WBSNode
from utils.date_utils import get_work_day_set, working_days_between


class DelayInfo:
    """Delay information for a single activity."""

    def __init__(self, activity_id: int):
        self.activity_id = activity_id
        self.activity_code = ""
        self.activity_name = ""
        self.baseline_start: Optional[date] = None
        self.baseline_finish: Optional[date] = None
        self.baseline_duration: Optional[int] = None
        self.current_start: Optional[date] = None
        self.current_finish: Optional[date] = None
        self.current_duration: Optional[int] = None
        self.start_variance: int = 0  # positive = late
        self.finish_variance: int = 0  # positive = late
        self.duration_variance: int = 0
        self.float_change: Optional[int] = None
        self.delay_causes: List[str] = []
        self.is_critical: bool = False
        self.severity: str = "on_track"  # on_track, warning, delayed, critical


def analyze_delays(
    session: Session,
    project_id: int,
    baseline_id: int,
) -> List[DelayInfo]:
    """Compare current schedule against a baseline and identify delays.

    Returns a list of DelayInfo objects sorted by finish variance (worst first).
    """
    # Load baseline activities
    baseline_acts = (
        session.query(BaselineActivity)
        .filter(BaselineActivity.baseline_id == baseline_id)
        .all()
    )
    bl_map: Dict[int, BaselineActivity] = {ba.activity_id: ba for ba in baseline_acts}

    # Load current activities
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )

    # Default 5-day work week for variance calculation
    work_days = get_work_day_set(31)

    results: List[DelayInfo] = []

    for act in activities:
        bl = bl_map.get(act.id)
        if not bl:
            continue

        info = DelayInfo(act.id)
        info.activity_code = act.activity_code
        info.activity_name = act.name
        info.is_critical = act.is_critical or False

        info.baseline_start = bl.planned_start
        info.baseline_finish = bl.planned_finish
        info.baseline_duration = bl.duration

        info.current_start = act.early_start or act.planned_start
        info.current_finish = act.early_finish or act.planned_finish
        info.current_duration = act.duration

        # Calculate variances (positive = late)
        if info.baseline_start and info.current_start:
            if info.current_start > info.baseline_start:
                info.start_variance = working_days_between(
                    info.baseline_start, info.current_start, work_days
                )
            elif info.current_start < info.baseline_start:
                info.start_variance = -working_days_between(
                    info.current_start, info.baseline_start, work_days
                )

        if info.baseline_finish and info.current_finish:
            if info.current_finish > info.baseline_finish:
                info.finish_variance = working_days_between(
                    info.baseline_finish, info.current_finish, work_days
                )
            elif info.current_finish < info.baseline_finish:
                info.finish_variance = -working_days_between(
                    info.current_finish, info.baseline_finish, work_days
                )

        if info.baseline_duration is not None and info.current_duration is not None:
            info.duration_variance = info.current_duration - info.baseline_duration

        # Float change
        if bl.total_float is not None and act.total_float is not None:
            info.float_change = act.total_float - bl.total_float

        # Classify delay causes
        if info.duration_variance > 0:
            info.delay_causes.append(f"Duration grew by {info.duration_variance}d")
        if info.start_variance > 0 and info.duration_variance <= 0:
            info.delay_causes.append(f"Late start ({info.start_variance}d)")
        if info.start_variance > 0 and info.duration_variance > 0:
            info.delay_causes.append("Late start + duration growth")
        if info.float_change is not None and info.float_change < -5:
            info.delay_causes.append(f"Float consumed ({info.float_change}d)")

        # Severity classification
        if info.finish_variance <= 0:
            info.severity = "on_track"
        elif info.finish_variance <= 5:
            info.severity = "warning"
        elif info.is_critical:
            info.severity = "critical"
        else:
            info.severity = "delayed"

        results.append(info)

    results.sort(key=lambda x: x.finish_variance, reverse=True)
    return results


def get_delay_summary(delays: List[DelayInfo]) -> dict:
    """Compute aggregate delay statistics."""
    if not delays:
        return {
            "total_activities": 0,
            "delayed_count": 0,
            "on_track_count": 0,
            "critical_delayed": 0,
            "max_delay": 0,
            "avg_delay": 0.0,
            "total_duration_growth": 0,
        }

    delayed = [d for d in delays if d.finish_variance > 0]
    critical_delayed = [d for d in delayed if d.is_critical]
    finish_variances = [d.finish_variance for d in delays]

    return {
        "total_activities": len(delays),
        "delayed_count": len(delayed),
        "on_track_count": len(delays) - len(delayed),
        "critical_delayed": len(critical_delayed),
        "max_delay": max(finish_variances) if finish_variances else 0,
        "avg_delay": sum(v for v in finish_variances if v > 0) / max(len(delayed), 1),
        "total_duration_growth": sum(d.duration_variance for d in delays if d.duration_variance > 0),
    }


def create_baseline_snapshot(
    session: Session,
    project_id: int,
    name: str,
    description: str = "",
) -> Baseline:
    """Create a baseline snapshot of the current schedule."""
    baseline = Baseline(
        project_id=project_id,
        name=name,
        description=description,
    )
    session.add(baseline)
    session.flush()

    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )

    for act in activities:
        start = act.early_start or act.planned_start
        finish = act.early_finish or act.planned_finish
        if not start or not finish:
            continue

        ba = BaselineActivity(
            baseline_id=baseline.id,
            activity_id=act.id,
            planned_start=start,
            planned_finish=finish,
            duration=act.duration,
            total_float=act.total_float,
            is_critical=act.is_critical or False,
        )
        session.add(ba)

    session.commit()
    return baseline
