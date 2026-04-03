"""Primavera P6 XER file importer.

Parses XER files (tab-delimited text format) and maps them to our data model.
Uses the xerparser library first, with a fallback raw parser for files
that xerparser rejects (e.g., templates missing TASK table).
"""

import io
from datetime import datetime
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from db.models import (
    Activity, Calendar, CalendarException, Dependency,
    Project, Resource, ResourceAssignment, WBSNode,
)


# Dependency type mapping from Primavera codes
XER_DEP_MAP = {
    "PR_FS": "FS",
    "PR_SS": "SS",
    "PR_FF": "FF",
    "PR_SF": "SF",
}

# Activity status mapping
XER_STATUS_MAP = {
    "TK_NotStart": "Not Started",
    "TK_Active": "In Progress",
    "TK_Complete": "Complete",
}


def import_xer(session: Session, file_content: bytes, filename: str = "import.xer") -> dict:
    """Import a Primavera P6 XER file.

    Tries xerparser first; falls back to raw tab-delimited parsing if that fails.
    """
    stats = {
        "project_id": None,
        "activities": 0,
        "dependencies": 0,
        "wbs_nodes": 0,
        "resources": 0,
        "resource_assignments": 0,
        "calendars": 0,
        "errors": [],
        "warnings": [],
        "parser": "unknown",
    }

    text = file_content.decode("utf-8", errors="replace")

    # Try xerparser first
    try:
        from xerparser import Xer
        xer = Xer(text)
        if xer.projects:
            stats["parser"] = "xerparser"
            return _import_via_xerparser(session, xer, filename, stats)
    except ImportError:
        stats["warnings"].append("xerparser not installed, using raw parser")
    except Exception as e:
        stats["warnings"].append(f"xerparser failed ({e}), falling back to raw parser")

    # Fallback: raw XER parser
    stats["parser"] = "raw"
    return _import_raw_xer(session, text, filename, stats)


# ===========================================================================
# Raw XER parser — handles any XER file including templates
# ===========================================================================

def _parse_xer_tables(text: str) -> Dict[str, List[Dict[str, str]]]:
    """Parse raw XER text into a dict of table_name -> list of row dicts.

    XER format:
      %T <TABLE_NAME>
      %F <field1> <field2> ...   (tab-separated)
      %R <val1>   <val2>  ...   (tab-separated data rows)
      %R ...
    """
    tables: Dict[str, List[Dict[str, str]]] = {}
    current_table = None
    fields: List[str] = []

    for line in text.splitlines():
        line = line.rstrip("\r\n")
        if not line:
            continue

        if line.startswith("%T"):
            current_table = line.split("\t")[1].strip() if "\t" in line else line[2:].strip()
            tables[current_table] = []
            fields = []
        elif line.startswith("%F") and current_table:
            fields = line.split("\t")[1:]  # skip the %F marker
            fields = [f.strip() for f in fields]
        elif line.startswith("%R") and current_table and fields:
            values = line.split("\t")[1:]  # skip the %R marker
            row = {}
            for i, field in enumerate(fields):
                row[field] = values[i].strip() if i < len(values) else ""
            tables[current_table].append(row)

    return tables


