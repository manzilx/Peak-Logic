"""Import — Upload XER, Excel, or PDF schedules (modern card layout)."""

import streamlit as st
from db.database import get_session, init_db, bump_data_version
from db.models import Project, Calendar, WBSNode
from engine.cpm import run_cpm
from engine.delay_analysis import create_baseline_snapshot
from config import CUSTOM_CSS, section_header


def show():
    st.markdown(CUSTOM_CSS, unsafe_allow_html=True)

    init_db()
    session = get_session()

    # ── Existing Projects (always visible at top) ──────────────────────────
    projects = session.query(Project).order_by(Project.name).all()
    if projects:
        import pandas as pd
        from db.models import Activity as Act, Resource, Baseline
        from sqlalchemy import func

        with st.expander("**EXISTING PROJECTS**", expanded=True):
            # Aggregate counts in 4 queries instead of 4*N
            act_counts = dict(session.query(WBSNode.project_id, func.count(Act.id)).join(Act, Act.wbs_id == WBSNode.id).group_by(WBSNode.project_id).all())
            wbs_counts = dict(session.query(WBSNode.project_id, func.count(WBSNode.id)).group_by(WBSNode.project_id).all())
            res_counts = dict(session.query(Resource.project_id, func.count(Resource.id)).group_by(Resource.project_id).all())
            bl_counts = dict(session.query(Baseline.project_id, func.count(Baseline.id)).group_by(Baseline.project_id).all())

            proj_rows = []
            proj_lookup = {}
            for p in projects:
                act_count = act_counts.get(p.id, 0)
                wbs_count = wbs_counts.get(p.id, 0)
                res_count = res_counts.get(p.id, 0)
                bl_count = bl_counts.get(p.id, 0)
                proj_rows.append({
                    "Name": p.name, "Start": str(p.start_date) if p.start_date else "",
                    "Status": p.status or "", "Activities": act_count,
                    "WBS": wbs_count, "Resources": res_count, "Baselines": bl_count,
                })
                proj_lookup[p.id] = p.name

            st.dataframe(pd.DataFrame(proj_rows), use_container_width=True, hide_index=True, height=180)

            # Project actions — use IDs not ORM objects
            proj_ids = [p.id for p in projects]
            current_pid = st.session_state.get("selected_project_id")
            default_idx = proj_ids.index(current_pid) if current_pid in proj_ids else 0

            def _on_project_switch():
                """Sync selectbox value to session state immediately."""
                st.session_state["selected_project_id"] = st.session_state["proj_switch"]

            act_col1, act_col2, act_col3 = st.columns([3, 1, 1])
            with act_col1:
                sel_pid = st.selectbox(
                    "Switch to project", proj_ids,
                    index=default_idx,
                    format_func=lambda pid: proj_lookup.get(pid, str(pid)),
                    label_visibility="collapsed", key="proj_switch",
                    on_change=_on_project_switch,
                )
            with act_col2:
                if st.button("Open Project", type="primary", use_container_width=True, key="btn_open_proj"):
                    st.session_state["selected_project_id"] = sel_pid
                    st.rerun()
            with act_col3:
                if st.button("Delete Project", type="secondary", use_container_width=True, key="btn_del_proj"):
                    st.session_state["_confirm_delete_pid"] = sel_pid
                    st.session_state["_confirm_delete_name"] = proj_lookup.get(sel_pid, "")

            # Delete confirmation
            if st.session_state.get("_confirm_delete_pid"):
                del_name = st.session_state["_confirm_delete_name"]
                del_pid = st.session_state["_confirm_delete_pid"]
                st.warning(
                    f"**Are you sure you want to delete \"{del_name}\"?** "
                    f"This will permanently remove ALL data. **This cannot be undone.**"
                )
                cc1, cc2, cc3 = st.columns([2, 1, 1])
                with cc1:
                    confirm_text = st.text_input("Type the project name to confirm:", key="del_confirm_txt", placeholder=del_name)
                with cc2:
                    if st.button("Confirm Delete", type="primary", use_container_width=True, key="btn_confirm_del"):
                        if confirm_text == del_name:
                            proj_to_del = session.get(Project, del_pid)
                            if proj_to_del:
                                session.delete(proj_to_del)
                                session.commit()
                                if st.session_state.get("selected_project_id") == del_pid:
                                    st.session_state.pop("selected_project_id", None)
                                st.session_state.pop("_confirm_delete_pid", None)
                                st.session_state.pop("_confirm_delete_name", None)
                                st.success(f"Project \"{del_name}\" deleted.")
                                st.rerun()
                        else:
                            st.error("Project name does not match.")
                with cc3:
                    if st.button("Cancel", use_container_width=True, key="btn_cancel_del"):
                        st.session_state.pop("_confirm_delete_pid", None)
                        st.session_state.pop("_confirm_delete_name", None)
                        st.rerun()

    st.markdown(section_header("Import Schedule"), unsafe_allow_html=True)

    tab1, tab2, tab3, tab4, tab5 = st.tabs(["XER (PRIMAVERA)", "EXCEL", "PDF (PRIMAVERA)", "NEW PROJECT", "LOAD RESOURCES (CSV)"])

    with tab1:
        st.markdown("""
        <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:16px;margin-bottom:12px;
                    border-left:4px solid #4A6FA5;">
            <strong>Primavera P6 XER Import</strong><br>
            <span style="font-size:0.82rem;color:#71717a">
                Upload a <code>.xer</code> file exported from Oracle Primavera P6.
                Imports WBS, activities, dependencies, calendars, and resources.
            </span>
        </div>
        """, unsafe_allow_html=True)

        xer_file = st.file_uploader("Choose XER file", type=["xer"], key="xer_upload")

        if xer_file and st.button("Import XER", key="btn_xer", type="primary"):
            with st.spinner("Parsing XER file..."):
                from importers.xer_importer import import_xer
                stats = import_xer(session, xer_file.getvalue(), xer_file.name)

            if stats["errors"]:
                for err in stats["errors"]:
                    st.error(err)
            else:
                parser_note = f" (parser: {stats.get('parser', 'unknown')})"
                ra_count = stats.get('resource_assignments', 0)
                ra_line = f"\n- Resource Assignments: **{ra_count}**" if ra_count else ""
                st.success(
                    f"Imported successfully!{parser_note}\n\n"
                    f"- Activities: **{stats['activities']}**\n"
                    f"- Dependencies: **{stats['dependencies']}**\n"
                    f"- WBS Nodes: **{stats['wbs_nodes']}**\n"
                    f"- Resources: **{stats['resources']}**{ra_line}\n"
                    f"- Calendars: **{stats['calendars']}**"
                )

                if stats.get("warnings"):
                    with st.expander("Import Details"):
                        for w in stats["warnings"]:
                            st.write(f"- {w}")

                project_id = stats["project_id"]
                st.session_state["selected_project_id"] = project_id

                if stats["activities"] > 0:
                    with st.spinner("Calculating critical path..."):
                        result = run_cpm(session, project_id)
                        if result.errors:
                            for err in result.errors:
                                st.warning(f"CPM: {err}")
                        else:
                            st.info(f"Critical path calculated. Project finishes: **{result.project_finish}** | Critical activities: **{len(result.critical_path)}**")

                    with st.spinner("Creating initial baseline..."):
                        bl = create_baseline_snapshot(session, project_id, "Import Baseline", "Auto-created on import")
                        st.info(f"Baseline '{bl.name}' created.")

                    bump_data_version()
                else:
                    st.info("No activities found. WBS imported — add activities via WBS page.")

    with tab2:
        st.markdown("""
        <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:16px;margin-bottom:12px;
                    border-left:4px solid #5CB85C;">
            <strong>Excel Import</strong><br>
            <span style="font-size:0.82rem;color:#71717a">
                Upload <code>.xlsx</code> with columns: ID, Name, Duration, Start, Finish, Predecessors, % Complete.
                Column headers are auto-detected.
            </span>
        </div>
        """, unsafe_allow_html=True)

        excel_file = st.file_uploader("Choose Excel file", type=["xlsx", "xls"], key="excel_upload")

        if excel_file and st.button("Import Excel", key="btn_excel", type="primary"):
            with st.spinner("Parsing Excel..."):
                from importers.excel_importer import import_excel
                stats = import_excel(session, excel_file.getvalue(), excel_file.name)

            if stats["errors"]:
                for err in stats["errors"]:
                    st.error(err)
            else:
                st.success(
                    f"Imported: **{stats['activities']}** activities, "
                    f"**{stats['dependencies']}** dependencies, "
                    f"**{stats['wbs_nodes']}** WBS nodes"
                )
                if stats.get("columns_detected"):
                    st.info(f"Detected: {stats['columns_detected']}")

                project_id = stats["project_id"]
                st.session_state["selected_project_id"] = project_id

                with st.spinner("Calculating..."):
                    result = run_cpm(session, project_id)
                    if not result.errors:
                        st.info(f"Finish: **{result.project_finish}** | Critical: **{len(result.critical_path)}**")
                    create_baseline_snapshot(session, project_id, "Import Baseline")
                    bump_data_version()

    with tab3:
        st.markdown("""
        <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:16px;margin-bottom:12px;
                    border-left:4px solid #F0AD4E;">
            <strong>PDF Import (Primavera Report)</strong><br>
            <span style="font-size:0.82rem;color:#71717a">
                Upload PDF exports from Primavera P6 (Activity List, Schedule Log, etc.).
                Tables are automatically extracted and mapped.
            </span>
        </div>
        """, unsafe_allow_html=True)

        pdf_file = st.file_uploader("Choose PDF file", type=["pdf"], key="pdf_upload")

        if pdf_file and st.button("Import PDF", key="btn_pdf", type="primary"):
            with st.spinner("Extracting tables from PDF..."):
                from importers.pdf_importer import import_pdf
                stats = import_pdf(session, pdf_file.getvalue(), pdf_file.name)

            if stats["errors"]:
                for err in stats["errors"]:
                    st.error(err)
            else:
                st.success(
                    f"Extracted: **{stats['activities']}** activities from "
                    f"**{stats['pages_scanned']}** pages ({stats['tables_found']} tables)"
                )

                project_id = stats["project_id"]
                st.session_state["selected_project_id"] = project_id

                if stats["activities"] > 0:
                    with st.spinner("Calculating..."):
                        result = run_cpm(session, project_id)
                        if not result.errors:
                            st.info(f"Finish: **{result.project_finish}** | Critical: **{len(result.critical_path)}**")
                        create_baseline_snapshot(session, project_id, "Import Baseline")
                        bump_data_version()

    with tab4:
        st.markdown("""
        <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:16px;margin-bottom:12px;
                    border-left:4px solid #18181b;">
            <strong>Create New Project</strong><br>
            <span style="font-size:0.82rem;color:#71717a">
                Start a blank project and add activities manually.
            </span>
        </div>
        """, unsafe_allow_html=True)

        with st.form("new_project"):
            c1, c2 = st.columns(2)
            name = c1.text_input("Project Name")
            start_date = c2.date_input("Start Date")
            description = st.text_area("Description", height=80)

            if st.form_submit_button("Create Project", type="primary"):
                if name:
                    project = Project(name=name, description=description, start_date=start_date, status="Active")
                    session.add(project)
                    session.flush()

                    cal = Calendar(project_id=project.id, name="Standard 5-Day", work_days=31, is_default=True)
                    session.add(cal)
                    root = WBSNode(project_id=project.id, code="ROOT", name=name)
                    session.add(root)
                    session.commit()

                    st.session_state["selected_project_id"] = project.id
                    st.success(f"Project **{name}** created!")
                else:
                    st.warning("Enter a project name.")

        st.divider()

        st.markdown("""
        <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:16px;margin-bottom:12px;
                    border-left:4px solid #8b5cf6;">
            <strong>Demo Project (CPM Verification)</strong><br>
            <span style="font-size:0.82rem;color:#71717a">
                Creates a 12-activity construction schedule with <strong>pre-calculated correct CPM answers</strong>.
                Run F9 and compare computed dates against expected values to verify the engine.
                Includes resources with intentional overallocation for optimizer testing.
            </span>
        </div>
        """, unsafe_allow_html=True)

        if st.button("Create Demo Project", type="primary", key="btn_demo"):
            with st.spinner("Creating demo project..."):
                from engine.demo_project import create_demo_project
                demo = create_demo_project(session)

            st.session_state["selected_project_id"] = demo["project_id"]
            st.success(
                f"Demo project created with **{demo['activity_count']}** activities.\n\n"
                f"- Critical Path: **{demo['critical_path']}**\n"
                f"- Expected Finish: **{demo['expected_finish']}** ({demo['expected_duration']})\n\n"
                f"Go to **Dashboard** and click **Recalculate (F9)**, then check the "
                f"**CPM Validation** section to verify results."
            )

    with tab5:
        st.markdown("""
        <div style="background:#fff;border:1px solid #e4e4e7;border-radius:4px;padding:16px;margin-bottom:12px;
                    border-left:4px solid #E67E22;">
            <strong>Load Resources from CSV</strong><br>
            <span style="font-size:0.82rem;color:#71717a">
                Import resource assignments into an <strong>existing project</strong>.
                The CSV must contain <code>activity_id</code> matching activity codes already in the project.
                Expected columns: activity_id, resource_id, resource_name, resource_type, planned_qty, planned_cost.
            </span>
        </div>
        """, unsafe_allow_html=True)

        # Project selector
        all_projects = session.query(Project).order_by(Project.name).all()
        if not all_projects:
            st.warning("No projects found. Import or create a project first.")
        else:
            sel_pid = st.session_state.get("selected_project_id")
            default_idx = 0
            for i, p in enumerate(all_projects):
                if p.id == sel_pid:
                    default_idx = i
                    break

            target_proj = st.selectbox(
                "Target Project",
                all_projects,
                index=default_idx,
                format_func=lambda p: f"{p.name} (ID: {p.id})",
                key="csv_res_target",
            )

            csv_file = st.file_uploader("Choose CSV file", type=["csv"], key="csv_res_upload")

            col_clear, _ = st.columns([1, 3])
            with col_clear:
                clear_existing = st.checkbox("Replace existing resources", value=True,
                    help="If checked, all existing resources and assignments for this project will be removed before import.")

            if csv_file and st.button("Import Resources", key="btn_csv_res", type="primary"):
                with st.spinner("Importing resources from CSV..."):
                    from importers.csv_resource_importer import import_csv_resources
                    csv_content = csv_file.getvalue().decode("utf-8")
                    stats = import_csv_resources(
                        session, target_proj.id, csv_content,
                        clear_existing=clear_existing,
                    )

                if stats["errors"]:
                    for err in stats["errors"]:
                        st.error(err)
                else:
                    session.commit()
                    bump_data_version()
                    total_cost_str = f"${stats['total_cost']:,.0f}" if stats['total_cost'] else "$0"
                    st.success(
                        f"Resource import complete!\n\n"
                        f"- Resources Created: **{stats['resources_created']}**\n"
                        f"- Assignments Created: **{stats['assignments_created']}**\n"
                        f"- Activities Matched: **{stats['activities_matched']}**\n"
                        f"- Total Cost Loaded: **{total_cost_str}**\n"
                        f"- Rows Processed: **{stats['rows_processed']}**"
                    )

                    if stats["activities_missing"] > 0:
                        st.warning(f"{stats['activities_missing']} activity codes in CSV not found in project.")

                    if stats["warnings"]:
                        with st.expander("Import Details"):
                            for w in stats["warnings"]:
                                st.write(f"- {w}")

                    st.info("Go to **Resources** page to view loaded resources and run **Level Resources** to check for overallocations.")

    session.close()


show()
