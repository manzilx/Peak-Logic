"""Resources — Resource management, assignments, and loading."""

import streamlit as st
import pandas as pd
from datetime import date, timedelta

from db.database import get_session, init_db
from db.models import Activity, Project, Resource, ResourceAssignment, WBSNode
from engine.resource_leveling import (
    detect_overallocations, get_resource_loading, run_resource_leveling,
)
from charts.gantt_chart import create_resource_histogram
from config import CUSTOM_CSS, section_header, kpi_card, RESOURCE_TYPES


def _fmt_units(units: float, resource_type: str = "Labor") -> str:
    """Format resource units as crew count + daily hours.

    Primavera convention: 1.0 = 1 person full-time = 8 hrs/day.
    Large values (>2.0) are shown as crew count.
    """
    if units is None or units == 0:
        return "—"
    daily_hrs = units * 8.0
    if units <= 2.0:
        # Small allocation: show as percentage (P6 style)
        return f"{units * 100:.0f}%"
    else:
        # Crew-level: show FTE + daily hours
        return f"{units:.1f} crew · {daily_hrs:.0f} hrs/d"


def _fmt_units_short(units: float) -> str:
    """Short format for compact tables."""
    if units is None or units == 0:
        return "—"
    if units <= 2.0:
        return f"{units * 100:.0f}%"
    return f"{units:.1f} FTE"


def show():
    st.markdown(CUSTOM_CSS, unsafe_allow_html=True)

    init_db()
    session = get_session()

    pid = st.session_state.get("selected_project_id")
    if not pid:
        st.info("Select a project from the sidebar.")
        session.close()
        return

    tab1, tab2, tab3 = st.tabs(["RESOURCE POOL", "ASSIGNMENTS", "LOADING & OVERALLOCATION"])

    with tab1:
        st.markdown(section_header("Resource Pool"), unsafe_allow_html=True)
        resources = session.query(Resource).filter(Resource.project_id == pid).all()

        if resources:
            df = pd.DataFrame([{
                "Name": r.name,
                "Type": r.resource_type,
                "Peak Crew": _fmt_units(r.max_units, r.resource_type),
                "Cost/Hr": f"${r.cost_per_hour:.2f}",
            } for r in resources])
            st.dataframe(df, use_container_width=True, hide_index=True)
        else:
            st.info("No resources defined.")

        st.markdown(section_header("Add Resource"), unsafe_allow_html=True)
        with st.form("add_resource"):
            c1, c2, c3, c4 = st.columns(4)
            name = c1.text_input("Name")
            res_type = c2.selectbox("Type", RESOURCE_TYPES)
            max_units = c3.number_input("Max Units (FTE)", value=1.0, step=1.0,
                                        help="1.0 = 1 person full-time, 10.0 = 10-person crew")
            cost = c4.number_input("Cost/Hour ($)", value=0.0, step=10.0)
            if st.form_submit_button("Add Resource", type="primary"):
                if name:
                    r = Resource(project_id=pid, name=name, resource_type=res_type,
                                 max_units=max_units, cost_per_hour=cost)
                    session.add(r)
                    session.commit()
                    st.success(f"Added: {name}")
                    st.rerun()

    with tab2:
        st.markdown(section_header("Resource Assignments"), unsafe_allow_html=True)

        activities = (session.query(Activity).join(Activity.wbs_node)
                      .filter(WBSNode.project_id == pid)
                      .order_by(Activity.activity_code).all())
        resources = session.query(Resource).filter(Resource.project_id == pid).all()

        if activities and resources:
            with st.form("assign"):
                c1, c2, c3 = st.columns([3, 2, 1])
                act_choice = c1.selectbox(
                    "Activity", activities,
                    format_func=lambda a: f"{a.activity_code} - {a.name[:30]}",
                )
                res_choice = c2.selectbox("Resource", resources,
                                          format_func=lambda r: r.name)
                units = c3.number_input("Units (FTE)", value=1.0, step=0.5, min_value=0.1,
                                        help="1.0 = 1 person, 5.0 = 5-person crew")
                if st.form_submit_button("Assign", type="primary"):
                    ra = ResourceAssignment(activity_id=act_choice.id,
                                            resource_id=res_choice.id, units=units)
                    session.add(ra)
                    session.commit()
                    st.success(f"Assigned {res_choice.name} to {act_choice.activity_code}")
                    st.rerun()

            # Current assignments
            all_ra = (session.query(ResourceAssignment)
                      .join(ResourceAssignment.activity)
                      .join(Activity.wbs_node)
                      .filter(WBSNode.project_id == pid).all())
            if all_ra:
                df = pd.DataFrame([{
                    "Activity": f"{ra.activity.activity_code} - {ra.activity.name[:30]}",
                    "Resource": ra.resource.name if ra.resource else "",
                    "Crew": _fmt_units(ra.units,
                                       ra.resource.resource_type if ra.resource else "Labor"),
                } for ra in all_ra])
                st.dataframe(df, use_container_width=True, hide_index=True)
        else:
            st.info("Add activities and resources first.")

    with tab3:
        st.markdown(section_header("Resource Loading"), unsafe_allow_html=True)

        project = session.get(Project, pid)
        c1, c2 = st.columns(2)
        start = c1.date_input("From", value=project.start_date or date.today())
        end = c2.date_input("To", value=(project.finish_date or date.today() + timedelta(days=90)))

        loading = get_resource_loading(session, pid, start, end)
        if loading:
            fig = create_resource_histogram(loading, title="Daily Resource Loading")
            st.plotly_chart(fig, use_container_width=True)
        else:
            st.info("No resource loading data.")

        st.markdown(section_header("Overallocation Detection"), unsafe_allow_html=True)
        overallocs = detect_overallocations(session, pid)
        if overallocs:
            st.error(f"**{len(overallocs)}** overallocation instances detected")

            # Quick-level button right here
            lv1, lv2 = st.columns([1, 3])
            with lv1:
                if st.button("Auto-Level Resources", type="primary", key="quick_level"):
                    with st.spinner("Leveling resources..."):
                        lvl = run_resource_leveling(session, pid)
                        st.session_state["_quick_level"] = lvl
            with lv2:
                st.caption("Shifts non-critical activities within their float to reduce overallocations.")

            lvl = st.session_state.get("_quick_level")
            if lvl and not lvl.errors and lvl.shifts:
                pct = ((lvl.before_overallocations - lvl.after_overallocations)
                       / max(lvl.before_overallocations, 1) * 100)
                st.info(
                    f"**Leveling preview:** {lvl.activities_shifted} activities can be shifted "
                    f"({lvl.total_shift_days} total days) → reduces overallocations by "
                    f"**{pct:.0f}%** ({lvl.before_overallocations} → {lvl.after_overallocations}). "
                    f"Go to **Delay Analysis → Optimizer** to apply shifts."
                )
            elif lvl and lvl.errors:
                for e in lvl.errors:
                    st.warning(e)

            df = pd.DataFrame([{
                "Resource": oa["resource_name"],
                "Date": str(oa["date"]),
                "Allocated": _fmt_units_short(oa["allocated_units"]),
                "Capacity": _fmt_units_short(oa["max_units"]),
                "Over By": _fmt_units_short(oa["overallocation"]),
            } for oa in overallocs[:50]])
            st.dataframe(df, use_container_width=True, hide_index=True)

            if len(overallocs) > 50:
                st.caption(f"Showing 50 of {len(overallocs)} overallocation instances.")
        else:
            st.success("No overallocations detected.")

    session.close()


show()
