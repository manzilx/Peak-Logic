"""Delay Analysis & Optimization — Consolidated AI-powered schedule analysis.

Two high-impact tabs:
  1. TIME IMPACT (EOT) — SCL Protocol TIA + baseline variance comparison
  2. OPTIMIZER — Resource leveling, what-if, crash, AI optioneering, bottleneck detection
"""

import streamlit as st
import plotly.express as px
import plotly.graph_objects as go
import numpy as np
import pandas as pd

from db.database import get_session, init_db
from db.models import (
    Activity, Baseline, Project, Resource, WBSNode,
    DelayEvent, DelayEventActivity,
    DELAY_TYPES, RESPONSIBILITY_TYPES, DELAY_CATEGORIES,
)
from engine.delay_analysis import analyze_delays, get_delay_summary  # kept for potential future use
from engine.cpm import get_bottlenecks, find_critical_paths
from engine.optimizer import run_what_if, get_crash_options
from engine.tia import run_tia, TIAOutput
from engine.delay_matcher import suggest_affected_activities
from charts.gantt_chart import create_gantt_chart
from config import (
    CUSTOM_CSS, COLOR_CRITICAL, COLOR_NON_CRITICAL, COLOR_DELAY,
    section_header, kpi_card, status_bar_html,
)


def show():
    st.markdown(CUSTOM_CSS, unsafe_allow_html=True)

    init_db()
    session = get_session()

    pid = st.session_state.get("selected_project_id")
    if not pid:
        st.info("Select a project from the sidebar.")
        session.close()
        return

    tab1, tab2 = st.tabs([
        "TIME IMPACT (EOT)",
        "OPTIMIZER",
    ])

    # ══════════════════════════════════════════════════════════════════════
    # TAB 1: TIME IMPACT ANALYSIS + BASELINE VARIANCE
    # ══════════════════════════════════════════════════════════════════════
    with tab1:
        st.markdown(section_header("Time Impact Analysis — SCL Protocol"), unsafe_allow_html=True)

        st.markdown("""
        <div style="background:#fff;border:1px solid #e4e4e7;border-radius:8px;padding:12px;margin-bottom:16px;
                    border-left:4px solid #6366f1;font-size:0.85rem;color:#3f3f46">
            <strong>SCL Protocol TIA</strong> — Add delay events, assign responsibility (Employer / Contractor / Neutral),
            and run the analysis. The engine applies each delay chronologically, re-runs CPM after each,
            measures the incremental impact on project completion, and calculates
            <strong>Extension of Time (EOT)</strong> entitlement. Concurrent delays handled via <em>Malmaison</em> approach.
        </div>
        """, unsafe_allow_html=True)

        # ── Baseline selector ────────────────────────────────────────
        tia_baselines = session.query(Baseline).filter(Baseline.project_id == pid).all()
        if not tia_baselines:
            st.warning("No baselines available. Create a baseline first (Reports page or sidebar).")
        else:
            tia_bl = st.selectbox(
                "As-Planned Programme (Baseline)",
                tia_baselines,
                format_func=lambda b: f"{b.name}  ({b.created_at.strftime('%Y-%m-%d') if b.created_at else ''})",
                key="tia_baseline",
            )

            # ── Delay Event Register ─────────────────────────────────
            st.markdown(
                '<div style="background:#18181b;color:white;padding:8px 14px;border-radius:8px 8px 0 0;'
                'font-weight:700;font-size:0.85rem;letter-spacing:0.05em;margin-top:8px">'
                'DELAY EVENT REGISTER</div>',
                unsafe_allow_html=True,
            )

            # Load existing events
            existing_events = (
                session.query(DelayEvent)
                .filter(DelayEvent.project_id == pid)
                .order_by(DelayEvent.start_date, DelayEvent.id)
                .all()
            )

            if existing_events:
                evt_rows = []
                for evt in existing_events:
                    affected = session.query(DelayEventActivity).filter(
                        DelayEventActivity.delay_event_id == evt.id
                    ).all()
                    act_codes = []
                    for dea in affected:
                        act = session.get(Activity, dea.activity_id)
                        if act:
                            act_codes.append(act.activity_code)
                    evt_rows.append({
                        "ID": evt.id,
                        "Name": evt.name,
                        "Type": evt.delay_type.replace("_", " ").title(),
                        "Resp.": evt.responsibility.title(),
                        "Category": evt.category.title(),
                        "Start": str(evt.start_date),
                        "Dur (d)": evt.duration_days,
                        "Activities": ", ".join(act_codes[:3]) + ("..." if len(act_codes) > 3 else ""),
                        "Status": evt.status.title(),
                    })
                st.dataframe(pd.DataFrame(evt_rows), use_container_width=True, hide_index=True)

                # Delete event
                del_col1, del_col2 = st.columns([3, 1])
                with del_col1:
                    del_evt = st.selectbox(
                        "Select event to delete",
                        existing_events,
                        format_func=lambda e: f"{e.name}",
                        key="tia_del_evt",
                        label_visibility="collapsed",
                    )
                with del_col2:
                    if st.button("Delete Event", key="tia_del_btn", type="secondary"):
                        session.delete(del_evt)
                        session.commit()
                        st.rerun()
            else:
                st.info("No delay events yet. Add one below.")

            # ── Add Delay Event Form ─────────────────────────────────
            with st.expander("Add Delay Event", expanded=not existing_events):
                # Load project activities for the multiselect
                all_acts = (
                    session.query(Activity)
                    .join(Activity.wbs_node)
                    .filter(WBSNode.project_id == pid)
                    .order_by(Activity.activity_code)
                    .all()
                )

                fc1, fc2 = st.columns(2)
                with fc1:
                    evt_name = st.text_input("Event Name", key="tia_evt_name",
                                             placeholder="e.g. Late design approval")
                with fc2:
                    evt_desc = st.text_input("Description (optional)", key="tia_evt_desc",
                                             placeholder="Details...")

                fc3, fc4, fc5 = st.columns(3)
                with fc3:
                    evt_type = st.selectbox(
                        "Delay Type", DELAY_TYPES,
                        format_func=lambda t: t.replace("_", " ").title(),
                        key="tia_evt_type",
                    )
                with fc4:
                    evt_resp = st.selectbox(
                        "Responsibility", RESPONSIBILITY_TYPES,
                        format_func=lambda r: r.title(),
                        key="tia_evt_resp",
                    )
                with fc5:
                    evt_cat = st.selectbox(
                        "Category", DELAY_CATEGORIES,
                        format_func=lambda c: c.replace("_", " ").title(),
                        key="tia_evt_cat",
                    )

                fc6, fc7, fc8 = st.columns(3)
                with fc6:
                    project_obj = session.get(Project, pid)
                    evt_start = st.date_input(
                        "Delay Start Date",
                        value=project_obj.start_date if project_obj else None,
                        key="tia_evt_start",
                    )
                with fc7:
                    evt_dur = st.number_input(
                        "Duration (working days)", min_value=1, max_value=365,
                        value=5, key="tia_evt_dur",
                    )
                with fc8:
                    evt_status = st.selectbox(
                        "Status", ["approved", "draft", "rejected"],
                        format_func=lambda s: s.title(),
                        key="tia_evt_status",
                    )

                # AI-powered activity suggestion
                # Check which AI services are available
                import os as _os
                _voyage_available = bool(_os.environ.get("VOYAGE_API_KEY", ""))
                _grok_available = bool(_os.environ.get("XAI_API_KEY", ""))
                if not _voyage_available or not _grok_available:
                    _env_path = _os.path.join(
                        _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), ".env"
                    )
                    if _os.path.exists(_env_path):
                        with open(_env_path) as _f:
                            for _line in _f:
                                _line = _line.strip()
                                if _line.startswith("VOYAGE_API_KEY="):
                                    _voyage_available = True
                                if _line.startswith("XAI_API_KEY="):
                                    _grok_available = True

                _full_ai = _voyage_available and _grok_available

                sg1, sg2 = st.columns([1, 3])
                with sg1:
                    if _full_ai:
                        suggest_btn = st.button(
                            "AI Suggest + Analyze",
                            key="tia_suggest_btn",
                            help="Voyage embeddings + reranker + Grok reasoning",
                        )
                    elif _voyage_available:
                        suggest_btn = st.button(
                            "AI Suggest",
                            key="tia_suggest_btn",
                            help="Voyage embeddings + reranker for semantic matching",
                        )
                    else:
                        suggest_btn = st.button(
                            "Suggest Activities",
                            key="tia_suggest_btn",
                            help="Keyword matching + schedule heuristics",
                        )
                with sg2:
                    if _full_ai:
                        st.caption("Voyage embeddings + reranker + Grok reasoning")
                    elif _voyage_available:
                        st.caption("Voyage AI semantic matching. Add `XAI_API_KEY` to `.env` for Grok reasoning.")
                    else:
                        st.caption("Keyword mode. Add `VOYAGE_API_KEY` + `XAI_API_KEY` to `.env` for full AI.")

                if suggest_btn and evt_name:
                    # Phase 1: Retrieve + rerank
                    spinner_msg = "Semantic retrieval via Voyage AI..." if _voyage_available else "Analysing schedule..."
                    with st.spinner(spinner_msg):
                        suggestions = suggest_affected_activities(
                            session, pid,
                            delay_name=evt_name,
                            delay_description=evt_desc,
                            delay_category=evt_cat,
                            delay_start=evt_start,
                            delay_duration=int(evt_dur),
                            delay_type=evt_type,
                            top_n=15,
                            use_ai=_voyage_available,
                        )
                        engine_used = "semantic" if (
                            suggestions and "semantic_score" in suggestions[0]
                        ) else "heuristic"
                        st.session_state["_tia_suggestions"] = suggestions
                        st.session_state["_tia_engine"] = engine_used

                    # Phase 2: LLM reasoning (if Grok available)
                    if _grok_available and suggestions:
                        with st.spinner("Grok reasoning: analyzing causation, severity, mitigation..."):
                            try:
                                from engine.llm_analyzer import llm_analyze_delay
                                llm_result = llm_analyze_delay(
                                    session, pid,
                                    delay_name=evt_name,
                                    delay_description=evt_desc,
                                    delay_category=evt_cat,
                                    delay_start=evt_start,
                                    delay_duration=int(evt_dur),
                                    delay_type=evt_type,
                                    responsibility=evt_resp,
                                    candidate_activities=suggestions,
                                    model="grok-3-fast",
                                )
                                st.session_state["_tia_llm_analysis"] = llm_result
                                # Use LLM-selected activities for default selection
                                llm_act_ids = [
                                    a["activity_id"]
                                    for a in llm_result.get("affected_activities", [])
                                    if a.get("confidence", 0) >= 0.4
                                ]
                                if llm_act_ids:
                                    st.session_state["_tia_suggested_ids"] = llm_act_ids
                                else:
                                    st.session_state["_tia_suggested_ids"] = [
                                        s["activity_id"] for s in suggestions[:8]
                                    ]
                            except Exception as e:
                                st.session_state["_tia_llm_analysis"] = None
                                st.session_state["_tia_suggested_ids"] = [
                                    s["activity_id"] for s in suggestions[:8]
                                ]
                    else:
                        st.session_state["_tia_llm_analysis"] = None
                        st.session_state["_tia_suggested_ids"] = [
                            s["activity_id"] for s in suggestions[:8]
                        ]
                    st.rerun()

                # ── Display results ─────────────────────────────────
                suggestions = st.session_state.get("_tia_suggestions")
                llm_analysis = st.session_state.get("_tia_llm_analysis")

                if llm_analysis and llm_analysis.get("affected_activities"):
                    # ── Full AI Analysis Display ────────────────────
                    _sev = llm_analysis.get("severity", "unknown")
                    _sev_colors = {
                        "critical": ("#DC2626", "#FEF2F2"),
                        "major": ("#D97706", "#FFFBEB"),
                        "moderate": ("#2563EB", "#EFF6FF"),
                        "minor": ("#059669", "#F0FDF4"),
                    }
                    _sc, _bg = _sev_colors.get(_sev, ("#71717a", "#F9FAFB"))

                    # Header with badges
                    st.markdown(
                        f'<div style="background:{_bg};border:1px solid {_sc}33;border-radius:6px;'
                        f'padding:12px 16px;margin-bottom:12px">'
                        f'<span style="background:#818CF8;color:white;padding:2px 8px;border-radius:10px;'
                        f'font-size:0.7rem">VOYAGE AI</span> '
                        f'<span style="background:#1D4ED8;color:white;padding:2px 8px;border-radius:10px;'
                        f'font-size:0.7rem">GROK</span> '
                        f'<span style="background:{_sc};color:white;padding:2px 8px;border-radius:10px;'
                        f'font-size:0.7rem;text-transform:uppercase">{_sev}</span>'
                        f'<br><br>'
                        f'<span style="color:#18181b;font-size:0.88rem">'
                        f'{llm_analysis.get("summary", "")}</span></div>',
                        unsafe_allow_html=True,
                    )

                    # LLM-selected activities with reasoning
                    st.markdown("**Affected Activities** (ranked by Grok confidence):")
                    for act in llm_analysis.get("affected_activities", []):
                        conf = act.get("confidence", 0)
                        code = act.get("activity_code", "?")
                        impact = act.get("impact_type", "?")
                        reasoning = act.get("reasoning", "")
                        conf_pct = f"{conf:.0%}"

                        # Color by impact type
                        _impact_colors = {
                            "direct": "#DC2626", "cascade": "#D97706", "indirect": "#2563EB",
                        }
                        _ic = _impact_colors.get(impact, "#71717a")

                        st.markdown(
                            f'<span style="font-weight:700;font-family:monospace;color:{_ic}">'
                            f'{conf_pct:>4s}</span> '
                            f'<span style="background:{_ic}18;color:{_ic};padding:1px 6px;border-radius:8px;'
                            f'font-size:0.7rem;font-weight:600">{impact.upper()}</span> '
                            f'**{code}**  \n'
                            f'<span style="color:#3f3f46;font-size:0.82rem">{reasoning}</span>',
                            unsafe_allow_html=True,
                        )

                    # Mitigation recommendations
                    mitigations = llm_analysis.get("mitigation", [])
                    if mitigations:
                        with st.expander("Mitigation Recommendations", expanded=False):
                            for m in mitigations:
                                st.markdown(f"- {m}")

                    # Concurrent risk
                    conc_risk = llm_analysis.get("concurrent_risk", "")
                    if conc_risk and conc_risk != "none identified":
                        st.warning(f"**Concurrent Delay Risk:** {conc_risk}")

                elif suggestions:
                    # ── Retrieval-only display (no LLM) ─────────────
                    engine_used = st.session_state.get("_tia_engine", "heuristic")
                    engine_badge = (
                        '<span style="background:#818CF8;color:white;padding:2px 8px;border-radius:10px;'
                        'font-size:0.7rem;margin-left:8px">VOYAGE AI</span>'
                        if engine_used == "semantic" else
                        '<span style="background:#a1a1aa;color:white;padding:2px 8px;border-radius:10px;'
                        'font-size:0.7rem;margin-left:8px">HEURISTIC</span>'
                    )
                    st.markdown(
                        '<div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:8px;'
                        'padding:8px 12px;margin-bottom:8px;font-size:0.82rem;color:#166534">'
                        f'<strong>Found {len(suggestions)} likely affected activities</strong>{engine_badge}'
                        ' &mdash; top matches auto-selected below.</div>',
                        unsafe_allow_html=True,
                    )
                    for i, s in enumerate(suggestions[:8]):
                        crit_badge = ' <span style="color:#DC2626;font-weight:700">CRITICAL</span>' if s["is_critical"] else ""
                        reasons_str = " &middot; ".join(s["reasons"][:3])
                        score_color = "#DC2626" if s["score"] >= 40 else "#D97706" if s["score"] >= 20 else "#71717a"
                        st.markdown(
                            f'<span style="color:{score_color};font-weight:700;font-family:monospace">'
                            f'{s["score"]:5.1f}</span> '
                            f'**{s["activity_code"]}** &mdash; '
                            f'{s["name"][:60]}{crit_badge}  \n'
                            f'<span style="color:#71717a;font-size:0.78rem">{reasons_str}</span>',
                            unsafe_allow_html=True,
                        )

                # Build default selection from suggested IDs
                suggested_ids = st.session_state.get("_tia_suggested_ids", [])
                if suggested_ids:
                    suggested_set = set(suggested_ids)
                    default_acts = [a for a in all_acts if a.id in suggested_set]
                else:
                    default_acts = []

                evt_affected = st.multiselect(
                    "Affected Activities",
                    all_acts,
                    default=default_acts,
                    format_func=lambda a: f"{a.activity_code} — {a.name[:45]}",
                )

                if st.button("Add Delay Event", type="primary", key="tia_add_btn"):
                    if not evt_name:
                        st.error("Event name is required.")
                    elif not evt_affected:
                        st.error("Select at least one affected activity.")
                    else:
                        new_evt = DelayEvent(
                            project_id=pid,
                            name=evt_name,
                            description=evt_desc,
                            delay_type=evt_type,
                            responsibility=evt_resp,
                            category=evt_cat,
                            start_date=evt_start,
                            duration_days=int(evt_dur),
                            status=evt_status,
                        )
                        session.add(new_evt)
                        session.flush()  # get the ID
                        for act in evt_affected:
                            session.add(DelayEventActivity(
                                delay_event_id=new_evt.id,
                                activity_id=act.id,
                            ))
                        session.commit()
                        st.success(f"Added delay event: **{evt_name}**")
                        st.rerun()

            # ── Run TIA ──────────────────────────────────────────────
            st.divider()

            approved_count = sum(1 for e in existing_events if e.status == "approved")
            rc1, rc2 = st.columns([1, 3])
            with rc1:
                run_tia_btn = st.button(
                    f"Run TIA ({approved_count} events)",
                    type="primary",
                    key="run_tia",
                    disabled=approved_count == 0,
                )
            with rc2:
                st.caption(
                    "Analyses all **approved** delay events chronologically against the selected baseline. "
                    "Re-runs CPM after each delay to measure incremental project impact."
                )

            if run_tia_btn and tia_bl:
                with st.spinner("Running Time Impact Analysis..."):
                    tia_result = run_tia(session, pid, tia_bl.id)
                    st.session_state["_tia_result"] = tia_result

            tia_result: TIAOutput = st.session_state.get("_tia_result")

            if tia_result and tia_result.errors:
                for err in tia_result.errors:
                    st.error(err)

            if tia_result and tia_result.delay_impacts:
                # ── EOT Summary ──────────────────────────────────────
                st.markdown(
                    '<div style="background:#18181b;color:white;padding:8px 14px;border-radius:8px 8px 0 0;'
                    'font-weight:700;font-size:0.85rem;letter-spacing:0.05em;margin-top:16px">'
                    'EXTENSION OF TIME SUMMARY</div>',
                    unsafe_allow_html=True,
                )

                ek1, ek2, ek3, ek4, ek5 = st.columns(5)
                ek1.metric("Net EOT Entitled", f"{tia_result.net_eot}d")
                ek2.metric("Employer Delays", f"{tia_result.total_employer_delay}d")
                ek3.metric("Contractor Delays", f"{tia_result.total_contractor_delay}d")
                ek4.metric("Neutral Delays", f"{tia_result.total_neutral_delay}d")
                ek5.metric("Impacted Finish",
                           tia_result.impacted_finish.strftime("%Y-%m-%d") if tia_result.impacted_finish else "N/A")

                # Baseline vs impacted finish
                if tia_result.baseline_finish and tia_result.impacted_finish:
                    total_ext = (tia_result.impacted_finish - tia_result.baseline_finish).days
                    if total_ext > 0:
                        st.error(
                            f"Project completion extended by **{total_ext} calendar days** "
                            f"({tia_result.baseline_finish.strftime('%d-%b-%Y')} -> "
                            f"{tia_result.impacted_finish.strftime('%d-%b-%Y')}). "
                            f"EOT entitlement: **{tia_result.net_eot} working days**."
                        )
                    elif total_ext == 0:
                        st.success("No extension to project completion — all delays absorbed by float.")

                # ── Waterfall Chart ──────────────────────────────────
                if tia_result.waterfall_steps:
                    st.markdown("#### Delay Impact Waterfall")
                    _render_tia_waterfall(tia_result)

                # ── Per-Delay Breakdown ──────────────────────────────
                st.markdown("#### Per-Delay Breakdown")
                breakdown_rows = []
                for i, di in enumerate(tia_result.delay_impacts, 1):
                    breakdown_rows.append({
                        "#": i,
                        "Event": di.delay_event_name[:30],
                        "Resp.": di.responsibility.title(),
                        "Type": di.delay_type.replace("_", " ").title(),
                        "Dur": f"{di.duration_days}d",
                        "Impact": f"{di.impact_days:+d}d" if di.impact_days != 0 else "—",
                        "Critical": "Yes" if di.was_critical else "No",
                        "Float Before": f"{di.float_before}d" if di.float_before is not None else "—",
                        "Float After": f"{di.float_after}d" if di.float_after is not None else "—",
                        "EOT": f"{di.eot_entitled}d" if di.eot_entitled > 0 else "—",
                        "Finish After": di.project_finish_after.strftime("%Y-%m-%d") if di.project_finish_after else "",
                    })
                st.dataframe(
                    pd.DataFrame(breakdown_rows),
                    use_container_width=True, hide_index=True,
                    column_config={
                        "#": st.column_config.NumberColumn(width="small"),
                        "Impact": st.column_config.TextColumn(width="small"),
                        "EOT": st.column_config.TextColumn(width="small"),
                    },
                )

                # ── Detailed Narratives ──────────────────────────────
                st.markdown("#### Delay Narratives")
                st.caption("Expand each event for the SCL Protocol-style narrative report.")

                for i, di in enumerate(tia_result.delay_impacts, 1):
                    # Color-coded header
                    if di.responsibility == "employer":
                        badge_color = "#EF4444"
                    elif di.responsibility == "contractor":
                        badge_color = "#F59E0B"
                    else:
                        badge_color = "#71717a"

                    header = (
                        f"Event {i}: {di.delay_event_name} — "
                        f"{'+ ' + str(di.impact_days) + 'd impact' if di.impact_days > 0 else 'No impact'}"
                        f"{'  |  EOT: ' + str(di.eot_entitled) + 'd' if di.eot_entitled > 0 else ''}"
                    )

                    with st.expander(header, expanded=False):
                        st.markdown(
                            f'<span style="background:{badge_color};color:white;padding:2px 8px;'
                            f'border-radius:3px;font-size:0.75rem;font-weight:600">'
                            f'{di.responsibility.upper()}</span> '
                            f'<span style="background:#e4e4e7;color:#3f3f46;padding:2px 8px;'
                            f'border-radius:3px;font-size:0.75rem">{di.category.title()}</span>',
                            unsafe_allow_html=True,
                        )
                        st.write("")
                        st.markdown(di.narrative)
                        if di.concurrent_with:
                            st.info(f"Concurrent with: {', '.join(di.concurrent_with)}")

                # ── Copy Full Report ─────────────────────────────────
                full_report = _build_full_report(tia_result)
                st.download_button(
                    "Download Full TIA Report (TXT)",
                    data=full_report,
                    file_name="tia_report.txt",
                    mime="text/plain",
                    key="tia_download",
                )

            # ── POST-TIA RESPONSIBILITY & IMPACT BREAKDOWN ─────────────
            if tia_result and tia_result.delay_impacts:
                st.divider()
                st.markdown(
                    '<div style="background:#18181b;color:white;padding:8px 14px;border-radius:8px 8px 0 0;'
                    'font-weight:700;font-size:0.85rem;letter-spacing:0.05em;margin-top:8px">'
                    'DELAY RESPONSIBILITY BREAKDOWN</div>',
                    unsafe_allow_html=True,
                )
                st.caption("Impact attribution by responsibility — drives EOT entitlement calculation.")

                # Responsibility breakdown
                resp_data = {}
                cumulative_data = []
                running_total = 0

                for di in tia_result.delay_impacts:
                    resp = di.responsibility.title()
                    if resp not in resp_data:
                        resp_data[resp] = {"impact_days": 0, "eot_days": 0, "count": 0}
                    resp_data[resp]["impact_days"] += di.impact_days
                    resp_data[resp]["eot_days"] += di.eot_entitled
                    resp_data[resp]["count"] += 1

                    running_total += di.impact_days
                    cumulative_data.append({
                        "Event": di.delay_event_name[:30],
                        "Responsibility": resp,
                        "Impact (days)": di.impact_days,
                        "Cumulative Impact": running_total,
                        "EOT Entitled": di.eot_entitled,
                    })

                # Responsibility KPI cards
                resp_cols = st.columns(len(resp_data) + 1)
                resp_colors = {"Employer": "#EF4444", "Contractor": "#F59E0B", "Neutral": "#71717a"}
                for i, (resp_name, data) in enumerate(resp_data.items()):
                    rc = resp_colors.get(resp_name, "#6366f1")
                    with resp_cols[i]:
                        st.markdown(
                            f'<div style="text-align:center;padding:12px;border:2px solid {rc};'
                            f'border-radius:8px;background:{rc}08">'
                            f'<div style="font-size:1.6rem;font-weight:800;color:{rc}">'
                            f'{data["impact_days"]}d</div>'
                            f'<div style="font-size:0.78rem;color:#3f3f46;font-weight:600">'
                            f'{resp_name}</div>'
                            f'<div style="font-size:0.7rem;color:#71717a">'
                            f'{data["count"]} event{"s" if data["count"] != 1 else ""}'
                            f'{" | EOT: " + str(data["eot_days"]) + "d" if data["eot_days"] > 0 else ""}'
                            f'</div></div>',
                            unsafe_allow_html=True,
                        )
                with resp_cols[-1]:
                    total_impact = sum(d["impact_days"] for d in resp_data.values())
                    st.markdown(
                        f'<div style="text-align:center;padding:12px;border:2px solid #6366f1;'
                        f'border-radius:8px;background:#6366f108">'
                        f'<div style="font-size:1.6rem;font-weight:800;color:#6366f1">'
                        f'{total_impact}d</div>'
                        f'<div style="font-size:0.78rem;color:#3f3f46;font-weight:600">'
                        f'Total Impact</div>'
                        f'<div style="font-size:0.7rem;color:#71717a">'
                        f'Net EOT: {tia_result.net_eot}d</div></div>',
                        unsafe_allow_html=True,
                    )

                st.write("")

                # Cumulative impact chart
                if len(cumulative_data) > 1:
                    st.markdown("#### Cumulative Delay Impact by Event")
                    cum_df = pd.DataFrame(cumulative_data)

                    fig_cum = go.Figure()

                    # Bar: per-event impact colored by responsibility
                    for resp_name, color in resp_colors.items():
                        mask = cum_df["Responsibility"] == resp_name
                        if mask.any():
                            fig_cum.add_trace(go.Bar(
                                x=cum_df.loc[mask, "Event"],
                                y=cum_df.loc[mask, "Impact (days)"],
                                name=resp_name,
                                marker_color=color,
                                opacity=0.85,
                            ))

                    # Line: cumulative
                    fig_cum.add_trace(go.Scatter(
                        x=cum_df["Event"],
                        y=cum_df["Cumulative Impact"],
                        name="Cumulative",
                        mode="lines+markers",
                        line=dict(color="#18181b", width=2.5),
                        marker=dict(size=8),
                    ))

                    fig_cum.update_layout(
                        height=350,
                        margin=dict(t=20, b=60, l=50, r=20),
                        yaxis=dict(title="Working Days Impact"),
                        xaxis=dict(tickangle=-20, tickfont=dict(size=10)),
                        plot_bgcolor="#FFFFFF",
                        paper_bgcolor="#fafafa",
                        barmode="group",
                        legend=dict(orientation="h", y=1.08),
                    )
                    st.plotly_chart(fig_cum, use_container_width=True)

                # Concurrency analysis
                concurrent_events = [
                    di for di in tia_result.delay_impacts if di.concurrent_with
                ]
                if concurrent_events:
                    st.markdown("#### Concurrent Delay Flags")
                    st.caption(
                        "Events running in parallel — per Malmaison approach, "
                        "dominant cause takes precedence for EOT."
                    )
                    for di in concurrent_events:
                        st.markdown(
                            f'<div style="background:#FFFBEB;border:1px solid #FDE68A;'
                            f'border-left:4px solid #F59E0B;border-radius:8px;'
                            f'padding:8px 12px;margin-bottom:6px;font-size:0.84rem">'
                            f'**{di.delay_event_name}** ({di.responsibility.title()}) '
                            f'concurrent with: {", ".join(di.concurrent_with)}</div>',
                            unsafe_allow_html=True,
                        )

    # ══════════════════════════════════════════════════════════════════════
    # TAB 2: OPTIMIZER (Resource Leveling + What-If + Crash + Optioneering + Bottlenecks)
    # ══════════════════════════════════════════════════════════════════════
    with tab2:
        st.markdown(section_header("Schedule Auto-Optimization"), unsafe_allow_html=True)

        st.markdown("""
        <div style="background:#fff;border:1px solid #e4e4e7;border-radius:8px;padding:12px;margin-bottom:16px;
                    border-left:4px solid #22c55e;font-size:0.85rem;color:#3f3f46">
            <strong>What-If Scenarios</strong> for testing individual activity impacts, and
            <strong>AI Optioneering</strong> for automated schedule optimization with crash analysis + bottleneck detection.
        </div>
        """, unsafe_allow_html=True)

        opt2, opt4 = st.tabs([
            "WHAT-IF SCENARIO",
            "AI OPTIONEERING",
        ])

        # ── What-If Scenario ───────────────────────────────────────────
        with opt2:
            st.markdown("##### What-If Scenario Analysis")
            st.caption("Test the impact of duration changes or activity delays on the project schedule.")

            # Load activities for selection
            all_acts = (
                session.query(Activity)
                .join(Activity.wbs_node)
                .filter(WBSNode.project_id == pid)
                .order_by(Activity.activity_code)
                .all()
            )

            if not all_acts:
                st.info("No activities found.")
            else:
                scenario_type = st.radio(
                    "Scenario Type",
                    ["Delay an Activity", "Change Multiple Durations"],
                    horizontal=True,
                    key="wi_type",
                )

                if scenario_type == "Delay an Activity":
                    wi_col1, wi_col2 = st.columns(2)
                    with wi_col1:
                        delay_act = st.selectbox(
                            "Activity to Delay",
                            all_acts,
                            format_func=lambda a: f"{a.activity_code} — {a.name[:40]}",
                            key="wi_delay_act",
                        )
                    with wi_col2:
                        delay_d = st.number_input("Delay (working days)", 1, 120, 5, key="wi_delay_d")

                    if st.button("Analyze Impact", type="primary", key="run_wi_delay"):
                        with st.spinner("Computing schedule impact..."):
                            wi = run_what_if(session, pid,
                                             delay_activity_id=delay_act.id,
                                             delay_days=delay_d)
                            st.session_state["_whatif_result"] = wi

                else:
                    st.markdown("Adjust durations for one or more activities:")
                    n_changes = st.number_input("Number of changes", 1, 10, 1, key="wi_n")
                    dur_changes = {}
                    for i in range(int(n_changes)):
                        dc1, dc2 = st.columns([3, 1])
                        with dc1:
                            change_act = st.selectbox(
                                f"Activity {i+1}",
                                all_acts,
                                format_func=lambda a: f"{a.activity_code} — {a.name[:40]} (cur: {a.duration}d)",
                                key=f"wi_act_{i}",
                            )
                        with dc2:
                            new_dur = st.number_input(
                                "New Duration",
                                1, 999,
                                value=change_act.duration or 5,
                                key=f"wi_dur_{i}",
                            )
                        dur_changes[change_act.id] = new_dur

                    if st.button("Analyze Impact", type="primary", key="run_wi_dur"):
                        with st.spinner("Computing schedule impact..."):
                            wi = run_what_if(session, pid, duration_changes=dur_changes)
                            st.session_state["_whatif_result"] = wi

                # Display results
                wi = st.session_state.get("_whatif_result")
                if wi and wi.errors:
                    for e in wi.errors:
                        st.error(e)
                elif wi:
                    st.divider()

                    # Impact summary
                    delta = wi.finish_delta_days
                    if delta > 0:
                        delta_color = "#ef4444"
                        delta_label = f"+{delta} days (DELAYED)"
                    elif delta < 0:
                        delta_color = "#22c55e"
                        delta_label = f"{delta} days (EARLIER)"
                    else:
                        delta_color = "#71717a"
                        delta_label = "No change"

                    st.markdown(
                        f'<div style="text-align:center;padding:16px;border:2px solid {delta_color};'
                        f'border-radius:8px;margin-bottom:16px;background:{delta_color}08">'
                        f'<div style="font-size:2rem;font-weight:800;color:{delta_color}">{delta_label}</div>'
                        f'<div style="font-size:0.9rem;color:#3f3f46">'
                        f'Original: {wi.original_finish} -> New: {wi.new_finish}</div></div>',
                        unsafe_allow_html=True,
                    )

                    wk1, wk2, wk3 = st.columns(3)
                    wk1.metric("Original Finish", str(wi.original_finish))
                    wk2.metric("New Finish", str(wi.new_finish),
                               delta=f"{delta:+d}d" if delta != 0 else None,
                               delta_color="inverse")
                    wk3.metric("Critical Activities", wi.new_critical_count,
                               delta="Changed" if wi.critical_path_changed else "Unchanged")

                    # Changes applied
                    if wi.changes:
                        st.markdown("**Changes Applied**")
                        for ch in wi.changes:
                            st.markdown(f"- **{ch['code']}** {ch['name']}: {ch['old_value']} -> {ch['new_value']}")

                    # Affected activities
                    if wi.affected_activities:
                        st.markdown("**Affected Activities (Cascading Impact)**")
                        aff_df = pd.DataFrame([{
                            "Code": a["code"],
                            "Activity": a["name"][:35],
                            "Orig Finish": a["original_finish"],
                            "New Finish": a["new_finish"],
                            "Delta": f"{a['delta_days']:+d}d",
                            "Critical": "Yes" if a["is_critical"] else "",
                        } for a in wi.affected_activities[:30]])
                        st.dataframe(aff_df, use_container_width=True, hide_index=True, height=400)

        # ── AI Optioneering (includes crash analysis) ─────────────────
        with opt4:
            st.markdown("##### AI Generative Optioneering")
            st.markdown(
                '<div style="background:#EEF2FF;border:1px solid #C7D2FE;border-radius:6px;'
                'padding:12px;margin-bottom:16px;font-size:0.84rem;color:#312E81">'
                'Generates <strong>hundreds of schedule variations</strong> by mutating critical path activities '
                '— evaluates each via CPM — ranks by <strong>schedule &middot; cost &middot; risk</strong> '
                '— Grok provides objective feasibility analysis linked to specific activity IDs.</div>',
                unsafe_allow_html=True,
            )

            oc1, oc2, oc3 = st.columns(3)
            with oc1:
                opt_max = st.slider("Max scenarios", 50, 500, 250, step=50, key="opt_max_scenarios")
            with oc2:
                w_sched = st.slider("Schedule weight", 0.0, 1.0, 0.50, step=0.05, key="opt_w_sched")
            with oc3:
                w_cost = st.slider("Cost weight", 0.0, 1.0, 0.25, step=0.05, key="opt_w_cost")

            w_risk = max(0, round(1.0 - w_sched - w_cost, 2))
            st.caption(f"Risk weight: {w_risk:.2f} (auto-calculated: 1 - schedule - cost)")

            if st.button("Run Optioneering", type="primary", key="opt_run_btn"):
                from engine.optioneering import run_optioneering, analyze_scenarios_with_grok

                with st.spinner(f"Generating & evaluating up to {opt_max} scenarios via in-memory CPM..."):
                    opt_result = run_optioneering(
                        session, pid,
                        max_scenarios=opt_max,
                        weights={"schedule": w_sched, "cost": w_cost, "risk": w_risk},
                    )
                    # Store full mutation detail — activity codes, before/after, cost factors
                    st.session_state["_opt_result"] = {
                        "baseline_finish": str(opt_result.baseline_finish),
                        "total_generated": opt_result.total_generated,
                        "total_evaluated": opt_result.total_evaluated,
                        "elapsed": opt_result.elapsed_seconds,
                        "max_compression": opt_result.max_possible_compression,
                        "scenarios": [
                            {
                                "id": s.id, "name": s.name, "days_saved": s.days_saved,
                                "project_finish": str(s.project_finish),
                                "schedule_score": round(s.schedule_score, 1),
                                "cost_score": round(s.cost_score, 1),
                                "risk_score": round(s.risk_score, 1),
                                "overall_score": round(s.overall_score, 1),
                                "strategy": s.strategy,
                                "mutations_count": len(s.mutations),
                                "critical_count": s.critical_count,
                                "avg_float": round(s.avg_float, 0),
                                "min_float": s.min_float,
                                # Full mutation details for objective display
                                "mutations_detail": [
                                    {
                                        "activity_code": m.activity_code,
                                        "activity_name": m.activity_name,
                                        "type": m.mutation_type,
                                        "original_dur": m.original_value,
                                        "new_dur": m.new_value,
                                        "compression_pct": round(m.compression_pct * 100),
                                        "cost_factor": round(m.cost_factor, 2),
                                        "description": m.description,
                                    }
                                    for m in s.mutations
                                ],
                            }
                            for s in opt_result.scenarios[:20]
                        ],
                    }

                # Run Grok analysis on top 5
                import os as _os2
                _grok_avail = bool(_os2.environ.get("XAI_API_KEY", ""))
                if not _grok_avail:
                    _env2 = _os2.path.join(_os2.path.dirname(_os2.path.dirname(_os2.path.abspath(__file__))), ".env")
                    if _os2.path.exists(_env2):
                        with open(_env2) as _f2:
                            for _l2 in _f2:
                                if _l2.strip().startswith("XAI_API_KEY="):
                                    _grok_avail = True
                                    break

                if _grok_avail and opt_result.scenarios:
                    with st.spinner("Grok analyzing top scenarios: feasibility, trade-offs, implementation..."):
                        try:
                            grok_result = analyze_scenarios_with_grok(session, pid, opt_result, top_n=5)
                            st.session_state["_opt_grok"] = grok_result
                        except Exception as e:
                            st.session_state["_opt_grok"] = None

                st.rerun()

            # ════════════════════════════════════════════════════════
            # DISPLAY RESULTS — Objective, Activity-linked, Mgmt-ready
            # ════════════════════════════════════════════════════════
            opt_data = st.session_state.get("_opt_result")
            if opt_data:
                scenarios = opt_data.get("scenarios", [])
                grok_data = st.session_state.get("_opt_grok")
                best = scenarios[0] if scenarios else {}

                # ── EXECUTIVE SUMMARY (Management Review) ──────────
                st.markdown(
                    '<div style="background:#18181b;color:white;padding:8px 14px;border-radius:8px 8px 0 0;'
                    'font-weight:700;font-size:0.85rem;letter-spacing:0.05em">'
                    'EXECUTIVE SUMMARY</div>',
                    unsafe_allow_html=True,
                )

                # Big picture KPIs
                k1, k2, k3, k4, k5, k6 = st.columns(6)
                with k1:
                    st.metric("Baseline Finish", opt_data["baseline_finish"])
                with k2:
                    st.metric("Best Achievable", best.get("project_finish", "N/A"),
                              delta=f"-{best.get('days_saved', 0)}d" if best.get("days_saved") else None)
                with k3:
                    st.metric("Max Compression", f'{opt_data["max_compression"]}d')
                with k4:
                    st.metric("Scenarios Tested", opt_data["total_evaluated"])
                with k5:
                    st.metric("CPM Runtime", f'{opt_data["elapsed"]:.1f}s')
                with k6:
                    # Count unique activities across top scenario
                    unique_acts = set()
                    if best.get("mutations_detail"):
                        for m in best["mutations_detail"]:
                            unique_acts.add(m["activity_code"])
                    st.metric("Activities Modified", len(unique_acts))

                # Strategy breakdown — what % of compression comes from each type
                if scenarios:
                    st.write("")
                    _render_strategy_comparison(scenarios[:10])

                # ── SCENARIO COMPARISON TABLE ──────────────────────
                st.markdown(
                    '<div style="background:#18181b;color:white;padding:8px 14px;border-radius:8px;'
                    'font-weight:700;font-size:0.85rem;letter-spacing:0.05em;margin-top:16px">'
                    'SCENARIO COMPARISON</div>',
                    unsafe_allow_html=True,
                )

                # Sortable table of all scenarios
                table_data = []
                for sc in scenarios[:15]:
                    # Extract unique activity codes
                    act_codes = list({m["activity_code"] for m in sc.get("mutations_detail", [])})
                    # Count by mutation type
                    type_counts = {}
                    for m in sc.get("mutations_detail", []):
                        t = m["type"].replace("_", " ").title()
                        type_counts[t] = type_counts.get(t, 0) + 1
                    strategy_str = " + ".join(f"{v}x {k}" for k, v in sorted(type_counts.items(), key=lambda x: -x[1]))

                    table_data.append({
                        "Rank": len(table_data) + 1,
                        "Days Saved": sc["days_saved"],
                        "New Finish": sc["project_finish"],
                        "Score": round(sc["overall_score"]),
                        "Schedule": round(sc["schedule_score"]),
                        "Cost": round(sc["cost_score"]),
                        "Risk": round(sc["risk_score"]),
                        "Changes": sc["mutations_count"],
                        "Strategy": strategy_str,
                        "Activities": ", ".join(act_codes[:6]) + ("..." if len(act_codes) > 6 else ""),
                        "Critical After": sc["critical_count"],
                        "Avg Float": f'{sc["avg_float"]:.0f}d',
                    })

                if table_data:
                    st.dataframe(
                        pd.DataFrame(table_data),
                        use_container_width=True, hide_index=True, height=min(450, 35 * len(table_data) + 40),
                        column_config={
                            "Rank": st.column_config.NumberColumn(width="small"),
                            "Days Saved": st.column_config.NumberColumn(format="%d"),
                            "Score": st.column_config.ProgressColumn(min_value=0, max_value=100, format="%d"),
                        },
                    )

                # ── PER-SCENARIO DETAIL WITH ACTIVITY REGISTER ─────
                st.markdown(
                    '<div style="background:#18181b;color:white;padding:8px 14px;border-radius:8px;'
                    'font-weight:700;font-size:0.85rem;letter-spacing:0.05em;margin-top:16px">'
                    'SCENARIO DETAIL &amp; ACTIVITY CHANGE REGISTER</div>',
                    unsafe_allow_html=True,
                )

                grok_scenarios = {}
                if grok_data:
                    grok_scenarios = {gs.get("id"): gs for gs in grok_data.get("scenarios", [])}

                for i, sc in enumerate(scenarios[:10]):
                    days_color = "#059669" if sc["days_saved"] >= 30 else "#D97706" if sc["days_saved"] >= 10 else "#71717a"

                    # Feasibility badge from Grok
                    gs = grok_scenarios.get(sc["id"])
                    feas_badge = ""
                    if gs:
                        feas = gs.get("feasibility", "?")
                        feas_clr = {"high": "#059669", "medium": "#D97706", "low": "#DC2626"}.get(feas, "#71717a")
                        feas_badge = (
                            f' <span style="background:{feas_clr};color:white;padding:1px 8px;'
                            f'border-radius:10px;font-size:0.68rem;font-weight:600">'
                            f'FEASIBILITY: {feas.upper()}</span>'
                        )

                    header_text = (
                        f"**Scenario {i+1}** | "
                        f"-{sc['days_saved']}d | "
                        f"Finish: {sc['project_finish']} | "
                        f"Score: {sc['overall_score']:.0f}/100 | "
                        f"{sc['mutations_count']} changes"
                    )

                    with st.expander(header_text, expanded=(i == 0)):
                        # Scenario summary bar
                        st.markdown(
                            f'<div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap">'
                            f'<span style="background:{days_color};color:white;padding:3px 12px;'
                            f'border-radius:10px;font-size:0.78rem;font-weight:700">-{sc["days_saved"]} DAYS</span>'
                            f'<span style="background:#6366f1;color:white;padding:3px 10px;'
                            f'border-radius:10px;font-size:0.72rem">Cost: {sc["cost_score"]:.0f}/100</span>'
                            f'<span style="background:#8b5cf6;color:white;padding:3px 10px;'
                            f'border-radius:10px;font-size:0.72rem">Risk: {sc["risk_score"]:.0f}/100</span>'
                            f'{feas_badge}</div>',
                            unsafe_allow_html=True,
                        )

                        # ── Activity Change Register (the objective part) ──
                        mutations = sc.get("mutations_detail", [])
                        if mutations:
                            st.markdown("**Activity Change Register:**")
                            mut_rows = []
                            for m in mutations:
                                type_colors = {
                                    "compress": "#2563EB",
                                    "fast_track": "#7C3AED",
                                    "double_shift": "#DC2626",
                                    "lag_reduce": "#059669",
                                }
                                mut_rows.append({
                                    "Activity ID": m["activity_code"],
                                    "Activity Name": m["activity_name"][:40],
                                    "Strategy": m["type"].replace("_", " ").title(),
                                    "Before (d)": int(m["original_dur"]),
                                    "After (d)": int(m["new_dur"]),
                                    "Reduction": f'{int(m["original_dur"] - m["new_dur"])}d ({m["compression_pct"]}%)',
                                    "Cost Factor": f'{m["cost_factor"]:.2f}x',
                                })

                            st.dataframe(
                                pd.DataFrame(mut_rows),
                                use_container_width=True, hide_index=True,
                                height=min(350, 35 * len(mut_rows) + 40),
                            )

                            # Before/After duration chart
                            if len(mutations) >= 2:
                                _render_before_after_chart(mutations)

                        # ── Grok Objective Analysis ──
                        if gs:
                            st.markdown("---")
                            st.markdown("**Grok Feasibility Assessment:**")

                            # Structured analysis — not vague prose
                            analysis_text = gs.get("grok_analysis", "")
                            trade_offs = gs.get("trade_offs", "")
                            steps = gs.get("implementation_steps", [])

                            if analysis_text:
                                st.markdown(
                                    f'<div style="background:#fafafa;border:1px solid #e4e4e7;'
                                    f'border-radius:8px;padding:10px 14px;margin-bottom:8px;'
                                    f'font-size:0.84rem;color:#18181b">{analysis_text}</div>',
                                    unsafe_allow_html=True,
                                )

                            if trade_offs:
                                st.markdown(
                                    f'<div style="background:#FFFBEB;border:1px solid #FDE68A;'
                                    f'border-left:4px solid #F59E0B;border-radius:8px;'
                                    f'padding:8px 12px;font-size:0.82rem;color:#92400E">'
                                    f'<strong>Trade-offs:</strong> {trade_offs}</div>',
                                    unsafe_allow_html=True,
                                )

                            if steps:
                                st.markdown("**Implementation Steps:**")
                                for j, step in enumerate(steps, 1):
                                    st.markdown(f"{j}. {step}")

                # ── Grok Overall Recommendation (at bottom) ────────
                if grok_data:
                    rec = grok_data.get("recommendation", "")
                    insight = grok_data.get("overall_insight", "")
                    if rec or insight:
                        st.markdown(
                            '<div style="background:#18181b;color:white;padding:8px 14px;border-radius:8px;'
                            'font-weight:700;font-size:0.85rem;letter-spacing:0.05em;margin-top:16px">'
                            'GROK RECOMMENDATION</div>',
                            unsafe_allow_html=True,
                        )
                        if rec:
                            st.markdown(
                                f'<div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:8px;'
                                f'padding:12px;margin:8px 0;font-size:0.86rem;color:#18181b">{rec}</div>',
                                unsafe_allow_html=True,
                            )
                        if insight:
                            st.markdown(
                                f'<div style="background:#EFF6FF;border:1px solid #BFDBFE;border-radius:8px;'
                                f'padding:10px;font-size:0.82rem;color:#312e81">'
                                f'<strong>Strategic Insight:</strong> {insight}</div>',
                                unsafe_allow_html=True,
                            )

                # ── CRASHABLE ACTIVITIES QUICK-REFERENCE ───────────
                st.markdown(
                    '<div style="background:#18181b;color:white;padding:8px 14px;border-radius:8px;'
                    'font-weight:700;font-size:0.85rem;letter-spacing:0.05em;margin-top:16px">'
                    'CRASHABLE ACTIVITIES — COST-EFFECTIVENESS RANKING</div>',
                    unsafe_allow_html=True,
                )
                st.caption(
                    "Critical path activities ranked by crash cost-effectiveness. "
                    "These feed into the optioneering scenarios above."
                )

                with st.spinner("Identifying crash candidates..."):
                    crash_opts = get_crash_options(session, pid, max_crash_pct=0.30)

                if crash_opts:
                    # Summary
                    total_crash_days = sum(o.days_saved for o in crash_opts)
                    total_crash_cost = sum(o.total_crash_cost for o in crash_opts)
                    st.markdown(
                        f'<div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:8px;'
                        f'padding:10px;margin-bottom:10px;font-size:0.84rem;color:#166534">'
                        f'<strong>{len(crash_opts)}</strong> crashable activities on critical path | '
                        f'Max compression: <strong>{total_crash_days}d</strong> | '
                        f'Total cost: <strong>${total_crash_cost:,.0f}</strong></div>',
                        unsafe_allow_html=True,
                    )

                    crash_table = pd.DataFrame([{
                        "Activity ID": o.activity_code,
                        "Activity Name": o.activity_name[:35],
                        "Current (d)": o.current_duration,
                        "Crashed (d)": o.crashed_duration,
                        "Days Saved": o.days_saved,
                        "$/Day": f"${o.cost_per_day:,.0f}",
                        "Total Cost": f"${o.total_crash_cost:,.0f}",
                        "Successors": o.successors,
                    } for o in crash_opts])
                    st.dataframe(crash_table, use_container_width=True, hide_index=True,
                                 height=min(350, 35 * len(crash_table) + 40))
                else:
                    st.info("No crashable activities found (critical path activities need duration >= 5d).")

                # ── BOTTLENECK IDENTIFICATION ──────────────────────
                st.markdown(
                    '<div style="background:#18181b;color:white;padding:8px 14px;border-radius:8px;'
                    'font-weight:700;font-size:0.85rem;letter-spacing:0.05em;margin-top:16px">'
                    'SCHEDULE BOTTLENECKS — CONVERGENCE &amp; FAN-OUT RISK</div>',
                    unsafe_allow_html=True,
                )
                st.caption("Activities with highest downstream impact — delay here cascades the most.")

                bottlenecks = get_bottlenecks(session, pid, top_n=10)

                if bottlenecks:
                    bn_table = pd.DataFrame([{
                        "Activity ID": b["activity_code"],
                        "Activity Name": b["activity_name"][:35],
                        "Bottleneck Score": b["score"],
                        "Successors": b["fan_out"],
                        "Duration (d)": b.get("duration", ""),
                        "Float (d)": b["total_float"] if b["total_float"] is not None else "",
                        "Critical": "Yes" if b["is_critical"] else "",
                        "Risk": "HIGH" if b["score"] >= 35 else ("MEDIUM" if b["score"] >= 20 else "LOW"),
                    } for b in bottlenecks])
                    st.dataframe(bn_table, use_container_width=True, hide_index=True,
                                 height=min(350, 35 * len(bn_table) + 40))
                else:
                    st.info("No bottlenecks detected.")

    session.close()


