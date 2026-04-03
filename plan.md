# SchedulePro v2.0 — Project Plan

AI-powered EPC construction schedule management platform with CPM engine, Time Impact Analysis, generative optioneering, and conversational schedule AI.

---

## 1. Tech Stack

| Layer | Technology | Version |
|-------|-----------|---------|
| Runtime | Python | 3.14 |
| Web Framework | Streamlit | 1.30+ |
| ORM | SQLAlchemy | 2.0+ |
| Database | SQLite (WAL mode) | 3.x |
| Graph Engine | NetworkX | 3.2+ |
| Charts | Plotly | 5.18+ |
| Data | Pandas, NumPy | 2.1+, 1.24+ |
| LLM | xAI Grok (3-fast, 4.1) | OpenAI-compatible |
| Embeddings | Voyage AI (voyage-3-lite) | 0.3+ |
| Vector DB | ChromaDB | 1.0+ |
| XER Parser | xerparser | 0.11+ |
| Excel I/O | openpyxl, xlsxwriter | 3.1+, 3.1+ |
| PDF I/O | pdfplumber, fpdf2 | 0.10+, 2.7+ |

**Environment Variables:**
- `XAI_API_KEY` — Grok LLM access (optional without AI features)
- `VOYAGE_API_KEY` — Voyage embeddings (optional without AI delay matching)

---

## 2. Architecture

```
app.py                          # Navigation, sidebar, project selector
config.py                       # Theme (zinc/indigo), CSS, color constants
.streamlit/config.toml          # Streamlit theme overrides

db/
  database.py                   # Engine, session factory, WAL pragma, cache versioning
  models.py                     # 12 SQLAlchemy models (see Data Models below)

engine/
  cpm.py                        # Critical Path Method — forward/backward pass, float
  cpm_inmemory.py               # Lightweight in-memory CPM for TIA/optioneering
  tia.py                        # Time Impact Analysis (SCL Protocol 2nd Ed.)
  optioneering.py               # Generative schedule optimization (ALICE-style)
  optimizer.py                  # What-if scenarios, crash analysis
  resource_leveling.py          # Priority-based resource leveling
  monte_carlo.py                # Schedule risk simulation (P50/P80/P95)
  delay_matcher.py              # Heuristic delay-to-activity scoring
  embeddings.py                 # Voyage AI + ChromaDB vector store
  llm_analyzer.py               # Grok RAG pipeline for delay analysis
  schedule_chat.py              # Conversational schedule AI
  narrative.py                  # AI narrative report generation
  predictive.py                 # Predictive risk scoring
  scheduler.py                  # Calendar-aware date utilities
  demo_project.py               # Test project generator

pages/
  01_dashboard.py               # KPI overview, status breakdown, bottlenecks
  02_wbs.py                     # WBS tree editor with activity counts
  03_gantt.py                   # MS Project-style Gantt with embedded grid
  04_resources.py               # Resource management, loading histogram
  05_calendars.py               # Calendar & exception management
  06_import.py                  # XER/Excel/PDF import, project management
  07_reports.py                 # Baseline management, Excel/PDF export
  08_delay_analysis.py          # TIA (Tab 1) + Optimizer (Tab 2)
  09_schedule_ai.py             # Chat interface for schedule Q&A

charts/
  gantt_chart.py                # Plotly Gantt with annotation-based grid

importers/
  xer_importer.py               # Primavera P6 XER parser
  excel_importer.py             # Excel schedule import
  pdf_importer.py               # PDF table extraction
  csv_resource_importer.py      # CSV resource bulk import

exporters/
  excel_exporter.py             # Excel with in-cell Gantt bars
  pdf_exporter.py               # PDF schedule report
  snapshot_exporter.py          # Baseline snapshot export

utils/
  date_utils.py                 # Working day math (bitmask calendars)
  formatting.py                 # Display formatting helpers
```

---

## 3. Data Models

### Entity Relationship

```
Project
  |-- Calendar --> CalendarException
  |-- WBSNode (recursive parent/child)
  |     |-- Activity
  |           |-- Dependency (predecessor/successor)
  |           |-- ResourceAssignment
  |-- Resource
  |-- Baseline --> BaselineActivity
  |-- DelayEvent --> DelayEventActivity --> Activity
```

