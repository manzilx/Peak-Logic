"""Application configuration and constants — Modern minimal theme."""

APP_NAME = "SchedulePro"
APP_ICON = ""
DB_PATH = "schedule.db"

# Dependency types
FS = "FS"
SS = "SS"
FF = "FF"
SF = "SF"
DEPENDENCY_TYPES = [FS, SS, FF, SF]

# Activity status
STATUS_NOT_STARTED = "Not Started"
STATUS_IN_PROGRESS = "In Progress"
STATUS_COMPLETE = "Complete"
ACTIVITY_STATUSES = [STATUS_NOT_STARTED, STATUS_IN_PROGRESS, STATUS_COMPLETE]

# Resource types
RESOURCE_LABOR = "Labor"
RESOURCE_MATERIAL = "Material"
RESOURCE_EQUIPMENT = "Equipment"
RESOURCE_TYPES = [RESOURCE_LABOR, RESOURCE_MATERIAL, RESOURCE_EQUIPMENT]

# ── Modern color palette ─────────────────────────────────────────────────

# Gantt bar colors
COLOR_CRITICAL = "#ef4444"
COLOR_NON_CRITICAL = "#6366f1"
COLOR_COMPLETE = "#22c55e"
COLOR_MILESTONE = "#18181b"
COLOR_BASELINE = "rgba(161, 161, 170, 0.30)"
COLOR_DELAY = "#f59e0b"
COLOR_TODAY_LINE = "#ef4444"

# UI chrome — zinc/slate neutral palette
COLOR_RIBBON_BG = "#18181b"
COLOR_RIBBON_ACTIVE = "#27272a"
COLOR_TOOLBAR_BG = "#18181b"
COLOR_SIDEBAR_BG = "#fafafa"
COLOR_HEADER_BG = "#18181b"
COLOR_HEADER_TEXT = "#fafafa"
COLOR_GRID_HEADER = "#27272a"
COLOR_GRID_ROW_ALT = "#fafafa"
COLOR_GRID_BORDER = "#e4e4e7"
COLOR_STATUS_BAR = "#18181b"

# Float thresholds (in working days)
FLOAT_WARNING = 5
FLOAT_CRITICAL = 0

# ── Master CSS — Ultra-modern minimal ────────────────────────────────────

