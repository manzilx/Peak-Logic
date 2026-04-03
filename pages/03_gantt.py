"""Gantt Chart — MS Project-style split view with embedded grid.

The activity grid (ID, Name, Start, Finish, Dur, %, TF) is rendered
as Plotly annotations inside the chart's left margin, so table rows
and bars are *always* in perfect vertical alignment regardless of
scroll position, zoom, or window size.
"""

import streamlit as st
from db.database import get_session, init_db, data_version
from db.models import Activity, Baseline, BaselineActivity, Project, WBSNode
from charts.gantt_chart import create_gantt_chart
from config import CUSTOM_CSS


# ── Cached data loaders ──────────────────────────────────────────────────

@st.cache_data(ttl=300, show_spinner=False)
def _load_wbs_tree(pid, _ver):
    """Build WBS filter options with activity counts — single query."""
    from sqlalchemy import func
    session = get_session()
    try:
        # One query for all activity counts per WBS node
        counts = dict(
            session.query(Activity.wbs_id, func.count(Activity.id))
            .filter(Activity.wbs_id.isnot(None))
            .group_by(Activity.wbs_id)
            .all()
        )
        all_wbs = session.query(WBSNode).filter(
            WBSNode.project_id == pid
        ).order_by(WBSNode.sort_order).all()

        children_map = {}
        for n in all_wbs:
            if n.parent_id:
                children_map.setdefault(n.parent_id, []).append(n)
        roots = [n for n in all_wbs if n.parent_id is None]

        options = [("All WBS", None)]
        def _add(node, level=0):
            prefix = "\u2003" * level
            act_count = counts.get(node.id, 0)
            label = f"{prefix}{node.code} - {node.name} ({act_count})"
            options.append((label, node.id))
            for child in children_map.get(node.id, []):
                _add(child, level + 1)
        for r in roots:
            _add(r)
        return options
    finally:
        session.close()


@st.cache_data(ttl=300, show_spinner=False)
def _load_activities(pid, wbs_filter_id, critical_only, _ver):
    """Load activities from DB, return as plain dicts (serializable)."""
    session = get_session()
    try:
        query = (
            session.query(Activity)
            .join(Activity.wbs_node)
            .filter(WBSNode.project_id == pid)
        )
        if wbs_filter_id:
            # Get WBS descendants
            all_nodes = session.query(WBSNode).filter(WBSNode.project_id == pid).all()
            children_map = {}
            for n in all_nodes:
                if n.parent_id:
                    children_map.setdefault(n.parent_id, []).append(n.id)
            desc = {wbs_filter_id}
            stack = [wbs_filter_id]
            while stack:
                nid = stack.pop()
                for cid in children_map.get(nid, []):
                    desc.add(cid)
                    stack.append(cid)
            query = query.filter(Activity.wbs_id.in_(desc))

        if critical_only:
            query = query.filter(Activity.is_critical == True)

        activities = query.order_by(
            WBSNode.sort_order, Activity.early_start, Activity.activity_code
        ).all()

        total = len(activities)

        # Convert to plain dicts (detached from session)
        act_dicts = [{
            "id": a.id,
            "code": a.activity_code,
            "name": a.name,
            "early_start": a.early_start or a.planned_start,
            "early_finish": a.early_finish or a.planned_finish,
            "is_critical": a.is_critical or False,
            "percent_complete": a.percent_complete or 0,
            "status": a.status,
            "total_float": a.total_float,
            "duration": a.duration,
            "wbs_path": a.wbs_node.code if a.wbs_node else "",
        } for a in activities]

        grid_data = [{
            "code": a.activity_code or "",
            "name": a.name or "",
            "start": a.early_start or a.planned_start or "",
            "finish": a.early_finish or a.planned_finish or "",
            "dur": a.duration if a.duration is not None else "",
            "pct": int(a.percent_complete) if a.percent_complete else 0,
            "tf": a.total_float if a.total_float is not None else "",
            "is_critical": a.is_critical or False,
        } for a in activities]

        return act_dicts, grid_data, total
    finally:
        session.close()


@st.cache_data(ttl=300, show_spinner=False)
def _load_baselines(pid, _ver):
    """Load baseline list for project."""
    session = get_session()
    try:
        bls = session.query(Baseline).filter(Baseline.project_id == pid).all()
        return [(b.id, b.name) for b in bls]
    finally:
        session.close()