def _import_raw_xer(session: Session, text: str, filename: str, stats: dict) -> dict:
    """Import XER using raw tab-delimited parsing."""

    tables = _parse_xer_tables(text)

    if not tables:
        stats["errors"].append("No tables found in XER file. File may be empty or not in XER format.")
        return stats

    stats["warnings"].append(f"Tables found: {', '.join(tables.keys())}")

    # --- Project ---
    project_rows = tables.get("PROJECT", [])
    if project_rows:
        prow = project_rows[0]
        project_name = prow.get("proj_short_name", "") or prow.get("proj_long_name", "") or filename
        start_str = prow.get("plan_start_date", "") or prow.get("scd_end_date", "")
        data_date_str = prow.get("last_recalc_date", "")
        finish_str = prow.get("plan_end_date", "") or prow.get("scd_end_date", "")
    else:
        project_name = filename.replace(".xer", "")
        start_str = ""
        data_date_str = ""
        finish_str = ""

    project = Project(
        name=project_name,
        start_date=_parse_xer_date(start_str) or datetime.now().date(),
        data_date=_parse_xer_date(data_date_str),
        finish_date=_parse_xer_date(finish_str),
        status="Active",
    )
    session.add(project)
    session.flush()
    stats["project_id"] = project.id

    # Grab project ID from XER to filter rows (XER can have multiple projects)
    xer_proj_id = None
    if project_rows:
        xer_proj_id = project_rows[0].get("proj_id", "")

    # --- Calendars ---
    cal_map: Dict[str, int] = {}  # xer clndr_id -> our Calendar.id
    for crow in tables.get("CALENDAR", []):
        clndr_id = crow.get("clndr_id", "")
        cal_name = crow.get("clndr_name", "") or f"Calendar {clndr_id}"

        # Parse the actual clndr_data for work days and exceptions
        clndr_data = crow.get("clndr_data", "")
        if clndr_data:
            day_mask, exceptions = _parse_clndr_data(clndr_data)
        else:
            day_mask = _parse_cal_work_days_from_name(cal_name)
            exceptions = []

        cal = Calendar(
            project_id=project.id,
            name=cal_name,
            work_days=day_mask,
            is_default=(crow.get("default_flag", "") == "Y"),
        )
        session.add(cal)
        session.flush()
        cal_map[clndr_id] = cal.id
        stats["calendars"] += 1

        # Import calendar exceptions (holidays)
        for exc_date, is_working in exceptions:
            exc = CalendarException(
                calendar_id=cal.id,
                date=exc_date,
                is_working=is_working,
                description="Working day override" if is_working else "Holiday (from P6)",
            )
            session.add(exc)

    # Default calendar if none imported
    if not cal_map:
        default_cal = Calendar(
            project_id=project.id, name="Standard 5-Day",
            work_days=31, is_default=True,
        )
        session.add(default_cal)
        session.flush()
        cal_map["default"] = default_cal.id

    # --- WBS ---
    wbs_map: Dict[str, int] = {}  # xer wbs_id -> our WBSNode.id
    wbs_rows = tables.get("PROJWBS", [])
    # Filter to our project
    if xer_proj_id:
        wbs_rows = [w for w in wbs_rows if w.get("proj_id", "") == xer_proj_id or not w.get("proj_id")]

    # First pass: create nodes
    for wrow in wbs_rows:
        wbs_id = wrow.get("wbs_id", "")
        node = WBSNode(
            project_id=project.id,
            code=wrow.get("wbs_short_name", "") or wrow.get("wbs_name", "") or wbs_id,
            name=wrow.get("wbs_name", "") or wrow.get("wbs_short_name", "") or f"WBS {wbs_id}",
            sort_order=_safe_int(wrow.get("seq_num", "0")),
        )
        session.add(node)
        session.flush()
        wbs_map[wbs_id] = node.id
        stats["wbs_nodes"] += 1

    # Second pass: parent relationships
    for wrow in wbs_rows:
        wbs_id = wrow.get("wbs_id", "")
        parent_wbs_id = wrow.get("parent_wbs_id", "")
        if parent_wbs_id and parent_wbs_id in wbs_map and wbs_id in wbs_map:
            node = session.get(WBSNode, wbs_map[wbs_id])
            if node:
                node.parent_id = wbs_map[parent_wbs_id]

    # Root WBS if none imported
    if not wbs_map:
        root_wbs = WBSNode(project_id=project.id, code="ROOT", name=project.name)
        session.add(root_wbs)
        session.flush()
        wbs_map["root"] = root_wbs.id

    # --- Resources ---
    res_map: Dict[str, int] = {}
    for rrow in tables.get("RSRC", []):
        rsrc_id = rrow.get("rsrc_id", "")
        resource = Resource(
            project_id=project.id,
            name=rrow.get("rsrc_name", "") or rrow.get("rsrc_short_name", "") or f"Resource {rsrc_id}",
            resource_type=_map_resource_type(rrow.get("rsrc_type", "")),
            max_units=_safe_float(rrow.get("max_qty_per_hr", "1")) or 1.0,
        )
        session.add(resource)
        session.flush()
        res_map[rsrc_id] = resource.id
        stats["resources"] += 1

    # --- Activities (TASK table) ---
    act_map: Dict[str, int] = {}  # xer task_id -> our Activity.id
    task_rows = tables.get("TASK", [])
    if xer_proj_id:
        task_rows = [t for t in task_rows if t.get("proj_id", "") == xer_proj_id or not t.get("proj_id")]

    for trow in task_rows:
        task_id = trow.get("task_id", "")

        # WBS
        task_wbs_id = trow.get("wbs_id", "")
        wbs_node_id = wbs_map.get(task_wbs_id) or list(wbs_map.values())[0]

        # Calendar
        cal_id = cal_map.get(trow.get("clndr_id", ""))

        # Dates
        planned_start = _parse_xer_date(trow.get("target_start_date") or trow.get("early_start_date"))
        planned_finish = _parse_xer_date(trow.get("target_end_date") or trow.get("early_end_date"))
        actual_start = _parse_xer_date(trow.get("act_start_date"))
        actual_finish = _parse_xer_date(trow.get("act_end_date"))

        # Duration (hours in XER -> convert to days)
        duration_hrs = _safe_float(trow.get("target_drtn_hr_cnt", "0"))
        remain_hrs = _safe_float(trow.get("remain_drtn_hr_cnt", "0"))
        duration = max(int(duration_hrs / 8), 0) if duration_hrs else 0
        if duration == 0 and planned_start and planned_finish:
            duration = max(1, (planned_finish - planned_start).days)

        # Status
        status = XER_STATUS_MAP.get(trow.get("status_code", ""), "Not Started")

        # Percent complete
        pct = _safe_float(trow.get("phys_complete_pct", "0"))

        # Task type
        task_type = trow.get("task_type", "TT_Task")
        if task_type in ("TT_Mile", "TT_FinMile", "TT_StartMile"):
            act_type = "Milestone"
            duration = 0
        elif task_type == "TT_LOE":
            act_type = "LOE"
        else:
            act_type = "Task"

        activity = Activity(
            wbs_id=wbs_node_id,
            calendar_id=cal_id,
            activity_code=trow.get("task_code", "") or task_id,
            name=_strip_wbs_prefix(trow.get("task_name", "") or f"Task {task_id}"),
            activity_type=act_type,
            duration=duration,
            percent_complete=pct,
            status=status,
            planned_start=planned_start,
            planned_finish=planned_finish,
            actual_start=actual_start,
            actual_finish=actual_finish,
        )
        session.add(activity)
        session.flush()
        act_map[task_id] = activity.id
        stats["activities"] += 1

    # --- Dependencies (TASKPRED table) ---
    seen_deps = set()
    for prow in tables.get("TASKPRED", []):
        pred_task_id = prow.get("pred_task_id", "")
        succ_task_id = prow.get("task_id", "")

        pred_act_id = act_map.get(pred_task_id)
        succ_act_id = act_map.get(succ_task_id)

        if not pred_act_id or not succ_act_id or pred_act_id == succ_act_id:
            continue

        dep_type = XER_DEP_MAP.get(prow.get("pred_type", "PR_FS"), "FS")
        lag_hrs = _safe_float(prow.get("lag_hr_cnt", "0"))
        lag = int(lag_hrs / 8) if lag_hrs and abs(lag_hrs) >= 8 else 0

        dep_key = (pred_act_id, succ_act_id, dep_type)
        if dep_key in seen_deps:
            continue
        seen_deps.add(dep_key)

        dep = Dependency(
            predecessor_id=pred_act_id,
            successor_id=succ_act_id,
            dependency_type=dep_type,
            lag=lag,
        )
        session.add(dep)
        stats["dependencies"] += 1

    # --- Resource Assignments (TASKRSRC table) ---
    for arow in tables.get("TASKRSRC", []):
        task_id = arow.get("task_id", "")
        rsrc_id = arow.get("rsrc_id", "")
        act_id = act_map.get(task_id)
        resource_id = res_map.get(rsrc_id)

        if act_id and resource_id:
            ra = ResourceAssignment(
                activity_id=act_id,
                resource_id=resource_id,
                units=_safe_float(arow.get("target_qty_per_hr", "1")) or 1.0,
                cost=_safe_float(arow.get("target_cost", "0")),
            )
            session.add(ra)
            stats["resource_assignments"] += 1

    if stats["activities"] == 0 and stats["wbs_nodes"] > 0:
        stats["warnings"].append(
            "No TASK table found in XER file. WBS structure was imported. "
            "This may be a template file — you can add activities manually."
        )

    session.commit()
    return stats


