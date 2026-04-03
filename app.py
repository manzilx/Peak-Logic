"""SchedulePro - Project Scheduling Application

Main entry point with Primavera/MS Project-style layout.
Run with: streamlit run app.py
"""

import streamlit as st
from db.database import init_db, get_session
from db.models import Activity, Project, WBSNode
from config import APP_NAME, CUSTOM_CSS, ribbon_html, status_bar_html

# ── Page config ───────────────────────────────────────────────────────────
st.set_page_config(
    page_title=APP_NAME,
    page_icon="",
    layout="wide",
    initial_sidebar_state="expanded",
)


# ── Page functions ────────────────────────────────────────────────────────

def home_page():
    """Landing / overview page."""
    st.markdown(CUSTOM_CSS, unsafe_allow_html=True)
    init_db()

    # Ribbon
    project_name = ""
    pid = st.session_state.get("selected_project_id")
    if pid:
        session = get_session()
        proj = session.get(Project, pid)
        if proj:
            project_name = proj.name
        session.close()

    st.markdown(ribbon_html(project_name=project_name), unsafe_allow_html=True)

    # ── Functional Ribbon Buttons ──────────────────────────────────────
    rb1, rb2, rb3, rb4, rb5, rb6, rb7 = st.columns(7)
    with rb1:
        if st.button("Schedule", key="rb_sched", use_container_width=True):
            st.switch_page("pages/03_gantt.py")
    with rb2:
        if st.button("Resources", key="rb_res", use_container_width=True):
            st.switch_page("pages/04_resources.py")
    with rb3:
        if st.button("Reports", key="rb_rep", use_container_width=True):
            st.switch_page("pages/07_reports.py")
    with rb4:
        if st.button("Calculate (F9)", key="rb_f9", type="primary", use_container_width=True):
            if st.session_state.get("selected_project_id"):
                from engine.cpm import run_cpm
                from db.database import bump_data_version
                sess = get_session()
                result = run_cpm(sess, st.session_state["selected_project_id"])
                sess.close()
                if result.errors:
                    st.toast(f"CPM Error: {result.errors[0]}")
                else:
                    bump_data_version()
                    st.toast(f"Calculated! Finish: {result.project_finish}")
                    st.rerun()
    with rb5:
        if st.button("Level Resources", key="rb_level", use_container_width=True):
            st.switch_page("pages/08_delay_analysis.py")
    with rb6:
        if st.button("Baseline", key="rb_bl", use_container_width=True):
            if st.session_state.get("selected_project_id"):
                from engine.delay_analysis import create_baseline_snapshot
                from datetime import date
                sess = get_session()
                bl = create_baseline_snapshot(
                    sess, st.session_state["selected_project_id"],
                    f"Baseline {date.today()}"
                )
                sess.close()
                st.toast(f"Created: {bl.name}")
    with rb7:
        if st.button("Compare", key="rb_cmp", use_container_width=True):
            st.switch_page("pages/08_delay_analysis.py")

    if not st.session_state.get("selected_project_id"):
        st.markdown("""
        <div style="text-align:center; padding:80px 20px;">
            <div style="font-size:2.5rem; margin-bottom:12px; opacity:0.6;">&#9878;</div>
            <h2 style="color:#18181b; margin-bottom:6px; font-weight:800; letter-spacing:-0.5px; font-size:1.8rem;">
                SchedulePro</h2>
            <p style="color:#a1a1aa; font-size:0.95rem; max-width:460px; margin:0 auto 36px auto; line-height:1.6;">
                AI-Powered Critical Path Scheduling.<br>
                Import a Primavera XER, Excel, or PDF to get started.
            </p>
            <div style="display:flex; justify-content:center; gap:16px; flex-wrap:wrap;">
                <div style="background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:24px 32px;
                            min-width:170px;box-shadow:0 1px 3px rgba(0,0,0,0.04);transition:all 0.2s;">
                    <div style="font-size:1.3rem;margin-bottom:8px;opacity:0.7;">&#128196;</div>
                    <strong style="color:#18181b;font-size:0.9rem;">Import</strong><br>
                    <span style="font-size:0.76rem;color:#a1a1aa">XER / Excel / PDF</span>
                </div>
                <div style="background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:24px 32px;
                            min-width:170px;box-shadow:0 1px 3px rgba(0,0,0,0.04);transition:all 0.2s;">
                    <div style="font-size:1.3rem;margin-bottom:8px;opacity:0.7;">&#128200;</div>
                    <strong style="color:#18181b;font-size:0.9rem;">Analyze</strong><br>
                    <span style="font-size:0.76rem;color:#a1a1aa">CPM / TIA / Optioneering</span>
                </div>
                <div style="background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:24px 32px;
                            min-width:170px;box-shadow:0 1px 3px rgba(0,0,0,0.04);transition:all 0.2s;">
                    <div style="font-size:1.3rem;margin-bottom:8px;opacity:0.7;">&#128202;</div>
                    <strong style="color:#18181b;font-size:0.9rem;">Export</strong><br>
                    <span style="font-size:0.76rem;color:#a1a1aa">Excel / PDF Reports</span>
                </div>
            </div>
        </div>
        """, unsafe_allow_html=True)
    else:
        session = get_session()
        pid = st.session_state["selected_project_id"]
        proj = session.get(Project, pid)

        activities = (
            session.query(Activity)
            .join(Activity.wbs_node)
            .filter(WBSNode.project_id == pid)
            .all()
        )

        total = len(activities)
        critical = sum(1 for a in activities if a.is_critical)
        complete = sum(1 for a in activities if a.status == "Complete")
        in_prog = sum(1 for a in activities if a.status == "In Progress")
        delayed = sum(1 for a in activities if (a.total_float or 0) < 0)
        avg_pct = sum(a.percent_complete or 0 for a in activities) / max(total, 1)
        proj_finish = ""
        if activities:
            finishes = [a.early_finish or a.planned_finish for a in activities if a.early_finish or a.planned_finish]
            if finishes:
                proj_finish = str(max(finishes))

        from config import kpi_card, section_header
        st.markdown(section_header("Project Overview"), unsafe_allow_html=True)

        c1, c2, c3, c4, c5, c6 = st.columns(6)
        c1.markdown(kpi_card(total, "Activities"), unsafe_allow_html=True)
        c2.markdown(kpi_card(critical, "Critical Path", "critical"), unsafe_allow_html=True)
        c3.markdown(kpi_card(complete, "Complete", "success"), unsafe_allow_html=True)
        c4.markdown(kpi_card(in_prog, "In Progress"), unsafe_allow_html=True)
        c5.markdown(kpi_card(delayed, "Delayed", "warning" if delayed > 0 else ""), unsafe_allow_html=True)
        c6.markdown(kpi_card(f"{avg_pct:.0f}%", "Overall Progress", "success" if avg_pct >= 50 else ""), unsafe_allow_html=True)

        st.write("")

        if activities:
            st.markdown(section_header("Activity Summary"), unsafe_allow_html=True)
            import pandas as pd
            df = pd.DataFrame([{
                "ID": a.activity_code,
                "Activity Name": a.name,
                "Dur": a.duration,
                "Status": a.status,
                "%": f"{a.percent_complete:.0f}" if a.percent_complete else "0",
                "Start": str(a.early_start or a.planned_start or ""),
                "Finish": str(a.early_finish or a.planned_finish or ""),
                "TF": a.total_float if a.total_float is not None else "",
                "Crit": "Yes" if a.is_critical else "",
            } for a in activities[:50]])

            st.dataframe(df, use_container_width=True, height=min(400, 35 * len(df) + 38), hide_index=True)

            if total > 50:
                st.caption(f"Showing 50 of {total} activities. Open Gantt view for full schedule.")

        st.markdown(
            status_bar_html(
                activities=total, critical=critical, complete_pct=avg_pct,
                project_finish=proj_finish,
                data_date=str(proj.data_date) if proj and proj.data_date else "N/A",
            ),
            unsafe_allow_html=True,
        )
        session.close()