CUSTOM_CSS = """
<style>
/* ── GLOBAL ──────────────────────────────────────────────── */
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap');

html, body, [class*="css"] {
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif !important;
    -webkit-font-smoothing: antialiased;
}

/* ── HIDE default Streamlit chrome ────────────────────────── */
#MainMenu {visibility: hidden;}
footer {visibility: hidden;}

/* ── SIDEBAR — clean light with subtle border ────────────── */
div[data-testid="stSidebar"] {
    background: #fafafa;
    border-right: 1px solid #e4e4e7;
}
div[data-testid="stSidebar"] * {
    color: #3f3f46 !important;
}
div[data-testid="stSidebar"] .stSelectbox label,
div[data-testid="stSidebar"] .stRadio label {
    color: #71717a !important;
    font-size: 0.7rem;
    text-transform: uppercase;
    letter-spacing: 0.8px;
    font-weight: 600;
}

/* ── RIBBON / TOP BAR ────────────────────────────────────── */
.ribbon-bar {
    background: #18181b;
    padding: 10px 20px;
    margin: 0 0 1.5rem 0;
    border-radius: 12px;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    pointer-events: none;
}
.ribbon-bar .app-title {
    color: #fafafa;
    font-size: 1.05rem;
    font-weight: 700;
    letter-spacing: -0.3px;
    margin-right: 20px;
    display: flex;
    align-items: center;
    gap: 10px;
}
.ribbon-bar .app-title .icon {
    font-size: 1.2rem;
    opacity: 0.7;
}

/* ── STATUS BAR (bottom) ─────────────────────────────────── */
.status-bar {
    background: #18181b;
    color: #a1a1aa;
    padding: 8px 20px;
    font-size: 0.7rem;
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-radius: 12px;
    margin-top: 2rem;
    pointer-events: none;
    font-weight: 500;
}
.status-bar .status-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0 12px;
    border-right: 1px solid rgba(255,255,255,0.08);
}
.status-bar .status-item:last-child { border-right: none; }
.status-critical { color: #fca5a5; font-weight: 600; }
.status-ok { color: #86efac; }

/* ── SECTION HEADERS — subtle, modern ────────────────────── */
.section-header {
    background: #18181b;
    color: #fafafa;
    padding: 8px 16px;
    font-size: 0.72rem;
    font-weight: 600;
    letter-spacing: 0.6px;
    border-radius: 8px;
    margin: 12px 0 8px 0;
    text-transform: uppercase;
}

/* ── KPI METRIC CARDS — elevated glass ───────────────────── */
.kpi-card {
    background: #ffffff;
    border: 1px solid #e4e4e7;
    border-left: 3px solid #6366f1;
    border-radius: 10px;
    padding: 16px 20px;
    text-align: center;
    box-shadow: 0 1px 3px rgba(0,0,0,0.04), 0 1px 2px rgba(0,0,0,0.02);
    transition: box-shadow 0.2s, transform 0.2s;
}
.kpi-card:hover {
    box-shadow: 0 4px 12px rgba(0,0,0,0.06);
    transform: translateY(-1px);
}
.kpi-card.critical { border-left-color: #ef4444; }
.kpi-card.success  { border-left-color: #22c55e; }
.kpi-card.warning  { border-left-color: #f59e0b; }
.kpi-card .kpi-value {
    font-size: 1.75rem;
    font-weight: 800;
    color: #18181b;
    line-height: 1.1;
    letter-spacing: -0.5px;
}
.kpi-card .kpi-label {
    font-size: 0.68rem;
    color: #a1a1aa;
    text-transform: uppercase;
    letter-spacing: 0.8px;
    margin-top: 4px;
    font-weight: 600;
}

/* ── DATA GRID — clean modern table ──────────────────────── */
div[data-testid="stDataFrame"] table {
    font-size: 0.78rem !important;
}
div[data-testid="stDataFrame"] th {
    background: #18181b !important;
    color: #fafafa !important;
    font-weight: 600 !important;
    font-size: 0.7rem !important;
    padding: 8px 10px !important;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    border: none !important;
    border-bottom: 2px solid #27272a !important;
}
div[data-testid="stDataFrame"] td {
    padding: 6px 10px !important;
    border: none !important;
    border-bottom: 1px solid #f4f4f5 !important;
    font-size: 0.78rem !important;
    color: #3f3f46;
}
div[data-testid="stDataFrame"] tr:hover td {
    background: #f4f4f5 !important;
}

/* ── STREAMLIT METRIC overrides ──────────────────────────── */
div[data-testid="stMetric"] {
    background: #ffffff;
    border: 1px solid #e4e4e7;
    border-radius: 10px;
    padding: 14px 18px;
    box-shadow: 0 1px 3px rgba(0,0,0,0.04);
}
div[data-testid="stMetric"] label {
    font-size: 0.68rem !important;
    text-transform: uppercase;
    letter-spacing: 0.7px;
    color: #a1a1aa !important;
    font-weight: 600 !important;
}
div[data-testid="stMetric"] [data-testid="stMetricValue"] {
    font-size: 1.4rem !important;
    font-weight: 700 !important;
    color: #18181b !important;
    letter-spacing: -0.3px;
}

/* ── TABS — pill style ───────────────────────────────────── */
div[data-testid="stTabs"] button {
    font-size: 0.76rem !important;
    font-weight: 600 !important;
    text-transform: uppercase !important;
    letter-spacing: 0.5px !important;
    padding: 8px 20px !important;
    color: #71717a !important;
    border-bottom: 2px solid transparent !important;
    border-radius: 0 !important;
    transition: all 0.2s !important;
}
div[data-testid="stTabs"] button:hover {
    color: #18181b !important;
    background: transparent !important;
}
div[data-testid="stTabs"] button[aria-selected="true"] {
    color: #18181b !important;
    border-bottom: 2px solid #6366f1 !important;
    background: transparent !important;
}

/* ── BUTTONS — modern rounded ────────────────────────────── */
.stButton > button {
    font-size: 0.76rem !important;
    font-weight: 600 !important;
    border-radius: 8px !important;
    text-transform: uppercase;
    letter-spacing: 0.4px;
    padding: 8px 20px !important;
    transition: all 0.2s !important;
    box-shadow: 0 1px 2px rgba(0,0,0,0.05);
}
.stButton > button[kind="primary"] {
    background: #6366f1 !important;
    border: 1px solid #6366f1 !important;
    color: white !important;
}
.stButton > button[kind="primary"]:hover {
    background: #4f46e5 !important;
    border-color: #4f46e5 !important;
    box-shadow: 0 4px 12px rgba(99,102,241,0.3) !important;
    transform: translateY(-1px);
}
.stButton > button[kind="secondary"] {
    background: #ffffff !important;
    border: 1px solid #e4e4e7 !important;
    color: #3f3f46 !important;
}
.stButton > button[kind="secondary"]:hover {
    background: #f4f4f5 !important;
    border-color: #d4d4d8 !important;
}

/* ── EXPANDER — clean card style ─────────────────────────── */
div[data-testid="stExpander"] {
    border: 1px solid #e4e4e7 !important;
    border-radius: 10px !important;
    margin-bottom: 6px !important;
    overflow: hidden;
    box-shadow: 0 1px 2px rgba(0,0,0,0.03);
}
div[data-testid="stExpander"] summary {
    font-size: 0.82rem !important;
    font-weight: 500 !important;
    padding: 10px 16px !important;
    background: #ffffff;
    transition: background 0.15s;
}
div[data-testid="stExpander"] summary:hover {
    background: #f4f4f5;
}

/* ── FORMS ────────────────────────────────────────────────── */
div[data-testid="stForm"] {
    border: 1px solid #e4e4e7;
    background: #ffffff;
    padding: 16px;
    border-radius: 10px;
    box-shadow: 0 1px 3px rgba(0,0,0,0.04);
}

/* ── INPUTS — clean labels ───────────────────────────────── */
.stSelectbox label, .stTextInput label, .stNumberInput label,
.stDateInput label, .stTextArea label {
    font-size: 0.7rem !important;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: #71717a !important;
    font-weight: 600 !important;
}

/* ── INPUT fields — rounded ──────────────────────────────── */
.stSelectbox > div > div,
.stTextInput > div > div > input,
.stNumberInput > div > div > input,
.stDateInput > div > div > input {
    border-radius: 8px !important;
    border-color: #e4e4e7 !important;
}

/* ── PLOTLY chart container ──────────────────────────────── */
.stPlotlyChart {
    border: 1px solid #e4e4e7;
    border-radius: 12px;
    overflow: hidden;
    box-shadow: 0 1px 3px rgba(0,0,0,0.04);
}

/* ── CHAT INPUT ──────────────────────────────────────────── */
div[data-testid="stChatInput"] > div {
    border-radius: 12px !important;
    border-color: #e4e4e7 !important;
}

/* ── Gantt legend ────────────────────────────────────────── */
.gantt-legend {
    display: flex;
    gap: 18px;
    padding: 8px 16px;
    background: #ffffff;
    border: 1px solid #e4e4e7;
    border-radius: 10px;
    font-size: 0.72rem;
    margin-bottom: 8px;
    color: #71717a;
    font-weight: 500;
}
.gantt-legend-item {
    display: flex;
    align-items: center;
    gap: 6px;
}
.gantt-legend-swatch {
    width: 14px;
    height: 8px;
    border-radius: 4px;
    display: inline-block;
}

/* ── Sidebar project-tree nodes ──────────────────────────── */
.project-node {
    padding: 8px 12px;
    margin: 2px 0;
    border-radius: 8px;
    font-size: 0.8rem;
    cursor: pointer;
    transition: background 0.15s;
}
.project-node:hover { background: #f4f4f5; }
.project-node.active {
    background: #ede9fe;
    border-left: 3px solid #6366f1;
}

/* ── Layout spacing ──────────────────────────────────────── */
.main .block-container {
    padding-bottom: 40px !important;
    padding-top: 1rem !important;
}

/* ── Alert boxes ─────────────────────────────────────────── */
div[data-testid="stAlert"] {
    font-size: 0.82rem;
    border-radius: 10px;
}

/* ── Dividers ────────────────────────────────────────────── */
hr {
    border: none;
    border-top: 1px solid #e4e4e7;
    margin: 1.5rem 0;
}

/* ── Slider ──────────────────────────────────────────────── */
div[data-testid="stSlider"] label {
    font-size: 0.7rem !important;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: #71717a !important;
    font-weight: 600 !important;
}

/* ── Multiselect ─────────────────────────────────────────── */
.stMultiSelect label {
    font-size: 0.7rem !important;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: #71717a !important;
    font-weight: 600 !important;
}

</style>
"""

