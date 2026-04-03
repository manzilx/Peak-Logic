"""Excel report exporter with in-cell Gantt chart bars.

Uses xlsxwriter for fast, feature-rich Excel generation with:
- Activity list with styling and conditional formatting
- In-cell Gantt chart using colored cells
- KPI summary sheet
- Resource loading sheet
"""

import io
from datetime import date, timedelta
from typing import Dict, List, Optional

from sqlalchemy.orm import Session

from db.models import (
    Activity, Baseline, BaselineActivity, Dependency,
    Project, Resource, ResourceAssignment, WBSNode,
)


def export_to_excel(
    session: Session,
    project_id: int,
    baseline_id: Optional[int] = None,
    include_gantt: bool = True,
    include_resources: bool = True,
) -> bytes:
    """Export project schedule to a styled Excel workbook.

    Returns bytes of the .xlsx file.
    """
    import xlsxwriter

    output = io.BytesIO()
    wb = xlsxwriter.Workbook(output, {"in_memory": True})

    project = session.get(Project, project_id)
    if not project:
        wb.close()
        return output.getvalue()

    # Styles
    header_fmt = wb.add_format({
        "bold": True, "bg_color": "#2C3E50", "font_color": "white",
        "border": 1, "text_wrap": True, "valign": "vcenter",
    })
    critical_fmt = wb.add_format({
        "bg_color": "#FADBD8", "font_color": "#C0392B", "border": 1,
    })
    normal_fmt = wb.add_format({"border": 1})
    date_fmt = wb.add_format({"num_format": "yyyy-mm-dd", "border": 1})
    date_critical_fmt = wb.add_format({
        "num_format": "yyyy-mm-dd", "border": 1,
        "bg_color": "#FADBD8", "font_color": "#C0392B",
    })
    pct_fmt = wb.add_format({"num_format": "0%", "border": 1})
    float_neg_fmt = wb.add_format({
        "font_color": "#C0392B", "bold": True, "border": 1,
    })
    float_zero_fmt = wb.add_format({
        "font_color": "#E67E22", "bold": True, "border": 1,
    })
    gantt_critical = wb.add_format({"bg_color": "#ef4444"})
    gantt_normal = wb.add_format({"bg_color": "#3498DB"})
    gantt_complete = wb.add_format({"bg_color": "#27AE60"})
    gantt_baseline = wb.add_format({"bg_color": "#BDC3C7"})
    gantt_today = wb.add_format({"bg_color": "#F39C12"})
    title_fmt = wb.add_format({
        "bold": True, "font_size": 14, "bottom": 2,
    })
    subtitle_fmt = wb.add_format({
        "bold": True, "font_size": 11, "font_color": "#7F8C8D",
    })
    kpi_label_fmt = wb.add_format({
        "bold": True, "font_size": 11, "border": 1, "bg_color": "#ECF0F1",
    })
    kpi_value_fmt = wb.add_format({
        "font_size": 12, "border": 1, "align": "center",
    })

    # Load data
    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .order_by(WBSNode.sort_order, Activity.early_start)
        .all()
    )

    # Baseline data
    bl_map: Dict[int, BaselineActivity] = {}
    if baseline_id:
        bl_acts = session.query(BaselineActivity).filter(BaselineActivity.baseline_id == baseline_id).all()
        bl_map = {ba.activity_id: ba for ba in bl_acts}

    # ===== Sheet 1: Activity List =====
    ws = wb.add_worksheet("Schedule")
    ws.set_landscape()
    ws.set_paper(1)  # Letter
    ws.freeze_panes(1, 0)

    columns = [
        ("Activity ID", 14), ("Activity Name", 35), ("WBS", 12),
        ("Duration", 10), ("Status", 14), ("% Complete", 10),
        ("Early Start", 12), ("Early Finish", 12),
        ("Late Start", 12), ("Late Finish", 12),
        ("Total Float", 10), ("Free Float", 10),
        ("Critical", 8),
    ]
    if baseline_id:
        columns += [("BL Start", 12), ("BL Finish", 12), ("Start Var", 10), ("Finish Var", 10)]

    for col, (name, width) in enumerate(columns):
        ws.write(0, col, name, header_fmt)
        ws.set_column(col, col, width)

    for row, act in enumerate(activities, start=1):
        is_crit = act.is_critical or False
        fmt = critical_fmt if is_crit else normal_fmt
        dfmt = date_critical_fmt if is_crit else date_fmt

        ws.write(row, 0, act.activity_code, fmt)
        ws.write(row, 1, act.name, fmt)
        ws.write(row, 2, act.wbs_node.code if act.wbs_node else "", fmt)
        ws.write(row, 3, act.duration, fmt)
        ws.write(row, 4, act.status, fmt)
        ws.write(row, 5, act.percent_complete / 100 if act.percent_complete else 0, pct_fmt)
        ws.write(row, 6, act.early_start, dfmt)
        ws.write(row, 7, act.early_finish, dfmt)
        ws.write(row, 8, act.late_start, dfmt)
        ws.write(row, 9, act.late_finish, dfmt)

        # Float with conditional formatting
        tf = act.total_float
        if tf is not None and tf < 0:
            ws.write(row, 10, tf, float_neg_fmt)
        elif tf == 0:
            ws.write(row, 10, tf, float_zero_fmt)
        else:
            ws.write(row, 10, tf if tf is not None else "", fmt)

        ws.write(row, 11, act.free_float if act.free_float is not None else "", fmt)
        ws.write(row, 12, "Yes" if is_crit else "", fmt)

        # Baseline columns
        if baseline_id:
            bl = bl_map.get(act.id)
            col_offset = 13
            if bl:
                ws.write(row, col_offset, bl.planned_start, date_fmt)
                ws.write(row, col_offset + 1, bl.planned_finish, date_fmt)
                # Variances
                if bl.planned_start and act.early_start:
                    sv = (act.early_start - bl.planned_start).days
                    sv_fmt = float_neg_fmt if sv > 0 else fmt
                    ws.write(row, col_offset + 2, sv, sv_fmt)
                if bl.planned_finish and act.early_finish:
                    fv = (act.early_finish - bl.planned_finish).days
                    fv_fmt = float_neg_fmt if fv > 0 else fmt
                    ws.write(row, col_offset + 3, fv, fv_fmt)

    # Auto-filter
    ws.autofilter(0, 0, len(activities), len(columns) - 1)

    # ===== Sheet 2: In-Cell Gantt =====
    if include_gantt and activities:
        ws_gantt = wb.add_worksheet("Gantt Chart")
        ws_gantt.freeze_panes(1, 2)

        # Determine date range
        all_starts = [a.early_start or a.planned_start for a in activities if a.early_start or a.planned_start]
        all_finishes = [a.early_finish or a.planned_finish for a in activities if a.early_finish or a.planned_finish]
        if all_starts and all_finishes:
            gantt_start = min(all_starts) - timedelta(days=7)
            gantt_end = max(all_finishes) + timedelta(days=7)
        else:
            gantt_start = date.today()
            gantt_end = date.today() + timedelta(days=90)

        # Headers: ID, Name, then one column per day (grouped by week)
        ws_gantt.write(0, 0, "ID", header_fmt)
        ws_gantt.set_column(0, 0, 10)
        ws_gantt.write(0, 1, "Activity Name", header_fmt)
        ws_gantt.set_column(1, 1, 30)

        # Date columns
        day_count = (gantt_end - gantt_start).days + 1
        # Limit columns to prevent overly wide sheets
        step = max(1, day_count // 200)  # Aggregate if > 200 columns
        col_dates = []
        current = gantt_start
        col = 2
        while current <= gantt_end:
            col_dates.append((col, current))
            date_header_fmt = wb.add_format({
                "rotation": 90, "font_size": 7, "border": 1,
                "bg_color": "#2C3E50", "font_color": "white",
            })
            ws_gantt.write(0, col, current.strftime("%m/%d"), date_header_fmt)
            ws_gantt.set_column(col, col, 2.5)
            current += timedelta(days=step)
            col += 1

        today = date.today()

        # Activity rows
        for row, act in enumerate(activities, start=1):
            ws_gantt.write(row, 0, act.activity_code, normal_fmt)
            ws_gantt.write(row, 1, act.name, critical_fmt if act.is_critical else normal_fmt)

            act_start = act.early_start or act.planned_start
            act_finish = act.early_finish or act.planned_finish

            # Baseline bar
            bl = bl_map.get(act.id) if baseline_id else None

            for c, d in col_dates:
                d_end = d + timedelta(days=step - 1)

                # Today marker
                if d <= today <= d_end:
                    ws_gantt.write(row, c, "", gantt_today)
                    continue

                # Baseline bar
                if bl and bl.planned_start and bl.planned_finish:
                    if bl.planned_start <= d_end and bl.planned_finish >= d:
                        ws_gantt.write(row, c, "", gantt_baseline)
                        continue

                # Current schedule bar
                if act_start and act_finish:
                    if act_start <= d_end and act_finish >= d:
                        if act.status == "Complete":
                            ws_gantt.write(row, c, "", gantt_complete)
                        elif act.is_critical:
                            ws_gantt.write(row, c, "", gantt_critical)
                        else:
                            ws_gantt.write(row, c, "", gantt_normal)

    # ===== Sheet 3: KPI Summary =====
    ws_kpi = wb.add_worksheet("Summary")

    ws_kpi.write(0, 0, project.name, title_fmt)
    ws_kpi.write(1, 0, f"Generated: {date.today()}", subtitle_fmt)
    ws_kpi.set_column(0, 0, 25)
    ws_kpi.set_column(1, 1, 20)

    total = len(activities)
    critical = sum(1 for a in activities if a.is_critical)
    complete = sum(1 for a in activities if a.status == "Complete")
    in_progress = sum(1 for a in activities if a.status == "In Progress")
    delayed = sum(1 for a in activities if (a.total_float or 0) < 0)
    avg_float = sum(a.total_float or 0 for a in activities) / max(total, 1)

    kpis = [
        ("Total Activities", total),
        ("Critical Activities", critical),
        ("Completed", complete),
        ("In Progress", in_progress),
        ("Not Started", total - complete - in_progress),
        ("Delayed (Neg Float)", delayed),
        ("Project Start", str(project.start_date)),
        ("Project Finish", str(project.finish_date) if project.finish_date else "TBD"),
        ("Avg Total Float", f"{avg_float:.1f} days"),
        ("Overall Progress", f"{sum(a.percent_complete or 0 for a in activities) / max(total, 1):.1f}%"),
    ]

    for i, (label, value) in enumerate(kpis, start=3):
        ws_kpi.write(i, 0, label, kpi_label_fmt)
        ws_kpi.write(i, 1, str(value), kpi_value_fmt)

    # ===== Sheet 4: Resources =====
    if include_resources:
        ws_res = wb.add_worksheet("Resources")
        res_headers = ["Resource", "Type", "Activity", "Units", "Cost"]
        for col, h in enumerate(res_headers):
            ws_res.write(0, col, h, header_fmt)
        ws_res.set_column(0, 0, 20)
        ws_res.set_column(1, 1, 12)
        ws_res.set_column(2, 2, 35)
        ws_res.set_column(3, 3, 10)
        ws_res.set_column(4, 4, 12)

        row = 1
        for act in activities:
            for ra in act.resource_assignments:
                res = ra.resource
                ws_res.write(row, 0, res.name if res else "", normal_fmt)
                ws_res.write(row, 1, res.resource_type if res else "", normal_fmt)
                ws_res.write(row, 2, f"{act.activity_code} - {act.name}", normal_fmt)
                ws_res.write(row, 3, ra.units, normal_fmt)
                ws_res.write(row, 4, ra.cost, normal_fmt)
                row += 1

    wb.close()
    return output.getvalue()