### Model Detail

| Model | Key Fields | Notes |
|-------|-----------|-------|
| **Project** | name, start_date, finish_date, data_date, status | Root entity, cascade deletes |
| **Calendar** | work_days (bitmask), hours_per_day, is_default | Mon=1, Tue=2, Wed=4... |
| **CalendarException** | date, is_working, description | Holidays, makeup days |
| **WBSNode** | parent_id, code, name, sort_order | Recursive hierarchy |
| **Activity** | activity_code, duration, planned/early/late dates, total_float, is_critical | Core scheduling unit |
| **Dependency** | predecessor_id, successor_id, type (FS/SS/FF/SF), lag | All P6 types supported |
| **Resource** | name, type (Labor/Material/Equipment), max_units, cost_per_hour | Three resource types |
| **ResourceAssignment** | activity_id, resource_id, units, cost | Unique per activity+resource |
| **Baseline** | name, created_at | Schedule snapshot |
| **BaselineActivity** | planned_start, planned_finish, duration, total_float, is_critical | Per-activity baseline state |
| **DelayEvent** | delay_type, responsibility, category, start_date, duration_days, status | SCL Protocol classifications |
| **DelayEventActivity** | delay_event_id, activity_id | Junction table |

### Primavera P6 Compatibility
- Dependency types: FS, SS, FF, SF with lag (positive/negative)
- Constraint types: ASAP, ALAP, SNET, SNLT, FNET, FNLT, MSO, MFO
- Activity types: Task, Milestone, LOE, Summary
- Status: Not Started, In Progress, Complete
- Resource types: Labor, Material, Equipment

---

## 4. Engine Modules

### 4.1 CPM Engine (`cpm.py` + `cpm_inmemory.py`)
- Forward pass, backward pass, float calculation
- All 4 dependency types with lag support
- Cycle detection via NetworkX topological sort
- In-memory variant for fast repeated calculations (TIA, optioneering)
- ~100ms for 2,600 activities

### 4.2 Time Impact Analysis (`tia.py`)
- SCL Protocol 2nd Edition (2017) implementation
- Impacted As-Planned methodology
- Chronological delay insertion with CPM re-run after each
- Incremental impact measurement on project completion
- EOT allocation by responsibility (Employer/Contractor/Neutral)
- Malmaison concurrent delay handling
- Outputs: per-delay impact, cumulative waterfall, EOT entitlement

### 4.3 Generative Optioneering (`optioneering.py`)
- Auto-generates hundreds of schedule mutations on critical path
- Mutation strategies: compression (10-40%), fast-tracking (FS to SS), double-shift, lag reduction, random combos
- Batched in-memory CPM evaluation (~400 scenarios/min)
- Ranks by weighted score: schedule savings, cost impact, risk
- Grok analysis on top 5 scenarios: feasibility, trade-offs, implementation steps

### 4.4 What-If & Crash Analysis (`optimizer.py`)
- Single activity delay impact simulation
- Multi-activity duration change scenarios
- Crash cost-effectiveness ranking of critical path activities
- Before/after comparison with cascading impact report

### 4.5 Resource Leveling (`resource_leveling.py`)
- Serial priority-based algorithm (walk timeline day-by-day)
- Detects overallocations across concurrent activities
- Delays non-critical activities to consume float
- Daily resource loading calculation

### 4.6 Monte Carlo Simulation (`monte_carlo.py`)
- N iterations with randomized durations (triangular/PERT)
- Project finish probability distribution (P50, P80, P95)
- Per-activity criticality index
- Sensitivity analysis (tornado chart data)

### 4.7 AI Delay Matching (`delay_matcher.py` + `embeddings.py` + `llm_analyzer.py`)
- **Phase 1 — Heuristic scoring**: text similarity, category keywords, date overlap, criticality, WBS context, dependency fan-in
- **Phase 2 — Semantic retrieval**: Voyage-3-lite embeddings in ChromaDB, voyage-rerank-2-lite reranker
- **Phase 3 — LLM reasoning**: Grok analyzes top candidates with EPC domain expertise
- Returns: ranked activities with confidence scores, impact type (direct/cascade/indirect), reasoning, severity, mitigation

