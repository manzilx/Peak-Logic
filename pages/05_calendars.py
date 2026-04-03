"""Calendars — Calendar management and exceptions."""

import streamlit as st
import pandas as pd

from db.database import get_session, init_db
from db.models import Calendar, CalendarException, Project
from utils.date_utils import get_work_day_set
from config import CUSTOM_CSS, section_header

DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
DAY_FULL = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]


def show():
    st.markdown(CUSTOM_CSS, unsafe_allow_html=True)

    init_db()
    session = get_session()

    pid = st.session_state.get("selected_project_id")
    if not pid:
        st.info("Select a project from the sidebar.")
        session.close()
        return

    st.markdown(section_header("Calendar Management"), unsafe_allow_html=True)

    tab1, tab2 = st.tabs(["CALENDARS", "NEW CALENDAR"])

    with tab1:
        calendars = session.query(Calendar).filter(Calendar.project_id == pid).all()

        if calendars:
            for cal in calendars:
                work_days = get_work_day_set(cal.work_days)
                day_str = ", ".join(DAY_NAMES[d] for d in sorted(work_days))
                tag = " (Default)" if cal.is_default else ""

                with st.expander(f"**{cal.name}**{tag}  —  {day_str}  |  {cal.hours_per_day}h/day"):
                    exceptions = session.query(CalendarException).filter(
                        CalendarException.calendar_id == cal.id
                    ).order_by(CalendarException.date).all()

                    if exceptions:
                        df = pd.DataFrame([{
                            "Date": str(e.date),
                            "Type": "Working" if e.is_working else "Non-Working",
                            "Description": e.description,
                        } for e in exceptions])
                        st.dataframe(df, use_container_width=True, hide_index=True)

                    with st.form(f"exc_{cal.id}"):
                        c1, c2, c3 = st.columns(3)
                        exc_date = c1.date_input("Date", key=f"ed_{cal.id}")
                        exc_working = c2.checkbox("Working Day", key=f"ew_{cal.id}")
                        exc_desc = c3.text_input("Description", key=f"edsc_{cal.id}")
                        if st.form_submit_button("Add Exception"):
                            new_exc = CalendarException(
                                calendar_id=cal.id, date=exc_date,
                                is_working=exc_working, description=exc_desc,
                            )
                            session.add(new_exc)
                            session.commit()
                            st.success(f"Added: {exc_date}")
                            st.rerun()
        else:
            st.info("No calendars defined.")

    with tab2:
        with st.form("add_calendar"):
            c1, c2, c3 = st.columns([3, 1, 1])
            name = c1.text_input("Calendar Name")
            hours = c2.number_input("Hours/Day", value=8.0, step=0.5)
            is_default = c3.checkbox("Default")

            st.write("**Work Days:**")
            cols = st.columns(7)
            day_checks = []
            for i, col in enumerate(cols):
                checked = col.checkbox(DAY_NAMES[i], value=(i < 5), key=f"d_{i}")
                day_checks.append(checked)

            if st.form_submit_button("Create Calendar", type="primary"):
                if name:
                    bitmask = sum(1 << i for i, c in enumerate(day_checks) if c)
                    if is_default:
                        for c in session.query(Calendar).filter(Calendar.project_id == pid).all():
                            c.is_default = False
                    cal = Calendar(project_id=pid, name=name, work_days=bitmask, hours_per_day=hours, is_default=is_default)
                    session.add(cal)
                    session.commit()
                    st.success(f"Created: {name}")
                    st.rerun()
                else:
                    st.warning("Enter a name.")

    session.close()


show()