# ── TIA Helper Functions ─────────────────────────────────────────────────

def _render_strategy_comparison(scenarios: list):
    """Render a grouped bar chart comparing top scenarios by strategy type."""
    import plotly.graph_objects as go

    # Aggregate mutation types per scenario
    chart_rows = []
    for sc in scenarios[:8]:
        type_days = {}
        for m in sc.get("mutations_detail", []):
            t = m["type"].replace("_", " ").title()
            saved = m["original_dur"] - m["new_dur"]
            type_days[t] = type_days.get(t, 0) + saved
        chart_rows.append({
            "scenario": f'S{scenarios.index(sc)+1}: -{sc["days_saved"]}d',
            **type_days,
        })

    if not chart_rows:
        return

    all_types = set()
    for r in chart_rows:
        all_types.update(k for k in r.keys() if k != "scenario")

    type_colors = {
        "Compress": "#2563EB", "Fast Track": "#7C3AED",
        "Double Shift": "#DC2626", "Lag Reduce": "#059669",
    }

    fig = go.Figure()
    for t in sorted(all_types):
        fig.add_trace(go.Bar(
            x=[r["scenario"] for r in chart_rows],
            y=[r.get(t, 0) for r in chart_rows],
            name=t,
            marker_color=type_colors.get(t, "#71717a"),
        ))

    fig.update_layout(
        barmode="stack",
        height=280,
        margin=dict(t=10, b=40, l=50, r=20),
        yaxis=dict(title="Days Compressed"),
        xaxis=dict(tickfont=dict(size=10)),
        plot_bgcolor="#FFFFFF",
        paper_bgcolor="#fafafa",
        legend=dict(orientation="h", y=1.1),
    )
    st.plotly_chart(fig, use_container_width=True)


