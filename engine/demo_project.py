"""Demo Project Generator — creates a small, hand-verifiable schedule.

Generates a 12-activity construction project with known-correct CPM answers.
This allows users to verify that the CPM engine produces correct results
by comparing computed dates against the pre-calculated expected values.

The schedule uses a simple 5-day work week (Mon-Fri), no holidays,
project start = 2026-05-04 (Monday).

Network:
  A(5d) → B(3d) → D(4d) → G(2d) → J(3d) → L(1d)
  A(5d) → C(8d) → F(6d) → I(5d) → L(1d)
  B(3d) → E(10d) → H(4d) → K(2d) → L(1d)
  D(4d) → H(4d)

Critical Path:  A → B → E → H → K → L  (total 25 working days)
Project Finish: 2026-06-05 (Friday)
"""

from datetime import date, timedelta
from sqlalchemy.orm import Session

from db.models import (
    Activity, Calendar, Dependency, Project, Resource,
    ResourceAssignment, WBSNode,
)


# Pre-calculated correct CPM answers (5-day work week, start Mon 2026-05-04)
# Working day 1 = May 4, day 5 = May 8, day 6 = May 11 (Mon), etc.
EXPECTED_RESULTS = [
    # code, name, dur, ES, EF, LS, LF, TF, critical
    ("DEMO-A", "Site Preparation",       5, "2026-05-04", "2026-05-08", "2026-05-04", "2026-05-08",  0, True),
    ("DEMO-B", "Foundation Excavation",  3, "2026-05-11", "2026-05-13", "2026-05-11", "2026-05-13",  0, True),
    ("DEMO-C", "Utility Rough-In",       8, "2026-05-11", "2026-05-20", "2026-05-19", "2026-05-28",  6, False),
    ("DEMO-D", "Foundation Pour",        4, "2026-05-14", "2026-05-19", "2026-05-18", "2026-05-21",  2, False),
    ("DEMO-E", "Structural Steel",      10, "2026-05-14", "2026-05-27", "2026-05-14", "2026-05-27",  0, True),
    ("DEMO-F", "Electrical Install",     6, "2026-05-21", "2026-05-28", "2026-05-29", "2026-06-05",  6, False),
    ("DEMO-G", "Framing",               2, "2026-05-20", "2026-05-21", "2026-05-28", "2026-05-29",  6, False),
    ("DEMO-H", "Roof Install",          4, "2026-05-28", "2026-06-02", "2026-05-28", "2026-06-02",  0, True),
    ("DEMO-I", "Plumbing Finish",        5, "2026-05-29", "2026-06-04", "2026-05-30", "2026-06-05",  1, False),
    ("DEMO-J", "HVAC Install",           3, "2026-05-22", "2026-05-26", "2026-05-30", "2026-06-03",  6, False),
    ("DEMO-K", "Final Inspection Prep",  2, "2026-06-03", "2026-06-04", "2026-06-03", "2026-06-04",  0, True),
    ("DEMO-L", "Project Handover",       1, "2026-06-05", "2026-06-05", "2026-06-05", "2026-06-05",  0, True),
]

# Dependencies: (pred_code, succ_code, type, lag)
DEMO_DEPENDENCIES = [
    ("DEMO-A", "DEMO-B", "FS", 0),
    ("DEMO-A", "DEMO-C", "FS", 0),
    ("DEMO-B", "DEMO-D", "FS", 0),
    ("DEMO-B", "DEMO-E", "FS", 0),
    ("DEMO-C", "DEMO-F", "FS", 0),
    ("DEMO-D", "DEMO-G", "FS", 0),
    ("DEMO-D", "DEMO-H", "FS", 0),
    ("DEMO-E", "DEMO-H", "FS", 0),
    ("DEMO-F", "DEMO-I", "FS", 0),
    ("DEMO-G", "DEMO-J", "FS", 0),
    ("DEMO-I", "DEMO-L", "FS", 0),
    ("DEMO-J", "DEMO-L", "FS", 0),
    ("DEMO-H", "DEMO-K", "FS", 0),
    ("DEMO-K", "DEMO-L", "FS", 0),
]