# ── HTML component builders ──────────────────────────────────────────────

def ribbon_html(project_name: str = "") -> str:
    """Top bar — minimal branding."""
    return f"""
    <div class="ribbon-bar">
        <div class="app-title">
            <span class="icon">&#9878;</span> SchedulePro
        </div>
        {f'<div style="margin-left:auto; color:#a1a1aa; font-size:0.76rem; font-weight:500;">Project: <strong style="color:#fafafa">{project_name}</strong></div>' if project_name else ''}
    </div>
    """


def status_bar_html(
    activities: int = 0,
    critical: int = 0,
    complete_pct: float = 0,
    project_finish: str = "",
    data_date: str = "",
) -> str:
    """Bottom status bar."""
    crit_class = "status-critical" if critical > 0 else "status-ok"
    return f"""
    <div class="status-bar">
        <div>
            <span class="status-item">Activities: <strong>{activities}</strong></span>
            <span class="status-item {crit_class}">Critical: <strong>{critical}</strong></span>
            <span class="status-item">Complete: <strong>{complete_pct:.1f}%</strong></span>
        </div>
        <div>
            <span class="status-item">Finish: <strong>{project_finish}</strong></span>
            <span class="status-item">Data Date: <strong>{data_date}</strong></span>
            <span class="status-item" style="color:#86efac">SchedulePro v2.0</span>
        </div>
    </div>
    """