def _render_before_after_chart(mutations: list):
    """Render a horizontal bar chart showing before/after durations."""
    import plotly.graph_objects as go

    # Limit to 12 activities max
    muts = mutations[:12]
    labels = [f'{m["activity_code"]}' for m in muts]
    before = [m["original_dur"] for m in muts]
    after = [m["new_dur"] for m in muts]

    fig = go.Figure()
    fig.add_trace(go.Bar(
        y=labels, x=before, name="Before",
        orientation="h", marker_color="#CBD5E1",
        text=[f'{int(b)}d' for b in before],
        textposition="inside", textfont=dict(size=10),
    ))
    fig.add_trace(go.Bar(
        y=labels, x=after, name="After",
        orientation="h", marker_color="#2563EB",
        text=[f'{int(a)}d' for a in after],
        textposition="inside", textfont=dict(color="white", size=10),
    ))

    fig.update_layout(
        barmode="group",
        height=max(200, len(muts) * 35),
        margin=dict(l=120, r=20, t=10, b=20),
        xaxis=dict(title="Duration (working days)"),
        plot_bgcolor="#FFFFFF",
        paper_bgcolor="#fafafa",
        legend=dict(orientation="h", y=1.08),
    )
    st.plotly_chart(fig, use_container_width=True)


def _render_tia_waterfall(tia_result: TIAOutput):
    """Render a waterfall chart showing delay impact buildup."""
    labels = ["Baseline"]
    values = [0]
    measures = ["absolute"]

    for step_name, delta, resp in tia_result.waterfall_steps:
        labels.append(step_name)
        values.append(delta)
        measures.append("relative")

    labels.append("Impacted")
    values.append(None)
    measures.append("total")

    fig = go.Figure(go.Waterfall(
        orientation="v",
        measure=measures,
        x=labels,
        y=values,
        connector={"line": {"color": "#a1a1aa", "width": 1}},
        textposition="outside",
        text=[str(v) if v is not None and v != 0 else "" for v in values],
        increasing={"marker": {"color": "#EF4444"}},
        decreasing={"marker": {"color": "#22C55E"}},
        totals={"marker": {"color": "#6366f1"}},
    ))

    fig.update_layout(
        height=380,
        margin=dict(t=30, b=60, l=50, r=20),
        yaxis_title="Working Days from Baseline Finish",
        showlegend=False,
        plot_bgcolor="white",
        xaxis=dict(tickangle=-35, tickfont=dict(size=10)),
    )

    # Legend annotation
    fig.add_annotation(
        x=0.98, y=0.98, xref="paper", yref="paper",
        text=(
            '<span style="color:#EF4444">&#9632;</span> Delay Impact  '
            '<span style="color:#22C55E">&#9632;</span> Recovery  '
            '<span style="color:#6366f1">&#9632;</span> Total'
        ),
        showarrow=False, font=dict(size=10),
        bgcolor="rgba(255,255,255,0.9)",
        bordercolor="#e4e4e7", borderwidth=1, borderpad=4,
        xanchor="right",
    )

    st.plotly_chart(fig, use_container_width=True)


