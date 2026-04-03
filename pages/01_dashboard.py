"""Dashboard — Primavera-style project health overview."""

import streamlit as st
import plotly.graph_objects as go
import plotly.express as px

from db.database import get_session, init_db, data_version
from db.models import Activity, Project, WBSNode, Baseline
from engine.cpm import run_cpm, get_bottlenecks
from config import (
    CUSTOM_CSS, COLOR_CRITICAL, COLOR_NON_CRITICAL, COLOR_COMPLETE,
    section_header, kpi_card, status_bar_html,
)


@st.cache_data(ttl=300, show_spinner=False)
def _load_dashboard_data(pid, _ver):
    """Load all activity data for dashboard KPIs (cached)."""
    session = get_session()
    try:
        activities = (
            session.query(Activity)
            .join(Activity.wbs_node)
            .filter(WBSNode.project_id == pid)
            .all()
        )
        return [{
            "id": a.id,
            "is_critical": a.is_critical or False,
            "status": a.status,
            "total_float": a.total_float,
            "percent_complete": a.percent_complete or 0,
            "early_finish": a.early_finish or a.planned_finish,
            "planned_start": a.planned_start,
            "planned_finish": a.planned_finish,
            "early_start": a.early_start,
        } for a in activities]
    finally:
        session.close()


@st.cache_data(ttl=300, show_spinner="Analysing bottlenecks...")
def _cached_bottlenecks(pid, top_n, _ver):
    """Run bottleneck analysis (cached)."""
    session = get_session()
    try:
        return get_bottlenecks(session, pid, top_n=top_n)
    finally:
        session.close()


