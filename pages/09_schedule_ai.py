"""Conversational Schedule AI — Ask anything about your project schedule.

Powered by:
  - ChromaDB vector search over all activities
  - Voyage AI embeddings + reranker for precision retrieval
  - Grok LLM for EPC-domain reasoning
  - Live CPM simulation for what-if scenarios
"""

import streamlit as st
from db.database import init_db, get_session
from db.models import Activity, Project, WBSNode
from config import CUSTOM_CSS

init_db()
st.markdown(CUSTOM_CSS, unsafe_allow_html=True)

# ── Check project ────────────────────────────────────────────────────────
pid = st.session_state.get("selected_project_id")
if not pid:
    st.warning("Select a project from the sidebar first.")
    st.stop()

session = get_session()
project = session.get(Project, pid)
if not project:
    st.error("Project not found.")
    session.close()
    st.stop()

total_acts = (
    session.query(Activity)
    .join(Activity.wbs_node)
    .filter(WBSNode.project_id == pid)
    .count()
)

# ── Check AI availability ────────────────────────────────────────────────
import os

def _load_env_key(key_name: str) -> str:
    val = os.environ.get(key_name, "")
    if val:
        return val
    env_path = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"
    )
    if os.path.exists(env_path):
        with open(env_path) as f:
            for line in f:
                line = line.strip()
                if line.startswith(f"{key_name}="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""

_grok_available = bool(_load_env_key("XAI_API_KEY"))
_voyage_available = bool(_load_env_key("VOYAGE_API_KEY"))

# ── Header ───────────────────────────────────────────────────────────────
st.markdown(f"""
<div style="background:#18181b; border-radius:12px; padding:22px 28px; margin-bottom:20px; color:white;">
    <div style="display:flex; align-items:center; gap:14px;">
        <div style="font-size:1.6rem; opacity:0.8;">&#9878;</div>
        <div>
            <h2 style="margin:0; color:#fafafa; font-size:1.25rem; font-weight:700; letter-spacing:-0.3px;">
                Schedule AI Assistant</h2>
            <p style="margin:3px 0 0 0; color:#a1a1aa; font-size:0.82rem; font-weight:400;">
                {project.name} &middot; {total_acts:,} activities &middot; Ask anything about your schedule
            </p>
        </div>
    </div>
    <div style="display:flex; gap:6px; margin-top:14px;">
        {'<span style="background:#22c55e;color:white;padding:2px 10px;border-radius:20px;font-size:0.65rem;font-weight:600;letter-spacing:0.3px">GROK LLM</span>' if _grok_available else '<span style="background:#52525b;color:#a1a1aa;padding:2px 10px;border-radius:20px;font-size:0.65rem;font-weight:600;letter-spacing:0.3px">GROK OFFLINE</span>'}
        {'<span style="background:#6366f1;color:white;padding:2px 10px;border-radius:20px;font-size:0.65rem;font-weight:600;letter-spacing:0.3px">VOYAGE AI</span>' if _voyage_available else ''}
        <span style="background:#f59e0b;color:white;padding:2px 10px;border-radius:20px;font-size:0.65rem;font-weight:600;letter-spacing:0.3px">CHROMADB</span>
        <span style="background:#8b5cf6;color:white;padding:2px 10px;border-radius:20px;font-size:0.65rem;font-weight:600;letter-spacing:0.3px">LIVE CPM</span>
    </div>
</div>
""", unsafe_allow_html=True)

if not _grok_available:
    st.error("⚠️ XAI_API_KEY not configured. Set it in `.env` to enable Schedule AI.")
    session.close()
    st.stop()

# ── Suggested questions ──────────────────────────────────────────────────
st.markdown(
    '<div style="font-size:0.68rem;color:#a1a1aa;text-transform:uppercase;'
    'letter-spacing:0.8px;font-weight:600;margin-bottom:8px;">Quick Questions</div>',
    unsafe_allow_html=True,
)

suggestions = [
    "What's driving the project finish date?",
    "Show me the top 10 risks on the critical path",
    "Which activities have negative float?",
    "What are the longest duration activities?",
    "Summarize the overall schedule health",
]

# Show as clickable buttons in a row
q_cols = st.columns(len(suggestions))
for i, q in enumerate(suggestions):
    with q_cols[i]:
        if st.button(q, key=f"suggest_{i}", use_container_width=True):
            st.session_state["_chat_prefill"] = q

st.markdown("---")

# ── Chat History ─────────────────────────────────────────────────────────
if "schedule_chat_history" not in st.session_state:
    st.session_state["schedule_chat_history"] = []

if "schedule_chat_display" not in st.session_state:
    st.session_state["schedule_chat_display"] = []

# Display chat history
for msg in st.session_state["schedule_chat_display"]:
    with st.chat_message(msg["role"], avatar="🤖" if msg["role"] == "assistant" else "👤"):
        st.markdown(msg["content"])
        if msg.get("context_used"):
            with st.expander("📊 Context Retrieved", expanded=False):
                for ctx in msg["context_used"]:
                    st.markdown(f"- {ctx}")
        if msg.get("activities_referenced"):
            with st.expander("🔗 Activities Referenced", expanded=False):
                st.code(", ".join(msg["activities_referenced"]))

# ── Chat Input ───────────────────────────────────────────────────────────
# Handle prefilled question from quick buttons
prefill = st.session_state.pop("_chat_prefill", None)

user_input = st.chat_input("Ask about your schedule... (e.g., 'What if steel delivery slips 2 weeks?')")

# Use prefill if no direct input
query = prefill or user_input

if query:
    # Display user message
    with st.chat_message("user", avatar="👤"):
        st.markdown(query)

    # Add to display
    st.session_state["schedule_chat_display"].append({
        "role": "user",
        "content": query,
    })

    # Process with AI
    with st.chat_message("assistant", avatar="🤖"):
        with st.spinner("Analyzing schedule..."):
            import time
            t0 = time.time()

            try:
                from engine.schedule_chat import schedule_chat

                # Build API chat history (role/content only)
                api_history = []
                for msg in st.session_state["schedule_chat_history"][-6:]:
                    api_history.append({
                        "role": msg["role"],
                        "content": msg["content"],
                    })

                result = schedule_chat(
                    session=session,
                    project_id=pid,
                    user_message=query,
                    chat_history=api_history,
                )

                elapsed = time.time() - t0
                response = result["response"]
                context_used = result.get("context_used", [])
                activities_ref = result.get("activities_referenced", [])

                # Display response
                st.markdown(response)

                # Metadata
                meta_cols = st.columns([3, 1])
                with meta_cols[1]:
                    st.caption(f"⏱️ {elapsed:.1f}s")

                if context_used:
                    with st.expander("📊 Context Retrieved", expanded=False):
                        for ctx in context_used:
                            st.markdown(f"- {ctx}")

                if activities_ref:
                    with st.expander("🔗 Activities Referenced", expanded=False):
                        st.code(", ".join(activities_ref))

                # Save to history
                st.session_state["schedule_chat_history"].append({
                    "role": "user",
                    "content": query,
                })
                st.session_state["schedule_chat_history"].append({
                    "role": "assistant",
                    "content": response,
                })

                # Save to display
                st.session_state["schedule_chat_display"].append({
                    "role": "assistant",
                    "content": response,
                    "context_used": context_used,
                    "activities_referenced": activities_ref,
                })

            except Exception as e:
                st.error(f"Error: {e}")
                import traceback
                with st.expander("Debug"):
                    st.code(traceback.format_exc())

# ── Sidebar controls ─────────────────────────────────────────────────────
with st.sidebar:
    st.markdown("---")
    st.markdown(
        '<div style="font-size:0.68rem;text-transform:uppercase;letter-spacing:0.8px;'
        'color:#a1a1aa;font-weight:600;margin-bottom:6px;">Chat Controls</div>',
        unsafe_allow_html=True,
    )

    if st.button("🗑️ Clear Chat", use_container_width=True):
        st.session_state["schedule_chat_history"] = []
        st.session_state["schedule_chat_display"] = []
        st.rerun()

    msg_count = len(st.session_state.get("schedule_chat_display", []))
    st.caption(f"Messages: {msg_count}")

    st.markdown("---")
    st.markdown(
        '<div style="font-size:0.68rem;text-transform:uppercase;letter-spacing:0.8px;'
        'color:#a1a1aa;font-weight:600;margin-bottom:6px;">Capabilities</div>',
        unsafe_allow_html=True,
    )
    st.markdown("""
    <div style="font-size:0.75rem; color:#71717a; line-height:1.8;">
    Critical path analysis<br>
    Float & risk queries<br>
    Activity search (semantic)<br>
    What-if simulation<br>
    Delay event context<br>
    Schedule optimization<br>
    Multi-turn conversation
    </div>
    """, unsafe_allow_html=True)

session.close()
