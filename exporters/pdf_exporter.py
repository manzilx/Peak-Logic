"""PDF report exporter using fpdf2."""

import io
from datetime import date
from typing import Dict, List, Optional

from sqlalchemy.orm import Session

from db.models import Activity, Baseline, BaselineActivity, Project, WBSNode


def export_to_pdf(
    session: Session,
    project_id: int,
    baseline_id: Optional[int] = None,
    include_critical_only: bool = False,
) -> bytes:
    """Export project schedule to a PDF report.

    Returns bytes of the PDF file.
    """
    from fpdf import FPDF

    project = session.get(Project, project_id)
    if not project:
        return b""

    activities = (
        session.query(Activity)
        .join(Activity.wbs_node)
        .filter(WBSNode.project_id == project_id)
        .order_by(WBSNode.sort_order, Activity.early_start)
        .all()
    )

    if include_critical_only:
        activities = [a for a in activities if a.is_critical]

    # Baseline data
    bl_map: Dict[int, BaselineActivity] = {}
    if baseline_id:
        bl_acts = session.query(BaselineActivity).filter(BaselineActivity.baseline_id == baseline_id).all()
        bl_map = {ba.activity_id: ba for ba in bl_acts}

    pdf = FPDF(orientation="L", unit="mm", format="A4")
    pdf.set_auto_page_break(auto=True, margin=15)

    # Title page
    pdf.add_page()
    pdf.set_font("Helvetica", "B", 20)
    pdf.cell(0, 15, project.name, new_x="LMARGIN", new_y="NEXT", align="C")
    pdf.set_font("Helvetica", "", 12)
    pdf.cell(0, 8, f"Schedule Report - {date.today().strftime('%B %d, %Y')}", new_x="LMARGIN", new_y="NEXT", align="C")
    pdf.ln(10)

    # KPIs
    total = len(activities)
    critical = sum(1 for a in activities if a.is_critical)
    complete = sum(1 for a in activities if a.status == "Complete")
    delayed = sum(1 for a in activities if (a.total_float or 0) < 0)
    avg_pct = sum(a.percent_complete or 0 for a in activities) / max(total, 1)

    pdf.set_font("Helvetica", "B", 14)
    pdf.cell(0, 10, "Project Summary", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", "", 11)

    kpis = [
        ("Total Activities", str(total)),
        ("Critical Activities", str(critical)),
        ("Completed", str(complete)),
        ("Delayed", str(delayed)),
        ("Overall Progress", f"{avg_pct:.1f}%"),
        ("Project Start", str(project.start_date)),
        ("Data Date", str(project.data_date) if project.data_date else "N/A"),
    ]

    for label, value in kpis:
        pdf.set_font("Helvetica", "B", 10)
        pdf.cell(50, 7, label + ":", border=1, fill=True)
        pdf.set_font("Helvetica", "", 10)
        pdf.cell(40, 7, value, border=1, new_x="LMARGIN", new_y="NEXT")

    # Activity table
    pdf.add_page()
    pdf.set_font("Helvetica", "B", 14)
    title = "Critical Path Activities" if include_critical_only else "Schedule Detail"
    pdf.cell(0, 10, title, new_x="LMARGIN", new_y="NEXT")

    # Table headers
    col_widths = [25, 70, 15, 25, 25, 15, 15]
    headers = ["Code", "Name", "Dur", "Start", "Finish", "TF", "% Comp"]
    if baseline_id:
        col_widths += [25, 25, 15]
        headers += ["BL Finish", "Finish Var", "Sev"]

    pdf.set_font("Helvetica", "B", 8)
    pdf.set_fill_color(44, 62, 80)
    pdf.set_text_color(255, 255, 255)
    for i, h in enumerate(headers):
        pdf.cell(col_widths[i], 7, h, border=1, fill=True)
    pdf.ln()

    # Table rows
    pdf.set_text_color(0, 0, 0)
    pdf.set_font("Helvetica", "", 7)

    for act in activities:
        # Highlight critical activities
        if act.is_critical:
            pdf.set_fill_color(250, 219, 216)
            fill = True
        else:
            pdf.set_fill_color(255, 255, 255)
            fill = False

        es = act.early_start or act.planned_start
        ef = act.early_finish or act.planned_finish

        row_data = [
            act.activity_code[:12],
            act.name[:40],
            str(act.duration),
            str(es) if es else "",
            str(ef) if ef else "",
            str(act.total_float) if act.total_float is not None else "",
            f"{act.percent_complete:.0f}" if act.percent_complete else "0",
        ]

        if baseline_id:
            bl = bl_map.get(act.id)
            if bl and bl.planned_finish and ef:
                var = (ef - bl.planned_finish).days
                severity = "OK" if var <= 0 else ("WARN" if var <= 5 else "CRIT")
                row_data += [str(bl.planned_finish), str(var), severity]
            else:
                row_data += ["", "", ""]

        for i, val in enumerate(row_data):
            pdf.cell(col_widths[i], 6, val, border=1, fill=fill)
        pdf.ln()

        # Page break check
        if pdf.get_y() > 180:
            pdf.add_page()
            pdf.set_font("Helvetica", "B", 8)
            pdf.set_fill_color(44, 62, 80)
            pdf.set_text_color(255, 255, 255)
            for i, h in enumerate(headers):
                pdf.cell(col_widths[i], 7, h, border=1, fill=True)
            pdf.ln()
            pdf.set_text_color(0, 0, 0)
            pdf.set_font("Helvetica", "", 7)

    # Footer
    pdf.set_y(-15)
    pdf.set_font("Helvetica", "I", 8)
    pdf.cell(0, 10, f"SchedulePro - Generated {date.today()}", align="C")

    return pdf.output()