# ===========================================================================
# xerparser-based import (original code, used when xerparser succeeds)
# ===========================================================================

def _import_via_xerparser(session: Session, xer, filename: str, stats: dict) -> dict:
    """Import using the xerparser library objects."""

    xer_project = list(xer.projects.values())[0]

    project = Project(
        name=xer_project.name if hasattr(xer_project, 'name') else filename,
        start_date=_parse_xer_date(getattr(xer_project, 'start_date', None)) or datetime.now().date(),
        data_date=_parse_xer_date(getattr(xer_project, 'data_date', None)),
        finish_date=_parse_xer_date(getattr(xer_project, 'finish_date', None)),
        status="Active",
    )
    session.add(project)
    session.flush()
    stats["project_id"] = project.id

    # Calendars
    cal_map: Dict = {}
    if hasattr(xer, 'calendars') and xer.calendars:
        for cal_id, xer_cal in xer.calendars.items():
            cal = Calendar(
                project_id=project.id,
                name=getattr(xer_cal, 'name', f'Calendar {cal_id}'),
                work_days=_parse_work_days_obj(xer_cal),
                is_default=getattr(xer_cal, 'is_default', False),
            )
            session.add(cal)
            session.flush()
            cal_map[cal_id] = cal.id
            stats["calendars"] += 1

    if not cal_map:
        default_cal = Calendar(
            project_id=project.id, name="Standard 5-Day", work_days=31, is_default=True,
        )
        session.add(default_cal)
        session.flush()
        cal_map["default"] = default_cal.id

    # WBS
    wbs_map: Dict = {}
    if hasattr(xer_project, 'wbs_nodes') and xer_project.wbs_nodes:
        for wbs in xer_project.wbs_nodes:
            wbs_id = getattr(wbs, 'uid', None) or id(wbs)
            node = WBSNode(
                project_id=project.id,
                code=getattr(wbs, 'code', str(wbs_id)),
                name=getattr(wbs, 'name', f'WBS {wbs_id}'),
                sort_order=getattr(wbs, 'seq_num', 0),
            )
            session.add(node)
            session.flush()
            wbs_map[wbs_id] = node.id
            stats["wbs_nodes"] += 1

        for wbs in xer_project.wbs_nodes:
            wbs_id = getattr(wbs, 'uid', None) or id(wbs)
            parent_id = getattr(wbs, 'parent_wbs_id', None)
            if parent_id and parent_id in wbs_map:
                node = session.get(WBSNode, wbs_map[wbs_id])
                if node:
                    node.parent_id = wbs_map[parent_id]

    if not wbs_map:
        root_wbs = WBSNode(project_id=project.id, code="ROOT", name=project.name)
        session.add(root_wbs)
        session.flush()
        wbs_map["root"] = root_wbs.id

    # Resources
    res_map: Dict = {}
    if hasattr(xer, 'resources') and xer.resources:
        for rsrc_id, xer_rsrc in xer.resources.items():
            resource = Resource(
                project_id=project.id,
                name=getattr(xer_rsrc, 'name', f'Resource {rsrc_id}'),
                resource_type="Labor",
                max_units=1.0,
            )
            session.add(resource)
            session.flush()
            res_map[rsrc_id] = resource.id
            stats["resources"] += 1

    # Activities
    act_map: Dict = {}
    if hasattr(xer_project, 'tasks') and xer_project.tasks:
        for task in xer_project.tasks:
            task_id = getattr(task, 'uid', None) or id(task)

            task_wbs_id = getattr(task, 'wbs_id', None)
            wbs_node_id = wbs_map.get(task_wbs_id) or list(wbs_map.values())[0]

            task_cal_id = getattr(task, 'calendar_id', None) or getattr(task, 'clndr_id', None)
            calendar_id = cal_map.get(task_cal_id)

            planned_start = _safe_date(task, 'start_date') or _safe_date(task, 'early_start_date')
            planned_finish = _safe_date(task, 'finish_date') or _safe_date(task, 'early_end_date')
            actual_start = _safe_date(task, 'act_start_date') or _safe_date(task, 'actual_start')
            actual_finish = _safe_date(task, 'act_end_date') or _safe_date(task, 'actual_finish')

            duration = getattr(task, 'original_duration', None) or getattr(task, 'target_drtn_hr_cnt', None)
            if duration and duration > 24:
                duration = int(duration / 8)
            elif not duration:
                if planned_start and planned_finish:
                    duration = max(1, (planned_finish - planned_start).days)
                else:
                    duration = 0

            status_code = getattr(task, 'status_code', '') or getattr(task, 'status', '')
            status = XER_STATUS_MAP.get(str(status_code), "Not Started")
            pct = getattr(task, 'phys_complete_pct', 0) or getattr(task, 'complete_pct', 0) or 0

            task_type = getattr(task, 'task_type', 'TT_Task')
            if str(task_type) in ('TT_Mile', 'TT_FinMile', 'TT_StartMile'):
                act_type = "Milestone"
                duration = 0
            elif str(task_type) == 'TT_LOE':
                act_type = "LOE"
            else:
                act_type = "Task"

            activity = Activity(
                wbs_id=wbs_node_id,
                calendar_id=calendar_id,
                activity_code=getattr(task, 'task_code', '') or getattr(task, 'code', str(task_id)),
                name=getattr(task, 'name', '') or getattr(task, 'task_name', f'Task {task_id}'),
                activity_type=act_type,
                duration=int(duration) if duration else 0,
                percent_complete=float(pct) if pct else 0.0,
                status=status,
                planned_start=planned_start,
                planned_finish=planned_finish,
                actual_start=actual_start,
                actual_finish=actual_finish,
            )
            session.add(activity)
            session.flush()
            act_map[task_id] = activity.id
            stats["activities"] += 1

    # Dependencies
    seen_deps = set()
    if hasattr(xer_project, 'relationships') and xer_project.relationships:
        for rel in xer_project.relationships:
            pred_id = getattr(rel, 'predecessor', None) or getattr(rel, 'pred_task_id', None)
            succ_id = getattr(rel, 'successor', None) or getattr(rel, 'task_id', None)

            if hasattr(pred_id, 'uid'):
                pred_id = pred_id.uid
            if hasattr(succ_id, 'uid'):
                succ_id = succ_id.uid

            pred_act_id = act_map.get(pred_id)
            succ_act_id = act_map.get(succ_id)

            if not pred_act_id or not succ_act_id or pred_act_id == succ_act_id:
                continue

            dep_type_raw = getattr(rel, 'link', '') or getattr(rel, 'pred_type', 'PR_FS')
            dep_type = XER_DEP_MAP.get(str(dep_type_raw), "FS")

            lag = getattr(rel, 'lag', 0) or getattr(rel, 'lag_hr_cnt', 0) or 0
            if lag and lag > 24:
                lag = int(lag / 8)

            dep_key = (pred_act_id, succ_act_id, dep_type)
            if dep_key in seen_deps:
                continue
            seen_deps.add(dep_key)

            dep = Dependency(
                predecessor_id=pred_act_id,
                successor_id=succ_act_id,
                dependency_type=dep_type,
                lag=int(lag) if lag else 0,
            )
            session.add(dep)
            stats["dependencies"] += 1

    # Resource assignments (xerparser path)
    if hasattr(xer_project, 'tasks') and xer_project.tasks:
        for task in xer_project.tasks:
            task_id = getattr(task, 'uid', None) or id(task)
            act_id = act_map.get(task_id)
            if not act_id:
                continue
            # Some xerparser versions expose task_resources
            task_resources = getattr(task, 'resources', None) or getattr(task, 'task_resources', [])
            if task_resources:
                for tr in task_resources:
                    rsrc_uid = getattr(tr, 'resource_id', None) or getattr(tr, 'rsrc_id', None)
                    resource_id = res_map.get(rsrc_uid)
                    if resource_id:
                        units = getattr(tr, 'target_qty', None) or getattr(tr, 'units_per_time', None) or 1.0
                        cost = getattr(tr, 'target_cost', None) or getattr(tr, 'cost', None) or 0.0
                        ra = ResourceAssignment(
                            activity_id=act_id,
                            resource_id=resource_id,
                            units=float(units) if units else 1.0,
                            cost=float(cost) if cost else 0.0,
                        )
                        session.add(ra)
                        stats["resource_assignments"] += 1

    session.commit()
    return stats


