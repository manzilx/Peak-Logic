"""Primavera P6 PDF report importer.

Extracts schedule data from PDF exports of Primavera reports
using pdfplumber for table extraction.
"""

import re
from datetime import datetime
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from db.models import Activity, Calendar, Dependency, Project, WBSNode


# Common column header patterns in Primavera PDF exports
COLUMN_PATTERNS = {
    "activity_id": re.compile(r"activity\s*id|act\.?\s*id|code", re.IGNORECASE),
    "activity_name": re.compile(r"activity\s*name|description|task\s*name", re.IGNORECASE),
    "duration": re.compile(r"orig.*dur|duration|dur\.?$", re.IGNORECASE),
    "remaining_duration": re.compile(r"remain.*dur|rem\.?\s*dur", re.IGNORECASE),
    "start": re.compile(r"^start$|early\s*start|plan.*start|bl\s*start", re.IGNORECASE),
    "finish": re.compile(r"^finish$|early\s*finish|plan.*finish|bl\s*finish", re.IGNORECASE),
    "actual_start": re.compile(r"actual\s*start|act\.?\s*start", re.IGNORECASE),
    "actual_finish": re.compile(r"actual\s*finish|act\.?\s*finish", re.IGNORECASE),
    "total_float": re.compile(r"total\s*float|tot\.?\s*float|tf$", re.IGNORECASE),
    "percent_complete": re.compile(r"%\s*comp|pct.*comp|complete.*%|physical.*%", re.IGNORECASE),
    "predecessors": re.compile(r"predecessor|pred\.?$", re.IGNORECASE),
    "wbs": re.compile(r"^wbs$|wbs\s*code|wbs\s*name", re.IGNORECASE),
}

DATE_FORMATS = [
    "%d-%b-%y",    # 15-Jan-24
    "%d-%b-%Y",    # 15-Jan-2024
    "%m/%d/%Y",    # 01/15/2024
    "%m/%d/%y",    # 01/15/24
    "%Y-%m-%d",    # 2024-01-15
    "%d/%m/%Y",    # 15/01/2024
    "%b %d, %Y",   # Jan 15, 2024
    "%d %b %Y",    # 15 Jan 2024
]


def import_pdf(session: Session, file_content: bytes, filename: str = "import.pdf") -> dict:
    """Import schedule data from a Primavera PDF report.

    Args:
        session: Database session
        file_content: Raw bytes of the PDF file
        filename: Original filename for reference

    Returns:
        dict with import statistics and the project_id
    """
    stats = {
        "project_id": None,
        "activities": 0,
        "dependencies": 0,
        "wbs_nodes": 0,
        "pages_scanned": 0,
        "tables_found": 0,
        "errors": [],
        "warnings": [],
    }

    try:
        import pdfplumber
    except ImportError:
        stats["errors"].append("pdfplumber not installed. Run: pip install pdfplumber")
        return stats

    import io
    try:
        pdf = pdfplumber.open(io.BytesIO(file_content))
    except Exception as e:
        stats["errors"].append(f"Failed to open PDF: {e}")
        return stats

    # Extract all tables from all pages
    all_rows = []
    column_map = {}

    for page_num, page in enumerate(pdf.pages):
        stats["pages_scanned"] += 1
        tables = page.extract_tables()
        if not tables:
            continue

        for table in tables:
            stats["tables_found"] += 1
            if not table or len(table) < 2:
                continue

            # First row is typically headers
            headers = table[0]
            if not headers:
                continue

            # Map headers to known fields
            if not column_map:
                column_map = _map_columns(headers)
                if not column_map:
                    continue

            # Process data rows
            for row in table[1:]:
                if not row or all(c is None or str(c).strip() == "" for c in row):
                    continue
                all_rows.append(row)

    pdf.close()

    if not all_rows:
        stats["errors"].append("No schedule data tables found in PDF")
        return stats

    if not column_map:
        stats["errors"].append("Could not identify column headers in PDF tables")
        return stats

    # Create project
    project_name = filename.replace(".pdf", "").replace("_", " ").title()
    project = Project(
        name=project_name,
        start_date=datetime.now().date(),
        status="Active",
    )
    session.add(project)
    session.flush()
    stats["project_id"] = project.id

    # Create default calendar
    cal = Calendar(
        project_id=project.id,
        name="Standard 5-Day",
        work_days=31,
        is_default=True,
    )
    session.add(cal)
    session.flush()

    # Process WBS nodes
    wbs_map: Dict[str, int] = {}
    root_wbs = WBSNode(
        project_id=project.id,
        code="ROOT",
        name=project_name,
    )
    session.add(root_wbs)
    session.flush()
    wbs_map["ROOT"] = root_wbs.id

    # Import activities
    act_code_map: Dict[str, int] = {}  # activity_code -> activity.id

    for row in all_rows:
        try:
            act_data = _extract_activity(row, column_map)
            if not act_data.get("activity_code"):
                continue

            # Handle WBS
            wbs_code = act_data.get("wbs", "ROOT")
            if wbs_code and wbs_code not in wbs_map:
                wbs_node = WBSNode(
                    project_id=project.id,
                    parent_id=root_wbs.id,
                    code=wbs_code,
                    name=wbs_code,
                )
                session.add(wbs_node)
                session.flush()
                wbs_map[wbs_code] = wbs_node.id
                stats["wbs_nodes"] += 1

            wbs_id = wbs_map.get(wbs_code, root_wbs.id)

            activity = Activity(
                wbs_id=wbs_id,
                calendar_id=cal.id,
                activity_code=act_data["activity_code"],
                name=act_data.get("activity_name", act_data["activity_code"]),
                duration=act_data.get("duration", 0),
                percent_complete=act_data.get("percent_complete", 0.0),
                status=_infer_status(act_data),
                planned_start=act_data.get("start"),
                planned_finish=act_data.get("finish"),
                actual_start=act_data.get("actual_start"),
                actual_finish=act_data.get("actual_finish"),
                total_float=act_data.get("total_float"),
                activity_type="Milestone" if act_data.get("duration", 1) == 0 else "Task",
            )
            session.add(activity)
            session.flush()
            act_code_map[act_data["activity_code"]] = activity.id
            stats["activities"] += 1

            # Update project start if needed
            if act_data.get("start") and (not project.start_date or act_data["start"] < project.start_date):
                project.start_date = act_data["start"]

        except Exception as e:
            stats["warnings"].append(f"Row parse error: {e}")

    # Parse predecessor relationships
    for row in all_rows:
        act_data = _extract_activity(row, column_map)
        act_code = act_data.get("activity_code")
        pred_str = act_data.get("predecessors")
        if not act_code or not pred_str:
            continue

        succ_id = act_code_map.get(act_code)
        if not succ_id:
            continue

        for pred_ref in _parse_predecessors(pred_str):
            pred_id = act_code_map.get(pred_ref["code"])
            if pred_id and pred_id != succ_id:
                dep = Dependency(
                    predecessor_id=pred_id,
                    successor_id=succ_id,
                    dependency_type=pred_ref.get("type", "FS"),
                    lag=pred_ref.get("lag", 0),
                )
                session.add(dep)
                stats["dependencies"] += 1

    session.commit()
    return stats


