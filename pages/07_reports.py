"""Reports & Snapshots — Export and baseline management."""

import streamlit as st
import pandas as pd
from datetime import date

from sqlalchemy import func

from db.database import get_session, init_db
from db.models import Activity, Baseline, BaselineActivity, Project, WBSNode
from engine.delay_analysis import create_baseline_snapshot
from engine.narrative import generate_executive_summary, generate_trend_narrative
from exporters.excel_exporter import export_to_excel
from exporters.pdf_exporter import export_to_pdf
from exporters.snapshot_exporter import export_snapshot_to_excel
from config import CUSTOM_CSS, section_header, kpi_card


def show():
    st.markdown(CUSTOM_CSS, unsafe_allow_html=True)

    init_db()
    session = get_session()

    pid = st.session_state.get("selected_project_id")
    if not pid:
        st.info("Select a project from the sidebar.")
        session.close()
        return

    project = session.get(Project, pid)

    tab1, tab2, tab3, tab4 = st.tabs(["EXPORT REPORTS", "BASELINES", "COMPARISON", "AI NARRATIVE"])

    with tab1:
        st.markdown(section_header("Export Schedule Reports"), unsafe_allow_html=True)

        baselines = session.query(Baseline).filter(Baseline.project_id == pid).all()
        bl_options = [("No Baseline", None)] + [(b.name, b.id) for b in baselines]
        bl_choice = st.selectbox("Include Baseline", bl_options, format_func=lambda x: x[0], key="rpt_bl")
        bl_id = bl_choice[1] if bl_choice else None

        c1, c2, c3 = st.columns(3)

        with c1:
            st.markdown("""
            <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:14px;
                        border-top:3px solid #4A6FA5;text-align:center">
                <div style="font-size:1.4rem;margin-bottom:4px">&#128202;</div>
                <strong>Excel Report</strong><br>
                <span style="font-size:0.78rem;color:#71717a">Schedule + In-Cell Gantt + KPIs</span>
            </div>
            """, unsafe_allow_html=True)
            incl_gantt = st.checkbox("Gantt Sheet", value=True)
            incl_res = st.checkbox("Resources Sheet", value=True)
            if st.button("Generate Excel", type="primary", key="gen_xlsx"):
                with st.spinner("Generating..."):
                    xlsx = export_to_excel(session, pid, baseline_id=bl_id, include_gantt=incl_gantt, include_resources=incl_res)
                st.download_button("Download .xlsx", xlsx, f"{project.name}_schedule_{date.today()}.xlsx",
                                  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")

        with c2:
            st.markdown("""
            <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:14px;
                        border-top:3px solid #D9534F;text-align:center">
                <div style="font-size:1.4rem;margin-bottom:4px">&#128196;</div>
                <strong>PDF Report</strong><br>
                <span style="font-size:0.78rem;color:#71717a">Summary + Activity Table</span>
            </div>
            """, unsafe_allow_html=True)
            crit_only = st.checkbox("Critical Only", key="pdf_c")
            if st.button("Generate PDF", type="primary", key="gen_pdf"):
                with st.spinner("Generating..."):
                    pdf_bytes = export_to_pdf(session, pid, baseline_id=bl_id, include_critical_only=crit_only)
                st.download_button("Download .pdf", pdf_bytes, f"{project.name}_report_{date.today()}.pdf", "application/pdf")

        with c3:
            st.markdown("""
            <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:14px;
                        border-top:3px solid #5CB85C;text-align:center">
                <div style="font-size:1.4rem;margin-bottom:4px">&#128203;</div>
                <strong>CSV Export</strong><br>
                <span style="font-size:0.78rem;color:#71717a">Raw data for analysis</span>
            </div>
            """, unsafe_allow_html=True)
            if st.button("Generate CSV", type="primary", key="gen_csv"):
                acts = session.query(Activity).join(Activity.wbs_node).filter(WBSNode.project_id == pid).order_by(Activity.activity_code).all()
                data = [{
                    "ID": a.activity_code, "Name": a.name, "WBS": a.wbs_node.code if a.wbs_node else "",
                    "Duration": a.duration, "Status": a.status, "%Complete": a.percent_complete,
                    "EarlyStart": a.early_start, "EarlyFinish": a.early_finish,
                    "LateStart": a.late_start, "LateFinish": a.late_finish,
                    "TotalFloat": a.total_float, "FreeFloat": a.free_float, "Critical": a.is_critical,
                } for a in acts]
                csv = pd.DataFrame(data).to_csv(index=False)
                st.download_button("Download .csv", csv, f"{project.name}_{date.today()}.csv", "text/csv")

    with tab2:
        st.markdown(section_header("Baseline Snapshots"), unsafe_allow_html=True)

        with st.form("create_bl"):
            c1, c2 = st.columns(2)
            bl_name = c1.text_input("Name", value=f"Baseline {date.today()}")
            bl_desc = c2.text_input("Description")
            if st.form_submit_button("Create Snapshot", type="primary"):
                bl = create_baseline_snapshot(session, pid, bl_name, bl_desc)
                count = session.query(BaselineActivity).filter(BaselineActivity.baseline_id == bl.id).count()
                st.success(f"**{bl_name}** created with {count} activities")
                st.rerun()

        st.write("")
        baselines = session.query(Baseline).filter(Baseline.project_id == pid).order_by(Baseline.created_at.desc()).all()
        _bl_act_counts = dict(
            session.query(BaselineActivity.baseline_id, func.count(BaselineActivity.id))
            .group_by(BaselineActivity.baseline_id)
            .all()
        )
        if baselines:
            for bl in baselines:
                count = _bl_act_counts.get(bl.id, 0)
                created = bl.created_at.strftime("%Y-%m-%d %H:%M") if bl.created_at else ""
                with st.expander(f"**{bl.name}**  —  {created}  ({count} activities)"):
                    st.write(f"Description: {bl.description or 'N/A'}")
                    if st.button("Delete", key=f"del_{bl.id}"):
                        session.delete(bl)
                        session.commit()
                        st.rerun()
        else:
            st.info("No baselines.")

    with tab3:
        st.markdown(section_header("Baseline Comparison Report"), unsafe_allow_html=True)
        baselines = session.query(Baseline).filter(Baseline.project_id == pid).all()
        if baselines:
            bl_sel = st.selectbox("Compare Against", baselines,
                                  format_func=lambda b: f"{b.name} ({b.created_at.strftime('%Y-%m-%d') if b.created_at else ''})")
            if bl_sel and st.button("Generate Comparison Excel", type="primary"):
                with st.spinner("Analyzing..."):
                    xlsx = export_snapshot_to_excel(session, pid, bl_sel.id)
                st.download_button("Download Comparison", xlsx,
                                  f"{project.name}_vs_{bl_sel.name}_{date.today()}.xlsx",
                                  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        else:
            st.info("Create a baseline first.")

    # ── TAB 4: AI NARRATIVE ─────────────────────────────────────────────
    with tab4:
        st.markdown(section_header("AI Schedule Narrative"), unsafe_allow_html=True)

        st.markdown("""
        <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:12px;margin-bottom:16px;
                    border-left:4px solid #8b5cf6;font-size:0.85rem;color:#3f3f46">
            Auto-generated executive-level schedule narratives with health scoring,
            risk identification, and actionable recommendations.
            Reports update in real-time based on the current schedule state.
        </div>
        """, unsafe_allow_html=True)

        if st.button("Generate Narrative Report", type="primary", key="gen_narrative"):
            with st.spinner("Analyzing schedule and generating narrative..."):
                report = generate_executive_summary(session, pid)
                st.session_state["_narrative_report"] = report

                trend = generate_trend_narrative(session, pid)
                st.session_state["_trend_narrative"] = trend

        report = st.session_state.get("_narrative_report")
        trend = st.session_state.get("_trend_narrative")

        if report and "error" not in report:
            # Health Score Banner
            hs = report["health_score"]
            hg = report["health_grade"]
            if hs >= 75:
                score_color = "#22c55e"
            elif hs >= 60:
                score_color = "#F39C12"
            elif hs >= 40:
                score_color = "#E67E22"
            else:
                score_color = "#ef4444"

            st.markdown(
                f'<div style="background:linear-gradient(135deg, {score_color}15, {score_color}05);'
                f'border:2px solid {score_color};border-radius:8px;padding:20px;text-align:center;margin-bottom:20px">'
                f'<div style="font-size:3rem;font-weight:800;color:{score_color}">{hs}</div>'
                f'<div style="font-size:1rem;color:#3f3f46">Schedule Health Score — Grade <strong>{hg}</strong></div>'
                f'</div>',
                unsafe_allow_html=True,
            )

            # KPI Cards Row
            k = report["kpis"]
            kc1, kc2, kc3, kc4, kc5, kc6 = st.columns(6)
            kc1.metric("Activities", k["total_activities"])
            kc2.metric("Critical", k["critical_activities"])
            kc3.metric("Delayed", k["delayed"])
            kc4.metric("Near-Critical", k["near_critical"])
            kc5.metric("Avg Float", f"{k['avg_float']}d")
            kc6.metric("Complete", f"{k['pct_complete']}%")

            st.divider()

            # Main Narrative
            st.markdown(report["narrative"])

            # Trend Analysis
            if trend:
                st.divider()
                st.markdown(trend)

            # Risks
            if report["risks"]:
                st.divider()
                st.markdown("### Identified Risks\n")
                for risk in report["risks"]:
                    sev = risk["severity"]
                    sev_icon = {"HIGH": "🔴", "MEDIUM": "🟡", "LOW": "🔵"}.get(sev, "⚪")
                    with st.expander(f"{sev_icon} **{sev}** — {risk['category']}: {risk['description'][:80]}"):
                        st.markdown(f"**Description:** {risk['description']}")
                        st.markdown(f"**Impact:** {risk['impact']}")

            # Recommendations
            if report["recommendations"]:
                st.divider()
                st.markdown("### Recommendations\n")
                for i, rec in enumerate(report["recommendations"], 1):
                    pri = rec["priority"]
                    pri_colors = {"URGENT": "#ef4444", "HIGH": "#E67E22", "MEDIUM": "#F39C12", "LOW": "#22c55e"}
                    color = pri_colors.get(pri, "#71717a")
                    st.markdown(
                        f'<div style="border-left:4px solid {color};padding:8px 12px;margin-bottom:8px;'
                        f'background:{color}08;border-radius:0 4px 4px 0">'
                        f'<strong style="color:{color}">{pri}</strong> — {rec["action"]}<br>'
                        f'<span style="font-size:0.85rem;color:#3f3f46">{rec["detail"]}</span></div>',
                        unsafe_allow_html=True,
                    )

            # Bottleneck Summary
            if report.get("bottleneck_summary"):
                st.divider()
                st.markdown(f"### Bottleneck Summary\n\n{report['bottleneck_summary']}")

        elif report and "error" in report:
            st.error(report["error"])
        else:
            st.info("Click **Generate Narrative Report** to create an AI-powered schedule analysis.")

    session.close()


show()