# ===========================================================================
# Helper functions
# ===========================================================================

def _parse_xer_date(val) -> Optional:
    """Parse various date formats from XER data."""
    if val is None:
        return None
    if isinstance(val, datetime):
        return val.date()
    if hasattr(val, 'date') and callable(val.date):
        return val.date()
    if isinstance(val, str):
        val = val.strip()
        if not val:
            return None
        for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%d", "%d-%b-%y", "%m/%d/%Y"):
            try:
                return datetime.strptime(val, fmt).date()
            except (ValueError, AttributeError):
                continue
    return None


def _safe_date(obj, attr_name: str):
    """Safely get and parse a date attribute from an XER object."""
    val = getattr(obj, attr_name, None)
    return _parse_xer_date(val)


def _safe_int(val: str) -> int:
    try:
        return int(float(val)) if val else 0
    except (ValueError, TypeError):
        return 0


def _strip_wbs_prefix(name: str) -> str:
    """Strip redundant WBS path prefix from P6 task names.

    P6 often encodes task names as 'WBS Level1 - Level2 - Activity Description'.
    We keep only the activity description (last segment) since the WBS hierarchy
    already provides the full context.
    """
    parts = name.split(" - ")
    if len(parts) >= 3:
        return parts[-1].strip()
    return name


def _safe_float(val: str) -> float:
    try:
        return float(val) if val else 0.0
    except (ValueError, TypeError):
        return 0.0