def section_header(text: str) -> str:
    """Modern section header."""
    return f'<div class="section-header">{text}</div>'


def kpi_card(value, label: str, style: str = "") -> str:
    """Single KPI metric card."""
    return f"""
    <div class="kpi-card {style}">
        <div class="kpi-value">{value}</div>
        <div class="kpi-label">{label}</div>
    </div>
    """


def gantt_legend_html() -> str:
    """Gantt chart color legend bar."""
    return """
    <div class="gantt-legend">
        <div class="gantt-legend-item"><span class="gantt-legend-swatch" style="background:#ef4444"></span> Critical</div>
        <div class="gantt-legend-item"><span class="gantt-legend-swatch" style="background:#6366f1"></span> Non-Critical</div>
        <div class="gantt-legend-item"><span class="gantt-legend-swatch" style="background:#22c55e"></span> Complete</div>
        <div class="gantt-legend-item"><span class="gantt-legend-swatch" style="background:#18181b"></span> Milestone</div>
        <div class="gantt-legend-item"><span class="gantt-legend-swatch" style="background:rgba(161,161,170,0.4)"></span> Baseline</div>
        <div class="gantt-legend-item"><span class="gantt-legend-swatch" style="background:#ef4444; height:2px;"></span> Today</div>
    </div>
    """
