"""Schedule quality diagnostics for Postgres-backed projects.

Surfaces the structural defects that make TIA produce 0d EOT on otherwise
real delays:

  - Open ends: activities with no successor inherit the project finish as
    their late finish, giving them years of fictitious float that absorbs
    every delay we throw at them.
  - Float distribution skew: a small set of critical activities + a long
    tail of multi-hundred-day-float activities is the textbook signature of
    a poorly linked P6 import.
  - Critical path coverage: under ~5% critical means the network is barely
    constraining the finish — float numbers can't be trusted.
"""

from __future__ import annotations

import logging
import statistics
from datetime import date
from typing import Dict, List, Optional

from app.adapters.postgres_runtime import postgres_session_factory
from app.schemas.diagnostics import (
    FloatBucket,
    OpenEndActivity,
    ScheduleQualityRequest,
    ScheduleQualityResponse,
)
from app.services.inmemory_cpm import run_inmemory_cpm
from app.services.postgres_tia_service import _load_project_data

logger = logging.getLogger(__name__)


# Activities with float above this threshold are flagged as "suspicious".
# In a properly linked EPC schedule almost nothing should exceed ~200 working
# days of float — anything higher usually means the activity has no
# successor leading to the finish milestone.
HIGH_FLOAT_THRESHOLD_DAYS = 200

# Cap the number of open-end rows we return so the response stays small.
OPEN_END_RESPONSE_CAP = 50


def _build_float_buckets(floats: List[int]) -> List[FloatBucket]:
    """Bucket float values into the categories a planner would recognise."""
    buckets = [
        FloatBucket(label="Negative (over-allocated)", max_days=-1, count=0),
        FloatBucket(label="Critical (0d)", min_days=0, max_days=0, count=0),
        FloatBucket(label="1–50d", min_days=1, max_days=50, count=0),
        FloatBucket(label="51–100d", min_days=51, max_days=100, count=0),
        FloatBucket(label="101–200d", min_days=101, max_days=200, count=0),
        FloatBucket(label="201–500d", min_days=201, max_days=500, count=0),
        FloatBucket(label=">500d (likely open-end)", min_days=501, count=0),
    ]
    for tf in floats:
        if tf < 0:
            buckets[0].count += 1
        elif tf == 0:
            buckets[1].count += 1
        elif tf <= 50:
            buckets[2].count += 1
        elif tf <= 100:
            buckets[3].count += 1
        elif tf <= 200:
            buckets[4].count += 1
        elif tf <= 500:
            buckets[5].count += 1
        else:
            buckets[6].count += 1
    return buckets


def _detect_open_ends(
    activities: List[dict],
    dependencies: List[dict],
    completed_ids: set,
    early_finish: Dict[str, date],
    total_float: Dict[str, int],
    project_finish: Optional[date],
) -> List[OpenEndActivity]:
    """Find activities with no successor link toward the project finish.

    An open end inherits the project finish as its late finish, inflating
    its float by years and absorbing every delay applied to it — so the
    check is purely forward-looking. Two classes of activity are therefore
    NOT open ends:

      - Completed work (actuals pinned, float == 0 by definition): it
        cannot absorb any future delay, so flagging it as an open end is a
        false positive. This mirrors how the float-distribution and
        critical-coverage stats already exclude completed activities; the
        open-ends check previously missed that exclusion and over-counted.
      - The natural terminal activity — the one whose early finish equals
        the project finish AND whose float is zero (it IS the critical
        end). Every other successor-less, non-completed activity is suspect.

    Returned largest-float-first (the worst offenders lead).
    """
    has_successor = {d["predecessorId"] for d in dependencies}
    open_ends: List[OpenEndActivity] = []
    for act in activities:
        if act["id"] in has_successor or act["id"] in completed_ids:
            continue
        tf = total_float.get(act["id"], 0)
        ef = early_finish.get(act["id"])
        if ef == project_finish and tf == 0:
            continue
        open_ends.append(
            OpenEndActivity(
                id=act["id"],
                code=act.get("code") or act["id"],
                name=act.get("name") or "",
                early_finish=ef.isoformat() if ef else None,
                total_float_days=tf,
            )
        )
    open_ends.sort(key=lambda o: o.total_float_days, reverse=True)
    return open_ends