def run_page(module_path: str):
    """Import and run a page module."""
    import importlib
    mod = importlib.import_module(module_path)
    # Pages define show() which is called at module load; but with import_module
    # the module-level show() call already executed. We don't need to call again.


# ── Navigation ────────────────────────────────────────────────────────────

pages = {
    "Schedule": [
        st.Page(home_page, title="Home", icon=":material/home:", default=True),
        st.Page("pages/01_dashboard.py", title="Dashboard", icon=":material/dashboard:"),
        st.Page("pages/02_wbs.py", title="WBS", icon=":material/account_tree:"),
        st.Page("pages/03_gantt.py", title="Gantt Chart", icon=":material/bar_chart:"),
    ],
    "Manage": [
        st.Page("pages/04_resources.py", title="Resources", icon=":material/group:"),
        st.Page("pages/05_calendars.py", title="Calendars", icon=":material/calendar_month:"),
    ],
    "Data": [
        st.Page("pages/06_import.py", title="Import", icon=":material/upload:"),
        st.Page("pages/07_reports.py", title="Reports", icon=":material/description:"),
    ],
    "Analysis": [
        st.Page("pages/08_delay_analysis.py", title="Delay Analysis", icon=":material/warning:"),
        st.Page("pages/09_schedule_ai.py", title="Schedule AI", icon=":material/smart_toy:"),
    ],
}