@st.cache_data(ttl=300, show_spinner=False)
def _load_baseline_activities(baseline_id, act_ids_tuple, _ver):
    """Load baseline activity data as dicts."""
    session = get_session()
    try:
        bl_acts = session.query(BaselineActivity).filter(
            BaselineActivity.baseline_id == baseline_id,
            BaselineActivity.activity_id.in_(act_ids_tuple),
        ).all()
        return [{
            "activity_id": ba.activity_id,
            "planned_start": ba.planned_start,
            "planned_finish": ba.planned_finish,
        } for ba in bl_acts]
    finally:
        session.close()


@st.cache_data(ttl=300, show_spinner="Rendering Gantt chart...")
def _build_gantt_figure(act_dicts, grid_data, baseline_dicts,
                        show_today, h_per_row, chart_height):
    """Build the Plotly Gantt figure (most expensive operation)."""
    return create_gantt_chart(
        activities=act_dicts,
        baselines=baseline_dicts,
        show_today=show_today,
        height_per_row=h_per_row,
        show_labels=False,
        min_height=chart_height,
        grid_data=grid_data,
    )


def show():
    st.markdown(CUSTOM_CSS, unsafe_allow_html=True)
    # Tighter vertical spacing for Gantt — maximize chart area
    st.markdown(
        '<style>'
        '.main .block-container{padding-top:0.3rem !important;padding-bottom:0 !important;}'
        'div[data-testid="stVerticalBlock"] > div{gap:0.15rem !important;}'
        'div[data-testid="stHorizontalBlock"]{gap:0.4rem !important;}'
        '.stSelectbox, .stCheckbox{margin-bottom:0 !important;}'
        '</style>',
        unsafe_allow_html=True,
    )

    init_db()
    session = get_session()

    pid = st.session_state.get("selected_project_id")
    if not pid:
        st.info("Select a project from the sidebar.")
        session.close()
        return

    project = session.get(Project, pid)

    # ── Title ─────────────────────────────────────────────────────────────
    st.markdown(
        '<div style="display:flex;align-items:center;gap:10px;margin:0 0 6px 0;">'
        '<div style="width:4px;height:20px;background:#6366f1;border-radius:2px;"></div>'
        '<span style="font-family:Inter,-apple-system,sans-serif;font-size:0.88rem;font-weight:600;color:#18181b;letter-spacing:-0.2px;">Gantt Chart</span>'
        '</div>',
        unsafe_allow_html=True,
    )

    ver = data_version()

    # ── Toolbar ───────────────────────────────────────────────────────────
    t1, t2, t3, t4, t5, t6 = st.columns([2.5, 2, 1.2, 1.2, 1, 1])

    with t1:
        wbs_options = _load_wbs_tree(pid, ver)
        wbs_filter = st.selectbox("WBS Filter", wbs_options,
                                  format_func=lambda x: x[0],
                                  label_visibility="collapsed")

    with t2:
        bl_list = _load_baselines(pid, ver)
        bl_options = [("No Baseline", None)] + [(name, bid) for bid, name in bl_list]
        bl_choice = st.selectbox("Baseline", bl_options,
                                 format_func=lambda x: x[0],
                                 label_visibility="collapsed")

    with t3:
        critical_only = st.checkbox("Critical Only", value=False)

    with t4:
        show_today = st.checkbox("Today Line", value=False)

    with t5:
        compact = st.checkbox("Compact", value=True)

    with t6:
        max_rows = st.selectbox("Show", [50, 100, 200, 500, "All"],
                                index=1, label_visibility="collapsed")

    # ── Load activities (CACHED) ─────────────────────────────────────────
    wbs_filter_id = wbs_filter[1] if wbs_filter else None
    all_act_dicts, all_grid_data, total_count = _load_activities(
        pid, wbs_filter_id, critical_only, ver,
    )

    if not all_act_dicts:
        st.warning("No activities. Adjust filters or import a schedule.")
        session.close()
        return

    # Apply row limit
    if max_rows != "All":
        display_count = min(int(max_rows), total_count)
    else:
        display_count = total_count
    act_dicts = all_act_dicts[:display_count]
    grid_data = all_grid_data[:display_count]

    # ── Legend bar ────────────────────────────────────────────────────────
    legend_items = [
        ("#EF4444", "Critical"), ("#3B82F6", "Non-Critical"),
        ("#10B981", "Complete"), ("#6366F1", "Milestone"),
        ("rgba(148,163,184,0.4)", "Baseline"),
    ]
    legend_html = ''.join(
        f'<span style="display:inline-flex;align-items:center;gap:5px;margin-right:14px;">'
        f'<span style="width:12px;height:{"3px" if "rgba" in c else "8px"};'
        f'background:{c};border-radius:2px;display:inline-block;"></span>'
        f'<span style="font-size:0.74rem;color:#71717a;font-weight:500;font-family:Inter,-apple-system,sans-serif;">{n}</span></span>'
        for c, n in legend_items
    )
    st.markdown(
        f'<div style="display:flex;align-items:center;justify-content:space-between;'
        f'padding:6px 14px;background:rgba(250,250,250,0.9);border:1px solid #e4e4e7;'
        f'border-radius:8px;margin-bottom:4px;backdrop-filter:blur(8px);">'
        f'<div>{legend_html}</div>'
        f'<div style="font-size:0.74rem;color:#a1a1aa;font-weight:500;font-family:Inter,-apple-system,sans-serif;">'
        f'<span style="color:#6366f1;font-weight:600;">{len(act_dicts)}</span>'
        f' / {total_count} activities</div></div>',
        unsafe_allow_html=True,
    )

    # ── Baseline data (CACHED) ───────────────────────────────────────────
    baseline_dicts = None
    if bl_choice and bl_choice[1]:
        act_ids = tuple(d["id"] for d in act_dicts)
        baseline_dicts = _load_baseline_activities(bl_choice[1], act_ids, ver)

    # ── Build chart (CACHED — most expensive operation) ──────────────────
    h_per_row = 26 if compact else 34
    chart_height = len(act_dicts) * h_per_row + 40

    fig = _build_gantt_figure(
        act_dicts, grid_data, baseline_dicts,
        show_today, h_per_row, chart_height,
    )

    # ── Render ────────────────────────────────────────────────────────────
    scroll_height = 900
    with st.container(height=scroll_height):
        st.plotly_chart(fig, use_container_width=True, config={
            "scrollZoom": True,
            "displayModeBar": True,
            "modeBarButtonsToAdd": ["pan2d", "zoomIn2d", "zoomOut2d",
                                    "resetScale2d"],
        })

    # ── Footer (computed from cached dicts — no DB roundtrip) ──────────────
    crit = sum(1 for a in all_act_dicts if a.get("is_critical"))
    avg_pct = sum(a.get("percent_complete", 0) or 0 for a in all_act_dicts) / max(total_count, 1)
    finishes = [a["early_finish"] for a in all_act_dicts if a.get("early_finish")]
    pf = str(max(finishes))[:10] if finishes else "—"

    def _badge(label, value, color="#3B82F6"):
        return (
            f'<span style="display:inline-flex;align-items:center;gap:6px;padding:5px 14px;'
            f'background:rgba(250,250,250,0.9);border:1px solid #e4e4e7;border-radius:8px;margin-right:8px;">'
            f'<span style="font-size:0.72rem;color:#a1a1aa;font-weight:500;text-transform:uppercase;'
            f'letter-spacing:0.4px;font-family:Inter,-apple-system,sans-serif;">{label}</span>'
            f'<span style="font-size:0.88rem;color:{color};font-weight:700;font-family:Inter,-apple-system,sans-serif;">{value}</span></span>'
        )

    st.markdown(
        f'<div style="display:flex;align-items:center;justify-content:space-between;'
        f'padding:10px 16px;margin-top:8px;background:#18181b;'
        f'border-radius:10px;box-shadow:0 1px 3px rgba(0,0,0,0.12);">'
        f'<div>'
        f'{_badge("Activities", total_count)}'
        f'{_badge("Critical", crit, "#EF4444")}'
        f'{_badge("Complete", f"{avg_pct:.1f}%", "#10B981")}'
        f'</div>'
        f'<div style="display:flex;align-items:center;gap:12px;">'
        f'<span style="font-size:0.76rem;color:#a1a1aa;font-family:Inter,-apple-system,sans-serif;">Finish: <strong style="color:#e4e4e7;">{pf}</strong></span>'
        f'<span style="font-size:0.72rem;color:#71717a;font-family:Inter,-apple-system,sans-serif;">SchedulePro</span>'
        f'</div></div>',
        unsafe_allow_html=True,
    )

    session.close()


show()
