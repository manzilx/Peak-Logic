"""Baseline comparison and snapshot report exporter."""

import io
from datetime import date
from typing import Dict, List, Optional

from sqlalchemy.orm import Session

from db.models import Activity, Baseline, BaselineActivity, Project, WBSNode
from engine.delay_analysis import DelayInfo, analyze_delays, get_delay_summary


def export_snapshot_to_excel(
    session: Session,
    project_id: int,
    baseline_id: int,
) -> bytes:
    """Export a baseline vs current comparison report to Excel.

    Returns bytes of the .xlsx file.
    """
    import xlsxwriter

    output = io.BytesIO()
    wb = xlsxwriter.Workbook(output, {"in_memory": True})

    project = session.get(Project, project_id)
    baseline = session.get(Baseline, baseline_id)
    if not project or not baseline:
        wb.close()
        return output.getvalue()

    # Analyze delays
    delays = analyze_delays(session, project_id, baseline_id)
    summary = get_delay_summary(delays)

    # Styles
    header_fmt = wb.add_format({
        "bold": True, "bg_color": "#2C3E50", "font_color": "white",
        "border": 1, "text_wrap": True,
    })
    normal_fmt = wb.add_format({"border": 1})
    date_fmt = wb.add_format({"num_format": "yyyy-mm-dd", "border": 1})
    on_track_fmt = wb.add_format({"bg_color": "#D5F5E3", "border": 1})
    warning_fmt = wb.add_format({"bg_color": "#FEF9E7", "border": 1, "font_color": "#B7950B"})
    delayed_fmt = wb.add_format({"bg_color": "#FADBD8", "border": 1, "font_color": "#C0392B"})
    critical_fmt = wb.add_format({"bg_color": "#F1948A", "border": 1, "font_color": "#922B21", "bold": True})
    title_fmt = wb.add_format({"bold": True, "font_size": 14})
    kpi_label = wb.add_format({"bold": True, "border": 1, "bg_color": "#ECF0F1"})
    kpi_value = wb.add_format({"border": 1, "align": "center", "font_size": 12})
    kpi_bad = wb.add_format({"border": 1, "align": "center", "font_size": 12, "font_color": "#C0392B", "bold": True})

    severity_fmts = {
        "on_track": on_track_fmt,
        "warning": warning_fmt,
        "delayed": delayed_fmt,
        "critical": critical_fmt,
    }

    # ===== Sheet 1: Summary =====
    ws = wb.add_worksheet("Comparison Summary")
    ws.set_column(0, 0, 25)
    ws.set_column(1, 1, 20)

    ws.write(0, 0, f"{project.name} - Baseline Comparison", title_fmt)
    ws.write(1, 0, f"Baseline: {baseline.name} ({baseline.created_at.strftime('%Y-%m-%d') if baseline.created_at else 'N/A'})")
    ws.write(2, 0, f"Report Date: {date.today()}")

    row = 4
    kpis = [
        ("Total Activities", summary["total_activities"], False),
        ("Delayed Activities", summary["delayed_count"], summary["delayed_count"] > 0),
        ("On Track", summary["on_track_count"], False),
        ("Critical Path Delayed", summary["critical_delayed"], summary["critical_delayed"] > 0),
        ("Max Delay (days)", summary["max_delay"], summary["max_delay"] > 5),
        ("Avg Delay (days)", f"{summary['avg_delay']:.1f}", summary["avg_delay"] > 3),
        ("Total Duration Growth", f"{summary['total_duration_growth']}d", summary["total_duration_growth"] > 0),
    ]

    for label, value, is_bad in kpis:
        ws.write(row, 0, label, kpi_label)
        ws.write(row, 1, str(value), kpi_bad if is_bad else kpi_value)
        row += 1

    # ===== Sheet 2: Detailed Comparison =====
    ws2 = wb.add_worksheet("Detail")
    ws2.freeze_panes(1, 0)

    cols = [
        ("Code", 14), ("Name", 35), ("Severity", 10),
        ("BL Start", 12), ("Curr Start", 12), ("Start Var", 10),
        ("BL Finish", 12), ("Curr Finish", 12), ("Finish Var", 10),
        ("BL Dur", 8), ("Curr Dur", 8), ("Dur Var", 8),
        ("Critical", 8), ("Delay Causes", 40),
    ]

    for col, (name, width) in enumerate(cols):
        ws2.write(0, col, name, header_fmt)
        ws2.set_column(col, col, width)

    for row, d in enumerate(delays, start=1):
        fmt = severity_fmts.get(d.severity, normal_fmt)

        ws2.write(row, 0, d.activity_code, fmt)
        ws2.write(row, 1, d.activity_name, fmt)
        ws2.write(row, 2, d.severity.upper(), fmt)
        ws2.write(row, 3, d.baseline_start, date_fmt)
        ws2.write(row, 4, d.current_start, date_fmt)
        ws2.write(row, 5, d.start_variance, delayed_fmt if d.start_variance > 0 else fmt)
        ws2.write(row, 6, d.baseline_finish, date_fmt)
        ws2.write(row, 7, d.current_finish, date_fmt)
        ws2.write(row, 8, d.finish_variance, delayed_fmt if d.finish_variance > 0 else fmt)
        ws2.write(row, 9, d.baseline_duration, fmt)
        ws2.write(row, 10, d.current_duration, fmt)
        ws2.write(row, 11, d.duration_variance, delayed_fmt if d.duration_variance > 0 else fmt)
        ws2.write(row, 12, "Yes" if d.is_critical else "", fmt)
        ws2.write(row, 13, "; ".join(d.delay_causes), fmt)

    ws2.autofilter(0, 0, len(delays), len(cols) - 1)

    # ===== Sheet 3: Top Delays =====
    ws3 = wb.add_worksheet("Top Delays")
    top_delays = [d for d in delays if d.finish_variance > 0][:20]

    ws3.write(0, 0, "Top 20 Delayed Activities", title_fmt)

    top_cols = [("Code", 14), ("Name", 35), ("Finish Delay (days)", 15), ("Causes", 50)]
    for col, (name, width) in enumerate(top_cols):
        ws3.write(2, col, name, header_fmt)
        ws3.set_column(col, col, width)

    for row, d in enumerate(top_delays, start=3):
        fmt = critical_fmt if d.is_critical else delayed_fmt
        ws3.write(row, 0, d.activity_code, fmt)
        ws3.write(row, 1, d.activity_name, fmt)
        ws3.write(row, 2, d.finish_variance, fmt)
        ws3.write(row, 3, "; ".join(d.delay_causes), fmt)

    wb.close()
    return output.getvalue()