def _map_columns(headers: List) -> Dict[str, int]:
    """Map header strings to column indices using pattern matching."""
    col_map = {}
    for idx, header in enumerate(headers):
        if not header:
            continue
        header_str = str(header).strip()
        for field, pattern in COLUMN_PATTERNS.items():
            if pattern.search(header_str) and field not in col_map:
                col_map[field] = idx
                break
    return col_map


def _extract_activity(row: List, column_map: Dict[str, int]) -> dict:
    """Extract activity data from a row using the column map."""
    data = {}

    def get_val(field):
        idx = column_map.get(field)
        if idx is not None and idx < len(row):
            val = row[idx]
            return str(val).strip() if val else None
        return None

    data["activity_code"] = get_val("activity_id")
    data["activity_name"] = get_val("activity_name")
    data["wbs"] = get_val("wbs")

    # Duration
    dur_str = get_val("duration")
    if dur_str:
        try:
            data["duration"] = int(float(re.sub(r"[^\d.]", "", dur_str)))
        except (ValueError, TypeError):
            data["duration"] = 0

    # Dates
    for field in ("start", "finish", "actual_start", "actual_finish"):
        val = get_val(field)
        if val:
            data[field] = _parse_date(val)

    # Total float
    tf_str = get_val("total_float")
    if tf_str:
        try:
            data["total_float"] = int(float(re.sub(r"[^\d.\-]", "", tf_str)))
        except (ValueError, TypeError):
            pass

    # Percent complete
    pct_str = get_val("percent_complete")
    if pct_str:
        try:
            data["percent_complete"] = float(re.sub(r"[^\d.]", "", pct_str))
        except (ValueError, TypeError):
            data["percent_complete"] = 0.0

    # Predecessors (raw string)
    data["predecessors"] = get_val("predecessors")

    return data


def _parse_date(date_str: str) -> Optional:
    """Try multiple date formats to parse a date string."""
    if not date_str:
        return None
    date_str = date_str.strip().rstrip("*A")  # Remove trailing markers
    for fmt in DATE_FORMATS:
        try:
            return datetime.strptime(date_str, fmt).date()
        except (ValueError, TypeError):
            continue
    return None


def _parse_predecessors(pred_str: str) -> List[dict]:
    """Parse predecessor string like 'A1000FS, A1010SS+2d, A1020'.

    Returns list of dicts with keys: code, type, lag
    """
    if not pred_str:
        return []

    results = []
    # Split on comma, semicolon, or newline
    parts = re.split(r"[,;\n]+", pred_str)

    for part in parts:
        part = part.strip()
        if not part:
            continue

        # Pattern: CODE[TYPE][+/-LAGd]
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


def _infer_status(act_data: dict) -> str:
    """Infer activity status from available data."""
    if act_data.get("actual_finish"):
        return "Complete"
    if act_data.get("actual_start"):
        return "In Progress"
    pct = act_data.get("percent_complete", 0)
    if pct and pct >= 100:
        return "Complete"
    if pct and pct > 0:
        return "In Progress"
    return "Not Started"