def run_schedule_quality(payload: ScheduleQualityRequest) -> ScheduleQualityResponse:
    factory = postgres_session_factory()
    session = factory()

    try:
        data = _load_project_data(session, payload.project_id)

        if not data["activities"]:
            return ScheduleQualityResponse(
                project_id=payload.project_id,
                status="completed",
                warnings=["Project has no activities."],
            )

        cpm = run_inmemory_cpm(
            data["activities"],
            data["dependencies"],
            data["calendars"],
            data["project_start"],
            data_date=data.get("data_date"),
        )

        if cpm.errors:
            return ScheduleQualityResponse(
                project_id=payload.project_id,
                status="failed",
                errors=cpm.errors,
            )

        activity_count = len(data["activities"])

        # Split activities into "remaining" (not yet finished) and "completed".
        # The CPM now pins completed work to actualFinish so its float is 0
        # by definition — counting it as "critical" inflates the headline
        # number and isn't useful for diagnosing forward-looking risk. Track
        # remaining-work stats separately for an honest read.
        completed_ids: set = set()
        for a in data["activities"]:
            if a.get("actualStart") and a.get("actualFinish"):
                completed_ids.add(a["id"])
            elif (a.get("status") or "").upper() == "COMPLETE":
                completed_ids.add(a["id"])
        completed_count = len(completed_ids)
        remaining_count = activity_count - completed_count

        # ── Critical path coverage ──
        critical_count = sum(1 for v in cpm.is_critical.values() if v)
        critical_pct = (critical_count / activity_count) if activity_count else 0.0
        # Forward-looking: criticality of work that isn't yet done.
        remaining_critical_count = sum(
            1 for aid, crit in cpm.is_critical.items()
            if crit and aid not in completed_ids
        )
        remaining_critical_pct = (
            (remaining_critical_count / remaining_count) if remaining_count else 0.0
        )

        # ── Open ends: activities with no outgoing dependency ──
        # Forward-looking only — completed work is excluded (it's pinned and
        # can't absorb future delay), consistent with the float-distribution
        # and critical-coverage stats below. See _detect_open_ends.
        open_ends = _detect_open_ends(
            data["activities"],
            data["dependencies"],
            completed_ids,
            cpm.early_finish,
            cpm.total_float,
            cpm.project_finish,
        )
        open_end_count = len(open_ends)
        open_ends_capped = open_ends[:OPEN_END_RESPONSE_CAP]

        # ── Float distribution ──
        # Restrict to remaining (not-yet-finished) activities. Completed work
        # is pinned to its actuals (float == 0 by definition) and dragging
        # 200+ such rows into a histogram drowns the signal.
        remaining_floats = [
            cpm.total_float.get(a["id"], 0)
            for a in data["activities"]
            if a["id"] not in completed_ids
        ]
        float_buckets = _build_float_buckets(remaining_floats)
        max_float = max(remaining_floats) if remaining_floats else 0
        avg_float = (
            sum(remaining_floats) / len(remaining_floats)
            if remaining_floats else 0.0
        )
        median_float = (
            statistics.median(remaining_floats) if remaining_floats else 0.0
        )
        suspicious_high_float = sum(
            1 for tf in remaining_floats if tf > HIGH_FLOAT_THRESHOLD_DAYS
        )

        # ── Warnings ──
        warnings: List[str] = []
        if open_end_count > 0:
            warnings.append(
                f"{open_end_count} activities have no successor link to the "
                f"project finish (\"open ends\"). These activities inherit "
                f"the project finish as their late finish, inflating their "
                f"float by years and absorbing every delay applied to them. "
                f"Add successor links so each activity converges on the "
                f"final milestone."
            )
        # Coverage warning is based on remaining-work criticality — the only
        # number that meaningfully describes forward-looking constraint.
        if (
            remaining_count > 50
            and remaining_critical_pct < 0.05
        ):
            warnings.append(
                f"Only {remaining_critical_count} of {remaining_count} "
                f"remaining activities ({remaining_critical_pct * 100:.1f}%) "
                f"are on the critical path. A healthy EPC network usually "
                f"shows 5–25% critical. Low coverage means the network is "
                f"barely constraining the finish — TIA results will "
                f"under-state real impact."
            )
        if (
            suspicious_high_float > remaining_count * 0.25
            and remaining_count > 50
        ):
            warnings.append(
                f"{suspicious_high_float} of {remaining_count} remaining "
                f"activities ({suspicious_high_float / remaining_count * 100:.0f}%) "
                f"have more than {HIGH_FLOAT_THRESHOLD_DAYS}d of total float. "
                f"This is almost always a sign of missing successor links "
                f"rather than genuine slack."
            )
        if max_float > 500:
            warnings.append(
                f"Highest activity float is {max_float} working days — "
                f"that's roughly {max_float / 250:.1f} years of slack on a "
                f"single activity. Almost certainly a structural defect "
                f"rather than a real planning buffer."
            )

        return ScheduleQualityResponse(
            project_id=payload.project_id,
            status="completed",
            activity_count=activity_count,
            completed_count=completed_count,
            remaining_count=remaining_count,
            project_finish=cpm.project_finish.isoformat() if cpm.project_finish else None,
            critical_count=critical_count,
            critical_pct=round(critical_pct, 4),
            remaining_critical_count=remaining_critical_count,
            remaining_critical_pct=round(remaining_critical_pct, 4),
            open_end_count=open_end_count,
            open_ends=open_ends_capped,
            float_buckets=float_buckets,
            avg_float_days=round(avg_float, 1),
            median_float_days=round(median_float, 1),
            max_float_days=max_float,
            suspicious_high_float_count=suspicious_high_float,
            warnings=warnings,
        )

    except ValueError as e:
        return ScheduleQualityResponse(
            project_id=payload.project_id,
            status="failed",
            errors=[str(e)],
        )
    except Exception as e:
        logger.exception(
            "Schedule quality check crashed for project %s", payload.project_id
        )
        return ScheduleQualityResponse(
            project_id=payload.project_id,
            status="failed",
            errors=[f"{type(e).__name__}: {e}"],
        )
    finally:
        session.close()