def _parse_work_days_obj(xer_cal) -> int:
    """Parse calendar work days from xerparser object into a bitmask."""
    work_days = getattr(xer_cal, 'work_days', None)
    if isinstance(work_days, int):
        return work_days
    return _parse_cal_work_days_from_name(getattr(xer_cal, 'name', ''))


def _parse_cal_work_days_from_name(name: str) -> int:
    """Guess work day bitmask from calendar name (fallback only)."""
    name_lower = name.lower()
    if '7' in name_lower or 'seven' in name_lower or '24' in name_lower:
        return 127  # All days
    if '6' in name_lower or 'six' in name_lower:
        return 63   # Mon-Sat
    return 31  # Mon-Fri default


def _parse_clndr_data(clndr_data: str) -> Tuple[int, list]:
    """Parse Primavera clndr_data string to extract work day bitmask and exceptions.

    P6 convention: day 1=Sun, 2=Mon, 3=Tue, 4=Wed, 5=Thu, 6=Fri, 7=Sat
    Our bitmask:   bit 0=Mon, 1=Tue, 2=Wed, 3=Thu, 4=Fri, 5=Sat, 6=Sun

    Returns (bitmask, list_of_exception_dates)
    """
    import re
    from datetime import date, timedelta

    if not clndr_data:
        return 31, []  # default Mon-Fri

    # Map P6 day numbers to our bitmask positions
    # P6: 1=Sun->bit6, 2=Mon->bit0, 3=Tue->bit1, 4=Wed->bit2, 5=Thu->bit3, 6=Fri->bit4, 7=Sat->bit5
    p6_to_bit = {1: 6, 2: 0, 3: 1, 4: 2, 5: 3, 6: 4, 7: 5}

    # Extract DaysOfWeek section — find which days have shift data
    bitmask = 0
    day_matches = re.findall(r'\(0\|\|(\d)\(\)(.*?)\)\)', clndr_data)
    for day_num_str, shifts in day_matches:
        day_num = int(day_num_str)
        if day_num in p6_to_bit and 's|' in shifts:
            bitmask |= (1 << p6_to_bit[day_num])

    if bitmask == 0:
        bitmask = 31  # fallback Mon-Fri

    # Extract exceptions (non-working days encoded as day serial numbers)
    # Format: (0||N(d|SERIAL)()) where SERIAL is days since 1899-12-30
    epoch = date(1899, 12, 30)
    exception_dates = []

    exc_matches = re.findall(r'\(0\|\|\d+\(d\|(\d+)\)(\(.*?\))?\)', clndr_data)
    for serial_str, shift_data in exc_matches:
        try:
            exc_date = epoch + timedelta(days=int(serial_str))
            # If exception has shift data inside, it's a working exception (override to work)
            is_working = 's|' in shift_data if shift_data else False
            exception_dates.append((exc_date, is_working))
        except (ValueError, OverflowError):
            continue

    return bitmask, exception_dates


def _map_resource_type(xer_type: str) -> str:
    """Map XER resource type to our model."""
    xer_type = xer_type.upper()
    if "LABOR" in xer_type or xer_type == "RT_Labor":
        return "Labor"
    if "EQUIP" in xer_type or xer_type == "RT_Equip":
        return "Equipment"
    if "MAT" in xer_type or xer_type == "RT_Mat":
        return "Material"
    return "Labor"