def show():
    st.markdown(CUSTOM_CSS, unsafe_allow_html=True)

    init_db()
    session = get_session()

    pid = st.session_state.get("selected_project_id")
    if not pid:
        st.info("Select a project from the sidebar to view the dashboard.")
        session.close()
        return

    project = session.get(Project, pid)
    if not project:
        st.error("Project not found.")
        session.close()
        return

    ver = data_version()
    activities = _load_dashboard_data(pid, ver)

    if not activities:
        st.warning("No activities. Import a schedule first.")
        session.close()
        return

    total = len(activities)
    critical = sum(1 for a in activities if a.get("is_critical"))
    complete = sum(1 for a in activities if a.get("status") == "Complete")
    in_prog = sum(1 for a in activities if a.get("status") == "In Progress")
    not_started = total - complete - in_prog
    delayed = sum(1 for a in activities if (a.get("total_float") or 0) < 0)
    avg_pct = sum(a.get("percent_complete", 0) or 0 for a in activities) / max(total, 1)

    finishes = [a["early_finish"] for a in activities if a.get("early_finish")]
    proj_finish = str(max(finishes)) if finishes else "TBD"

    # ── KPI Row ───────────────────────────────────────────────────────────
    st.markdown(section_header(f"Dashboard  —  {project.name}"), unsafe_allow_html=True)

    c1, c2, c3, c4, c5, c6 = st.columns(6)
    c1.markdown(kpi_card(total, "Total Activities"), unsafe_allow_html=True)
    c2.markdown(kpi_card(critical, "Critical Path", "critical"), unsafe_allow_html=True)
    c3.markdown(kpi_card(complete, "Completed", "success"), unsafe_allow_html=True)
    c4.markdown(kpi_card(in_prog, "In Progress"), unsafe_allow_html=True)
    c5.markdown(kpi_card(delayed, "Delayed", "warning" if delayed else "success"), unsafe_allow_html=True)
    c6.markdown(kpi_card(f"{avg_pct:.0f}%", "Progress", "success" if avg_pct >= 50 else ""), unsafe_allow_html=True)

    st.write("")

    # ── Charts Row ────────────────────────────────────────────────────────
    left, right = st.columns(2)

    with left:
        st.markdown(section_header("Status Breakdown"), unsafe_allow_html=True)
        fig = go.Figure(data=[go.Pie(
            labels=["Complete", "In Progress", "Not Started"],
            values=[complete, in_prog, not_started],
            marker_colors=[COLOR_COMPLETE, "#F0AD4E", "#e4e4e7"],
            hole=0.55,
            textinfo="label+value",
            textfont=dict(size=11),
            hovertemplate="%{label}: %{value} (%{percent})<extra></extra>",
        )])
        fig.update_layout(
            height=300,
            margin=dict(t=10, b=10, l=10, r=10),
            plot_bgcolor="#FFFFFF",
            paper_bgcolor="#fafafa",
            showlegend=False,
            annotations=[dict(
                text=f"<b>{avg_pct:.0f}%</b>",
                x=0.5, y=0.5, font_size=22, font_color="#18181b",
                showarrow=False,
            )],
        )
        st.plotly_chart(fig, use_container_width=True)

    with right:
        st.markdown(section_header("Float Distribution"), unsafe_allow_html=True)
        floats = [a["total_float"] for a in activities if a.get("total_float") is not None]
        if floats:
            fig2 = go.Figure(data=[go.Histogram(
                x=floats,
                nbinsx=25,
                marker_color="#6366f1",
                marker_line=dict(width=0.5, color="white"),
            )])
            fig2.add_vline(x=0, line=dict(color=COLOR_CRITICAL, width=2, dash="dash"),
                          annotation_text="Zero Float", annotation_font=dict(size=10, color=COLOR_CRITICAL))
            fig2.update_layout(
                height=300,
                margin=dict(t=10, b=30, l=40, r=10),
                xaxis=dict(title=dict(text="Total Float (days)", font=dict(size=10))),
                yaxis=dict(title=dict(text="Count", font=dict(size=10))),
                plot_bgcolor="#FFFFFF",
                paper_bgcolor="#fafafa",
            )
            st.plotly_chart(fig2, use_container_width=True)
        else:
            st.info("Run F9 to calculate float values.")

    # ── Bottlenecks ───────────────────────────────────────────────────────
    st.markdown(section_header("Bottleneck Analysis"), unsafe_allow_html=True)
    bottlenecks = _cached_bottlenecks(pid, 8, ver)

    if bottlenecks:
        for bn in bottlenecks:
            sc = bn["score"]
            severity = "HIGH" if sc >= 35 else ("MEDIUM" if sc >= 20 else "LOW")
            with st.expander(
                f"**{bn['activity_code']}**  {bn['activity_name']}  —  Score: {bn['score']}  |  {severity}"
            ):
                bc1, bc2, bc3, bc4 = st.columns(4)
                bc1.metric("Risk Score", bn["score"])
                bc2.metric("Successors", bn["fan_out"])
                bc3.metric("Duration", f"{bn.get('duration', '?')}d")
                bc4.metric("Float", f"{bn['total_float']}d" if bn["total_float"] is not None else "N/A")
                st.markdown(bn.get("explanation", ""))
    else:
        st.success("No significant bottlenecks detected.")

    # ── CPM Validation ─────────────────────────────────────────────────────
    # Show validation section if planned dates exist (imported from P6 or demo)
    has_planned = any(a.get("planned_start") and a.get("planned_finish") for a in activities)
    has_computed = any(a.get("early_start") and a.get("early_finish") for a in activities)

    if has_planned and has_computed:
        st.markdown(section_header("CPM Validation — Computed vs Planned/P6 Dates"), unsafe_allow_html=True)

        from engine.demo_project import validate_cpm_results
        import pandas as pd

        report = validate_cpm_results(session, pid)

        # Summary KPIs
        vk1, vk2, vk3, vk4 = st.columns(4)
        vk1.metric("Total Compared", report["total"])
        vk2.metric("Passed", report["passed"])
        vk3.metric("Failed", report["failed"])
        pass_color = "#22c55e" if report["pass_rate"] >= 90 else ("#F0AD4E" if report["pass_rate"] >= 70 else "#ef4444")
        vk4.markdown(
            f'<div style="text-align:center;padding:8px;border:2px solid {pass_color};'
            f'border-radius:8px;background:{pass_color}10">'
            f'<div style="font-size:1.8rem;font-weight:800;color:{pass_color}">{report["pass_rate"]}%</div>'
            f'<div style="font-size:0.75rem;color:#3f3f46">Pass Rate</div></div>',
            unsafe_allow_html=True,
        )

        # Detail table
        valid_rows = [c for c in report["comparisons"] if c["status"] in ("PASS", "FAIL")]
        if valid_rows:
            vdf = pd.DataFrame([{
                "": "✓" if r["status"] == "PASS" else "✗",
                "Code": r["code"],
                "Activity": r["name"][:30],
                "Planned Start": r.get("planned_start", ""),
                "Computed Start": r.get("computed_start", ""),
                "Δ Start": f"{r.get('start_delta', 0):+d}d",
                "Planned Finish": r.get("planned_finish", ""),
                "Computed Finish": r.get("computed_finish", ""),
                "Δ Finish": f"{r.get('finish_delta', 0):+d}d",
                "TF": r.get("total_float", ""),
                "Crit": "Yes" if r.get("is_critical") else "",
            } for r in valid_rows])

            st.dataframe(vdf, use_container_width=True, hide_index=True, height=400)

            if report["failed"] > 0:
                st.warning(
                    f"**{report['failed']} activities** have date variances > 1 day. "
                    f"This can be caused by calendar differences (holidays, work weeks) "
                    f"between the source system and our engine."
                )
            else:
                st.success("All computed dates match planned/P6 dates within ±1 day tolerance.")

    # ── Status Bar ────────────────────────────────────────────────────────
    st.markdown(
        status_bar_html(
            activities=total, critical=critical, complete_pct=avg_pct,
            project_finish=proj_finish,
            data_date=str(project.data_date) if project.data_date else "N/A",
        ),
        unsafe_allow_html=True,
    )

    session.close()


show()
