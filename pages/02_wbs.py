"""WBS — Work Breakdown Structure tree editor (Primavera-style)."""

import streamlit as st
import pandas as pd
from sqlalchemy import func
from db.database import get_session, init_db
from db.models import Activity, Project, WBSNode
from config import CUSTOM_CSS, section_header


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
    if not project:
        st.error("Project not found.")
        session.close()
        return

    st.markdown(section_header(f"WBS  —  {project.name}"), unsafe_allow_html=True)

    wbs_nodes = (
        session.query(WBSNode)
        .filter(WBSNode.project_id == pid)
        .order_by(WBSNode.sort_order)
        .all()
    )

    # Build tree
    root_nodes = [n for n in wbs_nodes if n.parent_id is None]
    child_map = {}
    for n in wbs_nodes:
        if n.parent_id:
            child_map.setdefault(n.parent_id, []).append(n)

    # WBS tree + activity grid
    tree_col, detail_col = st.columns([1, 2])

    with tree_col:
        st.markdown(
            '<div style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.5px;'
            'color:#71717a;font-weight:600;margin-bottom:6px">WBS Tree</div>',
            unsafe_allow_html=True,
        )

        selected_wbs_id = st.session_state.get("wbs_selected")

        # Pre-compute activity counts per WBS node — single query instead of N+1
        _act_counts = dict(
            session.query(Activity.wbs_id, func.count(Activity.id))
            .filter(Activity.wbs_id.isnot(None))
            .group_by(Activity.wbs_id)
            .all()
        )

        def render_node(node, level=0):
            act_count = _act_counts.get(node.id, 0)
            indent = "&nbsp;&nbsp;&nbsp;&nbsp;" * level
            icon = "&#128194;" if child_map.get(node.id) else "&#128196;"
            label = f"{indent}{icon} **{node.code}** {node.name} ({act_count})"

            if st.button(label, key=f"wbs_{node.id}", use_container_width=True):
                st.session_state["wbs_selected"] = node.id
                st.rerun()

            for child in child_map.get(node.id, []):
                render_node(child, level + 1)

        for root in root_nodes:
            render_node(root)

        if not root_nodes:
            st.info("No WBS nodes.")

    with detail_col:
        sel_id = st.session_state.get("wbs_selected")
        if sel_id:
            sel_node = session.get(WBSNode, sel_id)
            if sel_node:
                st.markdown(section_header(f"{sel_node.code}  —  {sel_node.name}"), unsafe_allow_html=True)

                activities = session.query(Activity).filter(Activity.wbs_id == sel_id).order_by(Activity.activity_code).all()
                if activities:
                    df = pd.DataFrame([{
                        "ID": a.activity_code,
                        "Name": a.name,
                        "Dur": a.duration,
                        "Status": a.status,
                        "%": int(a.percent_complete) if a.percent_complete else 0,
                        "Start": str(a.early_start or a.planned_start or "")[:10],
                        "Finish": str(a.early_finish or a.planned_finish or "")[:10],
                        "TF": a.total_float if a.total_float is not None else "",
                        "Crit": "*" if a.is_critical else "",
                    } for a in activities])
                    st.dataframe(df, use_container_width=True, height=400, hide_index=True)
                else:
                    st.info("No activities in this WBS node.")
        else:
            st.markdown(
                '<div style="text-align:center;color:#9CA3AF;padding:60px 20px;font-size:0.9rem">'
                'Select a WBS node to view activities</div>',
                unsafe_allow_html=True,
            )

    # Add WBS node
    st.markdown(section_header("Add WBS Node"), unsafe_allow_html=True)
    with st.form("add_wbs"):
        c1, c2, c3, c4 = st.columns([2, 3, 2, 1])
        new_code = c1.text_input("Code")
        new_name = c2.text_input("Name")
        parent_options = [("Root (No Parent)", None)] + [(f"{n.code} - {n.name}", n.id) for n in wbs_nodes]
        parent_choice = c3.selectbox("Parent", parent_options, format_func=lambda x: x[0])
        sort_order = c4.number_input("Sort", value=0, step=1)

        if st.form_submit_button("Add", type="primary"):
            if new_code and new_name:
                node = WBSNode(
                    project_id=pid,
                    parent_id=parent_choice[1] if parent_choice else None,
                    code=new_code, name=new_name, sort_order=sort_order,
                )
                session.add(node)
                session.commit()
                st.success(f"Added: {new_code} - {new_name}")
                st.rerun()
            else:
                st.warning("Fill in Code and Name.")

    session.close()


show()
