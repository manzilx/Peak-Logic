"""Excel schedule importer.

Auto-detects column headers and parses predecessor strings.
Supports .xlsx and .xls files via openpyxl.
"""

import re
from datetime import datetime, date as date_type
from typing import Dict, List, Optional

from sqlalchemy.orm import Session

from db.models import Activity, Calendar, Dependency, Project, WBSNode


# Column header patterns for auto-detection
HEADER_PATTERNS = {
    "id": re.compile(r"^(id|#|no\.?|task\s*id|activity\s*id|act\.?\s*id|code)$", re.IGNORECASE),
    "name": re.compile(r"(task\s*name|activity\s*name|name|description|title)", re.IGNORECASE),
    "duration": re.compile(r"(duration|dur\.?$|orig.*dur)", re.IGNORECASE),
    "start": re.compile(r"(^start$|start\s*date|early\s*start|plan.*start)", re.IGNORECASE),
    "finish": re.compile(r"(^finish$|finish\s*date|end\s*date|early\s*finish|plan.*finish)", re.IGNORECASE),
    "predecessors": re.compile(r"(predecessor|pred\.?$|depends\s*on|dependency)", re.IGNORECASE),
    "percent_complete": re.compile(r"(%\s*comp|complete|progress|pct)", re.IGNORECASE),
    "resources": re.compile(r"(resource|assigned\s*to|owner)", re.IGNORECASE),
    "wbs": re.compile(r"(^wbs$|wbs\s*code|outline\s*level|wbs\s*name)", re.IGNORECASE),
    "actual_start": re.compile(r"(actual\s*start|act\.?\s*start)", re.IGNORECASE),
    "actual_finish": re.compile(r"(actual\s*finish|act\.?\s*finish|act\.?\s*end)", re.IGNORECASE),
    "total_float": re.compile(r"(total\s*float|float|slack|tot\.?\s*float)", re.IGNORECASE),
    "notes": re.compile(r"(notes|comments|remarks)", re.IGNORECASE),
}


def import_excel(session: Session, file_content: bytes, filename: str = "import.xlsx") -> dict:
    """Import a schedule from an Excel file.

    Args:
        session: Database session
        file_content: Raw bytes of the Excel file
        filename: Original filename

    Returns:
        dict with import statistics and the project_id
    """
    stats = {
        "project_id": None,
        "activities": 0,
        "dependencies": 0,
        "wbs_nodes": 0,
        "errors": [],
        "warnings": [],
        "columns_detected": {},
    }

    try:
        import openpyxl
    except ImportError:
        stats["errors"].append("openpyxl not installed. Run: pip install openpyxl")
        return stats

    import io
    try:
        wb = openpyxl.load_workbook(io.BytesIO(file_content), read_only=True, data_only=True)
    except Exception as e:
        stats["errors"].append(f"Failed to open Excel file: {e}")
        return stats

    # Use the first worksheet
    ws = wb.active
    if ws is None:
        stats["errors"].append("No worksheets found")
        return stats

    # Read all rows
    rows = list(ws.iter_rows(values_only=True))
    if len(rows) < 2:
        stats["errors"].append("File has less than 2 rows (need headers + data)")
        return stats

    # Find header row (first row with multiple non-empty cells)
    header_row_idx = 0
    for i, row in enumerate(rows[:5]):
        non_empty = sum(1 for c in row if c is not None and str(c).strip())
        if non_empty >= 3:
            header_row_idx = i
            break

    headers = rows[header_row_idx]
    column_map = _detect_columns(headers)
    stats["columns_detected"] = {k: str(headers[v]) for k, v in column_map.items()}

    if "name" not in column_map and "id" not in column_map:
        stats["errors"].append("Could not detect required columns (need at least Name or ID)")
        return stats

    # Create project
    project_name = filename.replace(".xlsx", "").replace(".xls", "").replace("_", " ").title()
    project = Project(
        name=project_name,
        start_date=datetime.now().date(),
        status="Active",
    )
    session.add(project)
    session.flush()
    stats["project_id"] = project.id

    # Default calendar
    cal = Calendar(
        project_id=project.id,
        name="Standard 5-Day",
        work_days=31,
        is_default=True,
    )
    session.add(cal)
    session.flush()

    # Root WBS
    root_wbs = WBSNode(
        project_id=project.id,
        code="ROOT",
        name=project_name,
    )
    session.add(root_wbs)
    session.flush()
    wbs_map: Dict[str, int] = {"ROOT": root_wbs.id}

    # Process data rows
    act_code_map: Dict[str, int] = {}  # row_id/code -> activity.id
    predecessor_queue: List[tuple] = []  # (activity_id, pred_string)

    data_rows = rows[header_row_idx + 1:]
    for row_num, row in enumerate(data_rows, start=1):
        if not row or all(c is None or str(c).strip() == "" for c in row):
            continue

        try:
            act_data = _extract_row(row, column_map, row_num)
            if not act_data.get("name") and not act_data.get("id"):
                continue

            code = act_data.get("id") or f"A{row_num:04d}"
            name = act_data.get("name") or code

            # WBS handling
            wbs_code = act_data.get("wbs", "ROOT")
            if wbs_code and wbs_code not in wbs_map:
                wbs_node = WBSNode(
                    project_id=project.id,
                    parent_id=root_wbs.id,
                    code=str(wbs_code),
                    name=str(wbs_code),
                )
                session.add(wbs_node)
                session.flush()
                wbs_map[wbs_code] = wbs_node.id
                stats["wbs_nodes"] += 1

            wbs_id = wbs_map.get(wbs_code, root_wbs.id)

            duration = act_data.get("duration", 0)
            activity = Activity(
                wbs_id=wbs_id,
                calendar_id=cal.id,
                activity_code=str(code),
                name=str(name),
                duration=duration,
                percent_complete=act_data.get("percent_complete", 0.0),
                status=_infer_status(act_data),
                planned_start=act_data.get("start"),
                planned_finish=act_data.get("finish"),
                actual_start=act_data.get("actual_start"),
                actual_finish=act_data.get("actual_finish"),
                total_float=act_data.get("total_float"),
                activity_type="Milestone" if duration == 0 else "Task",
            )
            session.add(activity)
            session.flush()
            act_code_map[str(code)] = activity.id
            # Also map by row number for numeric predecessor references
            act_code_map[str(row_num)] = activity.id
            stats["activities"] += 1

            # Queue predecessors for second pass
            if act_data.get("predecessors"):
                predecessor_queue.append((activity.id, act_data["predecessors"]))

            # Update project start
            if act_data.get("start") and (not project.start_date or act_data["start"] < project.start_date):
                project.start_date = act_data["start"]

        except Exception as e:
            stats["warnings"].append(f"Row {row_num}: {e}")

    # Process predecessors
    for act_id, pred_str in predecessor_queue:
        for pred_ref in _parse_pred_string(pred_str):
            pred_id = act_code_map.get(pred_ref["code"])
            if pred_id and pred_id != act_id:
                dep = Dependency(
                    predecessor_id=pred_id,
                    successor_id=act_id,
                    dependency_type=pred_ref.get("type", "FS"),
                    lag=pred_ref.get("lag", 0),
                )
                session.add(dep)
                stats["dependencies"] += 1

    session.commit()
    wb.close()
    return stats