def _build_full_report(tia_result: TIAOutput) -> str:
    """Build a complete TIA report as text for download."""
    lines = []
    lines.append("=" * 72)
    lines.append("TIME IMPACT ANALYSIS REPORT")
    lines.append("Per SCL Protocol, 2nd Edition (2017)")
    lines.append("=" * 72)
    lines.append("")
    lines.append(f"Baseline Programme Finish:  {tia_result.baseline_finish}")
    lines.append(f"Impacted Programme Finish:  {tia_result.impacted_finish}")
    lines.append(f"Total Extension:            {(tia_result.impacted_finish - tia_result.baseline_finish).days if tia_result.impacted_finish and tia_result.baseline_finish else 0} calendar days")
    lines.append("")
    lines.append(f"Extension of Time Entitled: {tia_result.net_eot} working days")
    lines.append(f"  Employer delays:          {tia_result.total_employer_delay} working days")
    lines.append(f"  Contractor delays:        {tia_result.total_contractor_delay} working days")
    lines.append(f"  Neutral delays:           {tia_result.total_neutral_delay} working days")
    lines.append("")
    lines.append("-" * 72)

    for i, di in enumerate(tia_result.delay_impacts, 1):
        lines.append("")
        lines.append(f"DELAY EVENT {i}")
        lines.append("-" * 40)
        # Convert markdown bold to plain text
        narrative = di.narrative.replace("**", "").replace("*", "")
        lines.append(narrative)
        lines.append("")

    lines.append("=" * 72)
    lines.append("END OF REPORT")
    lines.append("")
    lines.append("Notes:")
    lines.append("- Float is treated as a shared project resource (SCL Protocol s.10.6)")
    lines.append("- Concurrent delays handled per Malmaison approach")
    lines.append("- All durations in working days unless stated otherwise")

    return "\n".join(lines)


show()