### 4.8 Schedule AI Chat (`schedule_chat.py`)
- Natural language Q&A powered by Grok 4.1
- Intent detection: critical path, risks, what-if, activity lookup
- Context builder: auto-gathers relevant schedule data
- ChromaDB semantic search over all activities
- Live what-if simulation via in-memory CPM

### 4.9 Narrative Generation (`narrative.py`)
- Template-based mode (no API key needed)
- LLM-enhanced mode with context-aware insights
- Executive summary: health score, grade, risks, recommendations

### 4.10 Predictive Intelligence (`predictive.py`)
- Activity-level delay risk scoring
- Project-level risk rating (HIGH/MEDIUM/LOW)
- Feature importance analysis
- Prescriptive actions for high-risk items

---

## 5. Pages & Features

### 5.1 Dashboard (`01_dashboard.py`)
- 6 KPI cards: activities, critical path, complete, in progress, delayed, progress %
- Status breakdown donut chart
- Float distribution histogram
- Top bottleneck activities with score

### 5.2 WBS Tree (`02_wbs.py`)
- Hierarchical tree with expand/collapse navigation
- Activity count per node (single aggregated query)
- Click-to-select with activity detail table

### 5.3 Gantt Chart (`03_gantt.py`)
- MS Project-style split view: data grid (left) + bars (right)
- Annotation-based grid: ID, NAME, START, FINISH, DUR, %, TF
- Plotly shapes for bars (handles 1000+ activities)
- Filters: WBS, baseline overlay, critical only, today line, compact mode
- 900px scroll container, 26px compact / 34px normal row height
- Cached WBS tree, activities, and chart figure

### 5.4 Resources (`04_resources.py`)
- Resource CRUD with type classification
- Activity assignment management
- Resource loading histogram
- Overallocation detection

### 5.5 Calendars (`05_calendars.py`)
- Calendar management with work-day bitmask editor
- Exception management (holidays, working weekends)
- Assignment to activities and resources

### 5.6 Import (`06_import.py`)
- Existing project table with aggregated counts
- XER import (Primavera P6 native format)
- Excel import with auto-column detection
- PDF import via table extraction
- New project creation, demo project loader
- CSV resource bulk import
- Auto-CPM after import

### 5.7 Reports (`07_reports.py`)
- Baseline snapshot creation and listing
- Baseline comparison (variance analysis)
- Excel export with in-cell Gantt bars
- PDF report generation

### 5.8 Delay Analysis (`08_delay_analysis.py`)

**Tab 1 — TIME IMPACT (EOT):**
- Delay Event Register: create, edit, approve/reject delay events
- AI activity suggestion: Voyage embeddings + Grok reasoning
- TIA runner: SCL Protocol analysis with CPM re-run per delay
- EOT Summary: net entitlement, responsibility breakdown
- Waterfall chart: delay impact buildup
- Per-delay breakdown table with narrative reports
- Responsibility breakdown: KPI cards + cumulative impact chart
- Concurrent delay flags (Malmaison approach)

**Tab 2 — OPTIMIZER:**
- Sub-tab: What-If Scenario (delay single activity, change multiple durations)
- Sub-tab: AI Optioneering (generative optimization)
  - Executive Summary: 6 KPIs + strategy comparison chart
  - Scenario Comparison Table (sortable, scored 0-100)
  - Per-scenario Activity Change Register (before/after durations)
  - Grok feasibility assessment per scenario
  - Crashable Activities ranking (cost-effectiveness)
  - Schedule Bottleneck identification

### 5.9 Schedule AI (`09_schedule_ai.py`)
- Chat interface with quick question buttons
- AI badges: Grok LLM, Voyage AI, ChromaDB, Live CPM
- Multi-turn conversation with context preservation
- Semantic activity search + live CPM simulation

---

## 6. Performance Optimizations

| Optimization | Before | After |
|-------------|--------|-------|
| WBS tree activity counts | N queries (1 per node) | 1 GROUP BY query |
| Import page project stats | 4N queries (4 per project) | 4 GROUP BY queries |
| Reports baseline counts | N queries (1 per baseline) | 1 GROUP BY query |
| Gantt WBS filter | 369 queries, uncached | 1 query, @st.cache_data |
| Dashboard data | Full query each render | @st.cache_data with version key |
| Gantt chart figure | Rebuilt each render | @st.cache_data (5min TTL) |
| In-memory CPM | N/A | Dataclass snapshots, no DB I/O |
| Optioneering | Sequential CPM runs | Batched in-memory evaluation |