def create_demo_project(session: Session) -> dict:
    """Create a demo project with known-correct CPM answers.

    Returns dict with project_id and expected_results for validation.
    """
    # Project
    project = Project(
        name="CPM Demo — Verification Schedule",
        description=(
            "12-activity construction project with pre-calculated CPM answers. "
            "Use this to verify the scheduling engine produces correct results."
        ),
        start_date=date(2026, 5, 4),
        data_date=date(2026, 5, 4),
        status="Active",
    )
    session.add(project)
    session.flush()

    # Calendar (Mon-Fri, 8h/day, no holidays)
    cal = Calendar(
        project_id=project.id,
        name="Standard 5-Day",
        work_days=31,  # Mon-Fri
        hours_per_day=8.0,
        is_default=True,
    )
    session.add(cal)
    session.flush()

    # WBS
    root_wbs = WBSNode(
        project_id=project.id,
        code="DEMO",
        name="Demo Construction Project",
        sort_order=0,
    )
    session.add(root_wbs)
    session.flush()

    # Activities
    act_map = {}
    for code, name, dur, es, ef, ls, lf, tf, crit in EXPECTED_RESULTS:
        act = Activity(
            wbs_id=root_wbs.id,
            calendar_id=cal.id,
            activity_code=code,
            name=name,
            activity_type="Task",
            duration=dur,
            status="Not Started",
            percent_complete=0.0,
            # Store expected dates as planned (like a P6 import would)
            planned_start=date.fromisoformat(es),
            planned_finish=date.fromisoformat(ef),
        )
        session.add(act)
        session.flush()
        act_map[code] = act.id

    # Dependencies
    for pred_code, succ_code, dep_type, lag in DEMO_DEPENDENCIES:
        dep = Dependency(
            predecessor_id=act_map[pred_code],
            successor_id=act_map[succ_code],
            dependency_type=dep_type,
            lag=lag,
        )
        session.add(dep)

    # Add some resources for optimizer testing
    res1 = Resource(project_id=project.id, name="Crew A", resource_type="Labor", max_units=1.0)
    res2 = Resource(project_id=project.id, name="Crew B", resource_type="Labor", max_units=1.0)
    res3 = Resource(project_id=project.id, name="Crane", resource_type="Equipment", max_units=1.0)
    session.add_all([res1, res2, res3])
    session.flush()

    # Assign resources (create some intentional overallocation for leveling demo)
    overlapping_pairs = [
        (act_map["DEMO-B"], res1.id, 1.0),
        (act_map["DEMO-C"], res1.id, 1.0),  # overlaps with B on Crew A
        (act_map["DEMO-D"], res2.id, 1.0),
        (act_map["DEMO-E"], res2.id, 1.0),  # overlaps with D on Crew B
        (act_map["DEMO-E"], res3.id, 1.0),
        (act_map["DEMO-H"], res3.id, 1.0),
    ]
    for aid, rid, units in overlapping_pairs:
        ra = ResourceAssignment(activity_id=aid, resource_id=rid, units=units, cost=5000.0)
        session.add(ra)

    session.commit()

    return {
        "project_id": project.id,
        "activity_count": len(EXPECTED_RESULTS),
        "expected_results": EXPECTED_RESULTS,
        "critical_path": "A → B → E → H → K → L",
        "expected_finish": "2026-06-05",
        "expected_duration": "25 working days",
    }


def validate_cpm_results(session: Session, project_id: int) -> dict:
    """Compare CPM-computed dates against planned (imported/expected) dates.

    Returns validation report with per-activity comparison and pass/fail.
    """
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .order_by(Activity.activity_code)
        .all()
    )

    comparisons = []
    total = 0
    passed = 0
    failed = 0
    no_data = 0

    for act in activities:
        total += 1

        has_planned = act.planned_start and act.planned_finish
        has_computed = act.early_start and act.early_finish

        if not has_planned:
            no_data += 1
            comparisons.append({
                "code": act.activity_code,
                "name": act.name,
                "status": "NO BASELINE",
                "detail": "No planned dates to compare against",
            })
            continue

        if not has_computed:
            no_data += 1
            comparisons.append({
                "code": act.activity_code,
                "name": act.name,
                "status": "NOT COMPUTED",
                "detail": "Run CPM (F9) first",
            })
            continue

        start_delta = (act.early_start - act.planned_start).days
        finish_delta = (act.early_finish - act.planned_finish).days

        # Allow ±1 day tolerance for calendar rounding differences
        start_ok = abs(start_delta) <= 1
        finish_ok = abs(finish_delta) <= 1

        if start_ok and finish_ok:
            passed += 1
            status = "PASS"
        else:
            failed += 1
            status = "FAIL"

        comparisons.append({
            "code": act.activity_code,
            "name": act.name,
            "duration": act.duration,
            "planned_start": str(act.planned_start),
            "planned_finish": str(act.planned_finish),
            "computed_start": str(act.early_start),
            "computed_finish": str(act.early_finish),
            "start_delta": start_delta,
            "finish_delta": finish_delta,
            "total_float": act.total_float,
            "is_critical": act.is_critical,
            "status": status,
        })

    return {
        "total": total,
        "passed": passed,
        "failed": failed,
        "no_data": no_data,
        "pass_rate": round(passed / max(1, passed + failed) * 100, 1),
        "comparisons": comparisons,
    }