def _detect_columns(headers) -> Dict[str, int]:
    """Auto-detect column types from header row."""
    col_map = {}
    for idx, header in enumerate(headers):
        if not header:
            continue
        h = str(header).strip()
        for field, pattern in HEADER_PATTERNS.items():
            if pattern.search(h) and field not in col_map:
                col_map[field] = idx
                break
    return col_map


def _extract_row(row, column_map: Dict[str, int], row_num: int) -> dict:
    """Extract activity data from an Excel row."""
    data = {}

    def get_val(field):
        idx = column_map.get(field)
        if idx is not None and idx < len(row):
            return row[idx]
        return None

    data["id"] = _to_str(get_val("id"))
    data["name"] = _to_str(get_val("name"))
    data["wbs"] = _to_str(get_val("wbs")) or "ROOT"

    # Duration
    dur = get_val("duration")
    if dur is not None:
        try:
            dur_str = str(dur).strip().lower()
            # Remove suffixes like 'd', 'days', 'hrs'
            dur_num = re.sub(r"[^\d.]", "", dur_str)
            data["duration"] = int(float(dur_num)) if dur_num else 0
        except (ValueError, TypeError):
            data["duration"] = 0
    else:
        data["duration"] = 0

    # Dates
    for field in ("start", "finish", "actual_start", "actual_finish"):
        val = get_val(field)
        data[field] = _to_date(val)

    # Float
    tf = get_val("total_float")
    if tf is not None:
        try:
            data["total_float"] = int(float(str(tf)))
        except (ValueError, TypeError):
            pass

    # Percent complete
    pct = get_val("percent_complete")
    if pct is not None:
        try:
            pct_val = float(str(pct).replace("%", "").strip())
            data["percent_complete"] = pct_val if pct_val <= 100 else pct_val / 100
        except (ValueError, TypeError):
            data["percent_complete"] = 0.0

    # Predecessors (raw string)
    pred = get_val("predecessors")
    data["predecessors"] = _to_str(pred) if pred else None

    return data


def _to_str(val) -> Optional[str]:
    if val is None:
        return None
    s = str(val).strip()
    return s if s else None


def _to_date(val) -> Optional[date_type]:
    if val is None:
        return None
    if isinstance(val, datetime):
        return val.date()
    if isinstance(val, date_type):
        return val
    s = str(val).strip()
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y", "%d-%b-%y", "%d-%b-%Y", "%d/%m/%Y"):
        try:
            return datetime.strptime(s, fmt).date()
        except (ValueError, TypeError):
            continue
    return None


def _parse_pred_string(pred_str: str) -> List[dict]:
    """Parse predecessor string: '3FS+2d, 5SS-1d, 7' etc."""
    results = []
    parts = re.split(r"[,;\n]+", str(pred_str))
    for part in parts:
        part = part.strip()
        if not part:
            continue
        match = re.match(
            r"([A-Za-z0-9_.\-]+)\s*(FS|SS|FF|SF)?\s*([+\-]\s*\d+)?\s*d?",
            part,
        )
        if match:
            code = match.group(1)
            dep_type = match.group(2) or "FS"
            lag_str = match.group(3)
            lag = int(lag_str.replace(" ", "")) if lag_str else 0
            results.append({"code": code, "type": dep_type, "lag": lag})
    return results


def _infer_status(data: dict) -> str:
    if data.get("actual_finish"):
        return "Complete"
    if data.get("actual_start"):
        return "In Progress"
    pct = data.get("percent_complete", 0)
    if pct and pct >= 100:
        return "Complete"
    if pct and pct > 0:
        return "In Progress"
    return "Not Started"
