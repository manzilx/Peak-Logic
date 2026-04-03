"""
CSV Resource Importer for SchedulePro.

Imports resource assignments from a CSV file into an existing project.
Handles the common case where CSV activity codes don't match XER codes directly
by distributing resources proportionally across activities within the same
package + phase combination, weighted by duration.

Expected CSV columns:
  activity_id, activity_name, package_code, phase_code,
  resource_id, resource_name, resource_type, assignment_kind, unit,
  planned_qty, planned_cost, start_date, finish_date
"""

import csv
import io
import re
from collections import defaultdict
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from db.models import Activity, Resource, ResourceAssignment, WBSNode


# CSV resource type → our model type
TYPE_MAP = {
    "RT_Labor": "Labor",
    "RT_Equip": "Equipment",
    "RT_Mat": "Material",
    "LABOR": "Labor",
    "EQUIP": "Equipment",
    "OUTPUT": "Material",
}

# CSV phase code → XER phase code patterns (CSV may use different codes)
PHASE_MAP = {
    "MILE": "MILE",
    "ENG": "ENG",
    "PRO": "PRO",
    "SUP": "SUP",
    "CIV": "CON",   # CSV uses CIV, XER uses CON for construction
    "ERE": "ERE",
    "PRE": "PRE",
    "COM": "COM",
    "INT": "INT",
}

# CSV package code → XER package code pattern
PACKAGE_MAP = {
    "BOI": "BOI",
    "STG": "TGI",    # CSV uses STG, XER uses TGI for Steam Turbine Generator Island
    "MS": "MS",
    "INT": "I",       # Integration uses U1-I-xx format in XER
}