**Cache invalidation:** `bump_data_version()` increments a session_state counter passed to all `@st.cache_data` functions, ensuring fresh data after imports, CPM runs, or edits.

---

## 7. UI Design System

| Property | Value |
|----------|-------|
| Font | Inter (primary), SF Mono (monospace) |
| Primary | #6366f1 (indigo-500) |
| Background | #fafafa (zinc-50) |
| Surface | #ffffff |
| Text | #18181b (zinc-900) |
| Muted | #71717a (zinc-500) |
| Border | #e4e4e7 (zinc-200) |
| Critical | #ef4444 (red-500) |
| Success | #22c55e (green-500) |
| Warning | #f59e0b (amber-500) |
| Border Radius | 8-12px |
| Section Headers | #18181b background, uppercase, 0.72rem |
| KPI Cards | White, left accent border, subtle shadow |
| Tabs | Underline style, indigo active indicator |

---

## 8. Import/Export Capabilities

### Import
| Format | Source | Parser | Features |
|--------|--------|--------|----------|
| XER | Primavera P6 | xerparser + fallback | Full WBS, activities, deps, resources, calendars |
| Excel | MS Project, custom | openpyxl | Auto-column detection, predecessor parsing |
| PDF | P6 reports | pdfplumber | Table extraction, column header matching |
| CSV | Resource lists | stdlib csv | Bulk resource import |

### Export
| Format | Library | Features |
|--------|---------|----------|
| Excel | xlsxwriter | In-cell Gantt, KPI sheet, resource loading, formatting |
| PDF | fpdf2 | Schedule summary, activity list, baseline comparison |
| TXT | stdlib | Full TIA report (SCL Protocol format) |
| Baseline | snapshot_exporter | Point-in-time schedule snapshot |

---

## 9. AI Pipeline Detail

### Delay-to-Activity Matching (3-phase)
```
Delay Event (name, description, category, dates)
  |
  v
Phase 1: Heuristic Scoring (delay_matcher.py)
  - Text similarity, keyword patterns, date overlap
  - Criticality boost, WBS context, dependency fan-in
  - Output: top 15 candidates with relevance scores
  |
  v
Phase 2: Semantic Retrieval (embeddings.py)
  - Voyage-3-lite embeddings in ChromaDB
  - voyage-rerank-2-lite precision reranking
  - Output: reranked candidates with semantic scores
  |
  v
Phase 3: LLM Reasoning (llm_analyzer.py)
  - Grok 4.1 with EPC domain system prompt
  - Structured JSON output: confidence, impact_type, reasoning
  - Output: final ranked activities with explanations
```

### Optioneering Pipeline
```
Critical Path Activities
  |
  v
Mutation Generator (optioneering.py)
  - Compress 10/20/30/40%, fast-track, double-shift, lag reduce
  - Random combos of 2-5 mutations
  - Generate 50-500 scenarios
  |
  v
In-Memory CPM Evaluator (cpm_inmemory.py)
  - Batch evaluate all scenarios
  - Score: days_saved * w_schedule + cost_score * w_cost + risk_score * w_risk
  |
  v
Grok Analysis (optioneering.py)
  - Top 5 scenarios analyzed for feasibility
  - Activity-specific trade-offs and implementation steps
  - Overall recommendation
```

---

## 10. Running the Application

```bash
# Clone
git clone https://github.com/manzilx/SchedulePro.git
cd SchedulePro

# Virtual environment
python3 -m venv venv
source venv/bin/activate

# Dependencies
pip install -r requirements.txt

# Environment (optional — AI features)
echo "XAI_API_KEY=your_key" > .env
echo "VOYAGE_API_KEY=your_key" >> .env

# Launch
streamlit run app.py
```

The app creates `schedule.db` on first run. Import a Primavera P6 XER file or load the demo project to get started.

---

## 11. Repository

- **GitHub:** https://github.com/manzilx/SchedulePro (private)
- **Branch:** main
- **Files:** 49 source files, ~14,400 lines
- **License:** Proprietary