nav = st.navigation(pages)


# ── Sidebar: Project Navigator ────────────────────────────────────────────
with st.sidebar:
    st.markdown("---")
    st.markdown(
        '<div style="padding:4px 0;font-size:0.68rem;text-transform:uppercase;'
        'letter-spacing:0.8px;color:#a1a1aa;font-weight:600">Project Navigator</div>',
        unsafe_allow_html=True,
    )

    session = get_session()
    projects = session.query(Project).order_by(Project.name).all()

    if projects:
        current_id = st.session_state.get("selected_project_id")
        project_names = [p.name for p in projects]
        project_map = {p.name: p.id for p in projects}

        current_idx = 0
        if current_id:
            for i, p in enumerate(projects):
                if p.id == current_id:
                    current_idx = i
                    break

        selected_name = st.selectbox(
            "PROJECT",
            project_names,
            index=current_idx,
            label_visibility="collapsed",
        )
        if selected_name:
            st.session_state["selected_project_id"] = project_map[selected_name]

        pid = st.session_state.get("selected_project_id")
        if pid:
            proj = session.get(Project, pid)
            if proj:
                st.markdown(
                    f'<div style="font-size:0.72rem;color:#a1a1aa;padding:4px 0">'
                    f'Start: {proj.start_date}<br>'
                    f'Data Date: {proj.data_date or "N/A"}<br>'
                    f'Status: {proj.status}'
                    f'</div>',
                    unsafe_allow_html=True,
                )
    else:
        st.info("No projects. Use Import page.")

    st.markdown("---")

    st.markdown(
        '<div style="font-size:0.68rem;text-transform:uppercase;letter-spacing:0.8px;'
        'color:#a1a1aa;font-weight:600;margin-bottom:6px">Quick Actions</div>',
        unsafe_allow_html=True,
    )

    if st.button("Recalculate (F9)", use_container_width=True, type="primary"):
        if st.session_state.get("selected_project_id"):
            from engine.cpm import run_cpm
            from db.database import bump_data_version
            result = run_cpm(session, st.session_state["selected_project_id"])
            if result.errors:
                st.error(result.errors[0])
            else:
                bump_data_version()
                st.success(f"Finish: {result.project_finish}")

    if st.button("Create Baseline", use_container_width=True):
        if st.session_state.get("selected_project_id"):
            from engine.delay_analysis import create_baseline_snapshot
            from datetime import date
            bl = create_baseline_snapshot(
                session, st.session_state["selected_project_id"],
                f"Baseline {date.today()}"
            )
            st.success(f"Created: {bl.name}")

    st.markdown("---")
    st.markdown(
        '<div style="font-size:0.65rem;color:#a1a1aa;text-align:center;padding:8px 0">'
        'SchedulePro v2.0</div>',
        unsafe_allow_html=True,
    )
    session.close()


# ── Run the selected page ────────────────────────────────────────────────
nav.run()