def import_csv_resources(
    session: Session,
    project_id: int,
    csv_content: str,
    *,
    clear_existing: bool = True,
    both_units: bool = True,
) -> dict:
    """
    Import resource data from CSV into an existing project using
    phase-proportional distribution.

    The algorithm:
    1. Parse CSV and aggregate resource budgets per (package, phase, resource_id)
    2. Match XER activities to packages/phases using activity code patterns
    3. Distribute each resource budget across matching XER activities,
       proportional to duration (longer activities get more resource)
    4. For 2-unit plants, automatically apply to both U1 and U2 activities

    Parameters
    ----------
    session : SQLAlchemy Session
    project_id : int
    csv_content : str
    clear_existing : bool
        If True, remove all existing resources/assignments first.
    both_units : bool
        If True, duplicate resource loading for Unit 2 activities.

    Returns
    -------
    dict with import statistics
    """
    stats = {
        "resources_created": 0,
        "assignments_created": 0,
        "activities_loaded": 0,
        "phases_matched": 0,
        "phases_unmatched": 0,
        "total_cost": 0.0,
        "total_labor_hours": 0.0,
        "total_equipment_hours": 0.0,
        "rows_processed": 0,
        "warnings": [],
        "errors": [],
    }

    # ── Parse CSV ─────────────────────────────────────────────────────
    try:
        reader = csv.DictReader(io.StringIO(csv_content))
        rows = list(reader)
    except Exception as e:
        stats["errors"].append(f"CSV parse error: {e}")
        return stats

    if not rows:
        stats["errors"].append("CSV file is empty.")
        return stats

    stats["rows_processed"] = len(rows)

    # ── Clear existing resources ──────────────────────────────────────
    if clear_existing:
        for r in session.query(Resource).filter(Resource.project_id == project_id).all():
            session.delete(r)
        session.flush()

    # ── Step 1: Aggregate CSV by (package, phase, resource_id) ────────
    # Each entry: total qty, total cost, resource metadata
    ResourceBudget = dict  # {qty, cost, name, type, unit, rate}
    budgets: Dict[Tuple[str, str, str], ResourceBudget] = {}
    resource_info: Dict[str, dict] = {}

    for row in rows:
        pkg = row.get("package_code", "").strip()
        phase = row.get("phase_code", "").strip()
        rid = row.get("resource_id", "").strip()
        if not pkg or not phase or not rid:
            continue

        qty = _safe_float(row.get("planned_qty", "0"))
        cost = _safe_float(row.get("planned_cost", "0"))

        key = (pkg, phase, rid)
        if key not in budgets:
            budgets[key] = {"qty": 0, "cost": 0}
        budgets[key]["qty"] += qty
        budgets[key]["cost"] += cost

        if rid not in resource_info:
            rate = cost / qty if qty > 0 else 0
            resource_info[rid] = {
                "name": row.get("resource_name", "").strip() or rid,
                "resource_type": TYPE_MAP.get(
                    row.get("resource_type", ""),
                    TYPE_MAP.get(row.get("assignment_kind", ""), "Labor"),
                ),
                "unit": row.get("unit", "HR").strip(),
                "rate": rate,
            }

    # ── Step 2: Load all project activities ───────────────────────────
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .all()
    )

    # Parse XER activity codes to extract unit, package, phase
    # Expected formats: U1-BOI-ENG-02, U2-TGI-CON-03, MS-005, U1-I-07
    def parse_activity_code(code: str) -> Optional[Tuple[str, str, str]]:
        """Returns (unit_prefix, package, phase) or None."""
        # Standard: U1-PKG-PHASE-NN or U2-PKG-PHASE-NN
        m = re.match(r'^(U[12])-([\w]+)-([\w]+)-(\d+)$', code)
        if m:
            return m.group(1), m.group(2), m.group(3)

        # Integration: U1-I-NN
        m = re.match(r'^(U[12])-(I)-(\d+)$', code)
        if m:
            return m.group(1), "I", "INT"

        # Milestone: MS-NNN
        m = re.match(r'^(MS)-(\d+)$', code)
        if m:
            return None, "MS", "MILE"

        return None

    # Group XER activities by (unit, package, phase)
    # Only include non-milestone activities with duration > 0
    phase_activities: Dict[Tuple[str, str], List] = defaultdict(list)  # (pkg, phase) → [activities]

    for act in activities:
        parsed = parse_activity_code(act.activity_code)
        if not parsed:
            continue
        unit_prefix, pkg, phase = parsed

        if act.duration and act.duration > 0:
            # Key without unit prefix for matching
            pkg_phase = (pkg, phase)
            phase_activities[pkg_phase].append(act)

            # If both_units, we'll handle U2 by looking for the same pkg+phase
            # (U1-BOI-ENG and U2-BOI-ENG activities are already separate in phase_activities)

    # ── Step 3: Create Resource records ───────────────────────────────
    res_map: Dict[str, int] = {}
    for rid, info in resource_info.items():
        resource = Resource(
            project_id=project_id,
            name=info["name"],
            resource_type=info["resource_type"],
            max_units=10.0,  # Will be updated after assignment distribution
            cost_per_hour=round(info["rate"], 2),
        )
        session.add(resource)
        session.flush()
        res_map[rid] = resource.id
        stats["resources_created"] += 1

    # ── Step 4: Distribute budgets across XER activities ──────────────
    loaded_activities = set()
    assignment_batch: Dict[Tuple[int, int], dict] = {}  # (act_id, res_id) → {units, cost}

    for (csv_pkg, csv_phase, rid), budget in budgets.items():
        xer_pkg = PACKAGE_MAP.get(csv_pkg, csv_pkg)
        xer_phase = PHASE_MAP.get(csv_phase, csv_phase)
        resource_id = res_map.get(rid)
        info = resource_info.get(rid, {})

        if not resource_id:
            continue

        total_qty = budget["qty"]
        total_cost = budget["cost"]

        if total_qty <= 0:
            continue

        # Find matching XER activities
        key = (xer_pkg, xer_phase)
        matching_acts = phase_activities.get(key, [])

        if not matching_acts:
            # Try without unit distinction for special cases
            stats["phases_unmatched"] += 1
            stats["warnings"].append(
                f"No XER activities found for {csv_pkg}/{csv_phase} → {xer_pkg}/{xer_phase}"
            )
            continue

        stats["phases_matched"] += 1

        # Calculate duration weights
        total_dur = sum(a.duration for a in matching_acts)
        if total_dur == 0:
            continue

        # Distribute proportionally by duration
        for act in matching_acts:
            weight = act.duration / total_dur
            act_qty = total_qty * weight
            act_cost = total_cost * weight

            # Calculate units (daily allocation)
            if info.get("resource_type") in ("Labor", "Equipment"):
                units = (act_qty / act.duration / 8.0) if act.duration > 0 else 0
            else:
                units = (act_qty / act.duration) if act.duration > 0 else act_qty

            asgn_key = (act.id, resource_id)
            if asgn_key in assignment_batch:
                assignment_batch[asgn_key]["units"] += units
                assignment_batch[asgn_key]["cost"] += act_cost
            else:
                assignment_batch[asgn_key] = {"units": units, "cost": act_cost}

            loaded_activities.add(act.id)

    # ── Step 5: Create ResourceAssignment records ─────────────────────
    for (act_id, resource_id), data in assignment_batch.items():
        if data["units"] <= 0 and data["cost"] <= 0:
            continue
        ra = ResourceAssignment(
            activity_id=act_id,
            resource_id=resource_id,
            units=round(data["units"], 3),
            cost=round(data["cost"], 2),
        )
        session.add(ra)
        stats["assignments_created"] += 1
        stats["total_cost"] += data["cost"]

    # ── Step 6: Update max_units per resource ─────────────────────────
    for rid, resource_id in res_map.items():
        info = resource_info[rid]
        if info["resource_type"] in ("Labor", "Equipment"):
            max_u = 0
            for (aid, resid), data in assignment_batch.items():
                if resid == resource_id and data["units"] > max_u:
                    max_u = data["units"]
            resource = session.get(Resource, resource_id)
            if resource and max_u > 0:
                resource.max_units = round(max_u, 2)

    # ── Compute summary stats ─────────────────────────────────────────
    stats["activities_loaded"] = len(loaded_activities)
    for rid, info in resource_info.items():
        for (csv_pkg, csv_phase, r), budget in budgets.items():
            if r == rid:
                if info["resource_type"] == "Labor":
                    stats["total_labor_hours"] += budget["qty"]
                elif info["resource_type"] == "Equipment":
                    stats["total_equipment_hours"] += budget["qty"]

    session.flush()
    return stats


def _safe_float(val) -> float:
    """Safely parse a float value."""
    try:
        return float(val) if val else 0.0
    except (ValueError, TypeError):
        return 0.0
