"use client";

import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { Button } from "@schedulepro/ui";
import type { ScheduleQualityReport } from "@schedulepro/contracts";
import { getApiClient } from "../../lib/api/client";
import { ScheduleQualityPanel } from "./schedule-quality-panel";
import { ScheduleQualityGateDialog } from "./schedule-quality-gate-dialog";
import {
  runTiaAction,
  aiChatAction,
  identifyDelayScopeAction,
  suggestActivitiesAction,
  enhanceTiaAction,
  runScheduleQualityAction,
  type ScheduleQualityResult,
} from "../../app/(workspace)/projects/[projectId]/delay-analysis/actions";
import {
  simulateWhatIf,
  simulateWhatIfIterative,
  type SimActivity,
  type SimDependency,
} from "../../lib/what-if/simulator";
import {
  DEFAULT_CALENDAR,
  addWorkingDaysIso,
  compileCalendar,
  parseLocalIso,
  toLocalIso,
  workingDaysBetween,
  type CompiledCalendar,
  type WorkCalendar,
} from "../../lib/what-if/calendar";

// ── Types ────────────────────────────────────────────────────────

interface Activity {
  id: string;
  code: string;
  name: string;
  duration: number;
  totalFloat: number | null;
  isCritical: boolean;
  status: string;
  plannedStart?: string | null;
  earlyStart?: string | null;
  earlyFinish?: string | null;
  actualStart?: string | null;
  actualFinish?: string | null;
  percentComplete?: number;
}

// Completion test shared by every "is this work finished?" decision in the
// panel. Status is compared case-insensitively (the API returns lowercase
// "complete") and a recorded actualFinish counts as complete on its own.
function isActivityComplete(a: {
  status?: string | null;
  actualFinish?: string | null;
}): boolean {
  return (a.status ?? "").toUpperCase() === "COMPLETE" || !!a.actualFinish;
}

// The engine skips REJECTED delay events, so the browser preview and the
// default event selection must skip them too.
function isRejectedEvent(e: { status?: string | null }): boolean {
  return (e.status ?? "").toUpperCase() === "REJECTED";
}

// Exclusive end of a delay window: the delay starts consuming its duration
// on the first working day at/after `startDate` (same as the engine's
// `_event_span`), and the result is the working day AFTER its last delay
// day — i.e. the engine's half-open `[start, end)` end.
function delayWindowEndIso(
  startDate: string,
  days: number,
  cc: CompiledCalendar
): string {
  return addWorkingDaysIso(addWorkingDaysIso(startDate, 0, cc), days, cc);
}

// Last working day ON which a delay of `days` working days starting on
// `startDate` is still running (inclusive end, for "S to E" labels).
function delayLastDayIso(
  startDate: string,
  days: number,
  cc: CompiledCalendar
): string {
  return addWorkingDaysIso(
    addWorkingDaysIso(startDate, 0, cc),
    Math.max(days - 1, 0),
    cc
  );
}

// Can the given activity physically be impacted by a delay starting on
// `delayStart` and running for `delayDays` working days? An activity is
// impactable iff its work window [start, finish] overlaps the delay window
// [delayStart, delayStart + delayDays]. Returns false for:
//   - status COMPLETE, or actualFinish is set (already finished)
//   - planned/early finish is strictly before the delay start (the work
//     was supposed to be done before the delay even began)
//   - planned/early start is strictly after the delay window ends
//     (work scheduled to begin after the suspension is over — the
//     synthetic predecessor doesn't bind, TIA reports 0 rescheduled)
//
// If `delayStart` is empty, only the completed check applies. If
// `delayDays` is 0 / unknown, only the "finish before start" check applies.
// ── No-impact bucket helpers ──────────────────────────────────────
// The Python TIA engine tags every selected activity with one of these
// reasons. The web UI groups them so a "0d EOT" headline is never a
// mystery — the user can see at a glance "8 already complete, 4 start
// after the delay window, 2 absorbed by float" instead of having to
// expand the per-activity table and read 14 rows.
type NoImpactReason =
  | "impacted_finish"
  | "moved_no_finish"
  | "float_absorbed"
  | "complete"
  | "in_progress_pinned"
  | "starts_after_window"
  | "finishes_before_window"
  | "unknown";

const NO_IMPACT_REASON_LABELS: Record<NoImpactReason, string> = {
  impacted_finish: "drove the project finish push",
  moved_no_finish: "moved but parallel path absorbed it",
  float_absorbed: "had enough float to absorb the delay",
  complete: "already complete (pinned to actuals)",
  in_progress_pinned:
    "in progress and pinned at its actual start (no progress-derived data date applied to this run)",
  starts_after_window: "scheduled to start AFTER the delay window ends",
  finishes_before_window:
    "scheduled to finish BEFORE the delay window starts",
  unknown: "unclassified",
};

const NO_IMPACT_REASON_COLOR: Record<NoImpactReason, string> = {
  impacted_finish: "#16a34a",
  moved_no_finish: "#0891b2",
  float_absorbed: "#0284c7",
  complete: "#64748b",
  in_progress_pinned: "#9333ea",
  starts_after_window: "#dc2626",
  finishes_before_window: "#dc2626",
  unknown: "#94a3b8",
};

// Display order: the "actionable" buckets first (where the user can
// fix the selection to actually produce EOT), then the "absorbed"
// outcomes, then the impacted ones.
const NO_IMPACT_REASON_ORDER: ReadonlyArray<NoImpactReason> = [
  "complete",
  "in_progress_pinned",
  "starts_after_window",
  "finishes_before_window",
  "float_absorbed",
  "moved_no_finish",
  "impacted_finish",
  "unknown",
];

/**
 * Classify a single activity against a delay window. The buckets mirror
 * the Python TIA engine's `no_impact_reason` so the pre-submit guard
 * dialog can warn the user before they create an event with zero-impact
 * activities (most common: the user picked the "...-01" entry-point
 * milestones that are already complete).
 *
 * Returns `null` when the classifier doesn't have enough data to decide
 * (e.g. delay date not yet entered) — in that case the form should NOT
 * block submission, only when we're confident.
 */
function classifyActivityAgainstDelay(
  a: Activity,
  delayStart: string,
  delayDays: number,
  cc: CompiledCalendar
): NoImpactReason | "might_impact" | null {
  if (isActivityComplete(a)) return "complete";
  if (!delayStart || delayDays <= 0) return null;

  // Exclusive end of the delay window in the project calendar — same
  // half-open span the engine uses for "starts_after_window".
  const windowEnd = delayWindowEndIso(delayStart, delayDays, cc);
  const ds = delayStart.slice(0, 10);
  const we = windowEnd.slice(0, 10);

  const start = (a.earlyStart ?? a.plannedStart ?? "").slice(0, 10);
  const finish = (a.earlyFinish ?? a.plannedStart ?? "").slice(0, 10);

  if (finish && finish < ds) return "finishes_before_window";
  if (start && start > we) return "starts_after_window";

  // Survives the window check. If float >= delay duration, the delay
  // is likely absorbed even if the activity overlaps the window.
  const tf = a.totalFloat ?? 0;
  if (tf >= delayDays) return "float_absorbed";
  return "might_impact";
}

function isActivityImpactableBy(
  a: Activity,
  delayStart: string | null | undefined,
  delayDays?: number | null
): boolean {
  if (isActivityComplete(a)) return false;
  if (!delayStart) return true;
  const ds = delayStart.slice(0, 10);
  const finish = (a.earlyFinish ?? a.plannedStart ?? "").slice(0, 10);
  if (finish && finish < ds) return false;
  if (delayDays && delayDays > 0) {
    // Approximate delay end on a calendar basis (working-day calendars
    // would tighten this; calendar days is a safe upper bound — we keep
    // an activity in the picker if it MIGHT overlap).
    const startStr = (a.earlyStart ?? a.plannedStart ?? "").slice(0, 10);
    if (startStr) {
      // delayDays in working days ≈ delayDays * 1.4 calendar days for
      // Mon-Fri; use 1.5x as a conservative ceiling.
      const dsDate = new Date(ds + "T00:00:00Z");
      const delayEndCalDays = Math.ceil(delayDays * 1.5);
      const delayEnd = new Date(
        dsDate.getTime() + delayEndCalDays * 86400000
      );
      const delayEndStr = delayEnd.toISOString().slice(0, 10);
      if (startStr > delayEndStr) return false;
    }
  }
  return true;
}

interface Dependency {
  id: string;
  predecessorId: string;
  successorId: string;
  type: string;
  lagDays: number;
}

interface DelayEvent {
  id: string;
  name: string;
  description: string;
  delayType: string;
  responsibility: string;
  category: string;
  startDate: string;
  durationDays: number;
  status: string;
  affectedActivityIds?: string[];
}

interface BackendActivityImpact {
  id: string;
  code: string;
  name: string;
  status: string; // COMPLETE | IN_PROGRESS | NOT_STARTED
  pre_early_start: string | null;
  post_early_start: string | null;
  moved_days: number;
  pinned: boolean;
  pinned_reason: string | null;
  pre_total_float: number;
  post_total_float: number;
  float_consumed: number;
  pre_critical: boolean;
  post_critical: boolean;
  // Categorisation produced by the Python TIA engine. One of:
  //   impacted_finish | moved_no_finish | float_absorbed | complete |
  //   in_progress_pinned | starts_after_window | finishes_before_window |
  //   unknown
  // Optional + defaults to "unknown" so older engine builds don't break.
  no_impact_reason?: string;
}

interface DelayImpact {
  delay_event_name: string;
  responsibility: string;
  category: string;
  delay_type: string;
  start_date: string;
  duration_days: number;
  affected_activity_codes: string[];
  project_finish_before: string | null;
  project_finish_after: string | null;
  impact_days: number;
  was_critical: boolean;
  float_before: number | null;
  float_after: number | null;
  float_consumed: number;
  // Range across affected activities — float_consumed above stays the
  // conservative min-based figure. Optional: older engines omit these.
  float_consumed_min?: number | null;
  float_consumed_max?: number | null;
  eot_entitled: number;
  eot_reason: string;
  concurrent_with: string[];
  concurrency_note: string;
  narrative: string;
  // Per-activity transparency: pre/post ES, moved days, pinned reason
  // for every affected activity. Optional — older engines won't return it.
  activity_impacts?: BackendActivityImpact[];
}

interface WaterfallStep {
  event_name: string;
  delta_days: number;
  responsibility: string;
}

interface BackendActivityDates {
  id: string;
  early_start: string | null;
  early_finish: string | null;
}

interface BackendActivityShift {
  id: string;
  shift_days: number;
}

interface TiaResult {
  status: string;
  baselineFinish: string | null;
  impactedFinish: string | null;
  totalEmployerDelay: number;
  totalContractorDelay: number;
  totalNeutralDelay: number;
  netEot: number;
  delayImpacts: DelayImpact[];
  waterfallSteps: WaterfallStep[];
  errors: string[];
  // Non-fatal issues (skipped events, unmodelled constraints) and data
  // date provenance. Optional — older engines omit these.
  warnings?: string[];
  dataDate?: string | null;
  dataDateSource?: "derived_actuals" | "baseline_overlay" | "none" | null;
  // Authoritative critical-path sets and per-activity dates from the
  // backend CPM. Optional — absent if an older engine is deployed.
  baselineCriticalIds?: string[];
  impactedCriticalIds?: string[];
  baselineActivityDates?: BackendActivityDates[];
  impactedActivityDates?: BackendActivityDates[];
  // Per-activity shift in that activity's OWN calendar (authoritative).
  activityShifts?: BackendActivityShift[];
}

interface AiEnhancement {
  executive_summary: string;
  eot_recommendation: string;
  risk_assessment: string;
  per_event_narratives: { event_name: string; enhanced_narrative: string }[];
}

interface Props {
  projectId: string;
  apiBaseUrl: string;
  initialActivities: Activity[];
  initialDependencies?: Dependency[];
  initialDelayEvents: DelayEvent[];
  /**
   * Latest schedule quality report fetched server-side. Drives the new
   * Quality tab and the pre-TIA gate dialog. Null if the project predates
   * the feature or import-time assessment failed.
   */
  initialQualityReport?: ScheduleQualityReport | null;
  /**
   * Project calendar used for working-day math in the what-if simulator.
   * When omitted the default Mon–Fri 8h calendar is used.
   */
  calendar?: WorkCalendar;
}

// ── Styles ───────────────────────────────────────────────────────

const labelStyle: React.CSSProperties = {
  display: "block",
  marginBottom: 4,
  fontWeight: 600,
  fontSize: 13,
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "8px 12px",
  borderRadius: 8,
  border: "1px solid #cbd5e1",
  fontSize: 13,
  background: "#fff",
};

const selectStyle: React.CSSProperties = {
  ...inputStyle,
  appearance: "auto" as const,
};

// ── Simple Markdown Renderer ────────────────────────────────────

function renderMarkdown(text: string): React.ReactNode {
  if (!text) return null;

  const lines = text.split("\n");
  const elements: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Markdown table detection
    if (line && line.trim().startsWith("|") && line.trim().endsWith("|")) {
      const tableRows: string[][] = [];
      while (i < lines.length && lines[i]?.trim().startsWith("|") && lines[i]?.trim().endsWith("|")) {
        const row = lines[i].trim().split("|").filter(Boolean).map((c) => c.trim());
        // Skip separator rows (|---|---|)
        if (!row.every((c) => /^[-:]+$/.test(c))) {
          tableRows.push(row);
        }
        i++;
      }
      if (tableRows.length > 0) {
        const headerRow = tableRows[0];
        const bodyRows = tableRows.slice(1);
        elements.push(
          <div key={key++} style={{ overflowX: "auto", margin: "8px 0" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr style={{ background: "#f1f5f9" }}>
                  {headerRow.map((h, ci) => (
                    <th key={ci} style={{ padding: "6px 10px", borderBottom: "2px solid #cbd5e1", textAlign: "left", fontWeight: 700, whiteSpace: "nowrap" }}>
                      {formatInline(h)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bodyRows.map((row, ri) => (
                  <tr key={ri} style={{ background: ri % 2 === 0 ? "#fff" : "#f8fafc" }}>
                    {row.map((cell, ci) => (
                      <td key={ci} style={{ padding: "5px 10px", borderBottom: "1px solid #e2e8f0", fontSize: 12 }}>
                        {formatInline(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      continue;
    }

    // Headers
    if (line?.startsWith("### ")) {
      elements.push(<h4 key={key++} style={{ margin: "10px 0 4px", fontSize: 13, fontWeight: 700 }}>{formatInline(line.slice(4))}</h4>);
      i++;
      continue;
    }
    if (line?.startsWith("## ")) {
      elements.push(<h3 key={key++} style={{ margin: "12px 0 4px", fontSize: 14, fontWeight: 700, borderBottom: "1px solid #e2e8f0", paddingBottom: 2 }}>{formatInline(line.slice(3))}</h3>);
      i++;
      continue;
    }

    // Bullet points
    if (line && /^\s*[-*]\s/.test(line)) {
      const bullets: string[] = [];
      while (i < lines.length && /^\s*[-*]\s/.test(lines[i] ?? "")) {
        bullets.push((lines[i] ?? "").replace(/^\s*[-*]\s/, ""));
        i++;
      }
      elements.push(
        <ul key={key++} style={{ margin: "4px 0", paddingLeft: 20 }}>
          {bullets.map((b, bi) => (
            <li key={bi} style={{ marginBottom: 2, fontSize: 13 }}>{formatInline(b)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // Numbered lists
    if (line && /^\s*\d+\.\s/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s/, ""));
        i++;
      }
      elements.push(
        <ol key={key++} style={{ margin: "4px 0", paddingLeft: 20 }}>
          {items.map((item, ii) => (
            <li key={ii} style={{ marginBottom: 2, fontSize: 13 }}>{formatInline(item)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Empty line = spacer
    if (!line?.trim()) {
      elements.push(<div key={key++} style={{ height: 6 }} />);
      i++;
      continue;
    }

    // Regular paragraph
    elements.push(<p key={key++} style={{ margin: "3px 0", fontSize: 13 }}>{formatInline(line)}</p>);
    i++;
  }

  return <>{elements}</>;
}

function formatInline(text: string): React.ReactNode {
  // Handle **bold** and `code` inline formatting
  const parts: React.ReactNode[] = [];
  let remaining = text;
  let k = 0;

  while (remaining.length > 0) {
    // Bold
    const boldMatch = remaining.match(/\*\*(.+?)\*\*/);
    // Code
    const codeMatch = remaining.match(/`([^`]+)`/);

    // Find earliest match
    const boldIdx = boldMatch?.index ?? Infinity;
    const codeIdx = codeMatch?.index ?? Infinity;

    if (boldIdx === Infinity && codeIdx === Infinity) {
      parts.push(remaining);
      break;
    }

    if (boldIdx <= codeIdx && boldMatch) {
      parts.push(remaining.slice(0, boldIdx));
      parts.push(<strong key={k++}>{boldMatch[1]}</strong>);
      remaining = remaining.slice(boldIdx + boldMatch[0].length);
    } else if (codeMatch) {
      parts.push(remaining.slice(0, codeIdx));
      parts.push(
        <code key={k++} style={{ background: "#f1f5f9", padding: "1px 5px", borderRadius: 3, fontSize: 12, fontFamily: "monospace" }}>
          {codeMatch[1]}
        </code>
      );
      remaining = remaining.slice(codeIdx + codeMatch[0].length);
    }
  }

  return <>{parts}</>;
}

// ── Delay Event Templates ───────────────────────────────────────

interface DelayTemplate {
  name: string;
  category: string;
  responsibility: string;
  delayType: string;
  keywords: string[];
}

interface ScopeOption {
  label: string;
  description: string;
  activity_ids: string[];
  activity_count: number;
}

const DELAY_EVENT_TEMPLATES: DelayTemplate[] = [
  { name: "Late Design Approval", category: "design", responsibility: "employer", delayType: "late_start", keywords: ["design", "engineering", "drawing", "architectural"] },
  { name: "Adverse Weather", category: "weather", responsibility: "neutral", delayType: "suspension", keywords: ["outdoor", "excavation", "foundation", "structural", "roofing", "concrete", "earthwork"] },
  { name: "Late Material Delivery", category: "material", responsibility: "contractor", delayType: "late_start", keywords: ["procurement", "material", "delivery", "supply", "equipment"] },
  { name: "Permit / Regulatory Delay", category: "permit", responsibility: "employer", delayType: "late_start", keywords: ["permit", "approval", "regulatory", "inspection", "authority"] },
  { name: "Design Change / Variation Order", category: "variation", responsibility: "employer", delayType: "duration_extension", keywords: ["design", "engineering", "structural", "architectural", "mechanical", "electrical"] },
  { name: "Site Access Restriction", category: "access", responsibility: "employer", delayType: "late_start", keywords: ["mobilization", "access", "site", "setup", "temporary"] },
  { name: "Subcontractor Default", category: "subcontractor", responsibility: "contractor", delayType: "duration_extension", keywords: ["subcontract", "specialist", "trade"] },
  { name: "RFI Response Delay", category: "rfi", responsibility: "employer", delayType: "late_start", keywords: ["rfi", "clarification", "review", "submittal", "response"] },
  { name: "Force Majeure", category: "other", responsibility: "neutral", delayType: "suspension", keywords: [] },
  { name: "Differing Site Conditions", category: "other", responsibility: "employer", delayType: "duration_extension", keywords: ["excavation", "foundation", "geotechnical", "ground", "piling"] },
  { name: "Labor Shortage / Strike", category: "other", responsibility: "contractor", delayType: "duration_extension", keywords: ["labor", "manpower", "resource", "workforce"] },
  { name: "Client Suspension of Work", category: "other", responsibility: "employer", delayType: "suspension", keywords: [] },
  { name: "Utility Relocation Delay", category: "other", responsibility: "employer", delayType: "late_start", keywords: ["utility", "mep", "electrical", "plumbing", "piping"] },
  { name: "Equipment Breakdown", category: "other", responsibility: "contractor", delayType: "duration_extension", keywords: ["mechanical", "equipment", "crane", "plant"] },
  { name: "Late Payment by Employer", category: "other", responsibility: "employer", delayType: "suspension", keywords: [] },
  { name: "COVID-19 / Pandemic Impact", category: "other", responsibility: "neutral", delayType: "suspension", keywords: [] },
  { name: "Custom Event", category: "other", responsibility: "employer", delayType: "duration_extension", keywords: [] },
];

// ── Component ────────────────────────────────────────────────────

export function DelayAnalysisPanel({
  projectId,
  apiBaseUrl,
  initialActivities,
  initialDependencies,
  initialDelayEvents,
  initialQualityReport,
  calendar,
}: Props) {
  const [activities] = useState(initialActivities);
  const [dependencies] = useState<Dependency[]>(initialDependencies ?? []);
  const [delayEvents, setDelayEvents] = useState(initialDelayEvents);

  // Pre-submit no-impact guard. When the user clicks "Create Delay
  // Event" but every selected activity falls into a no-impact bucket
  // (already complete, outside the window, or float will absorb the
  // entire delay) we surface a confirmation dialog before saving so
  // they don't create another zero-EOT event by accident.
  const [pendingSavePayload, setPendingSavePayload] = useState<{
    counts: Record<NoImpactReason | "might_impact", number>;
  } | null>(null);

  // ── Auto-pick suggestions ──
  // Backs the "Suggest activities for this delay" button. The query is
  // deterministic — see api/.../delay-events.service.ts#suggestActivities.
  // We surface counts + sample after a successful run so the user knows
  // what just got pre-filled into formActivityIds.
  const [suggestingActivities, setSuggestingActivities] = useState(false);
  const [suggestionResult, setSuggestionResult] = useState<{
    totalCandidates: number;
    criticalCount: number;
    windowStart: string;
    windowEnd: string;
    sampleCodes: string[];
  } | null>(null);

  // Schedule quality state — drives the Quality tab and pre-TIA gate.
  const [qualityReport, setQualityReport] = useState<
    ScheduleQualityReport | null
  >(initialQualityReport ?? null);
  // True while the gate dialog is shown. The user has clicked Run TIA but
  // we're waiting on their decision (Cancel / Anyway / View Report).
  const [showQualityGate, setShowQualityGate] = useState(false);
  // Skip the gate for the next runTia call (set when user clicks "Run TIA
  // Anyway" so the actual run isn't intercepted again).
  const [bypassGateOnce, setBypassGateOnce] = useState(false);
  // Project calendar drives working-day math for the in-browser CPM preview
  // so results match the backend engine for non-7-day calendars.
  const workCalendar: WorkCalendar = calendar ?? DEFAULT_CALENDAR;
  // Compiled once for the panel's own working-day date math (delay window
  // ends in the event form).
  const compiledCalendar = useMemo(
    () => compileCalendar(workCalendar),
    [workCalendar]
  );
  // Which delay events are stacked in the baseline-vs-scenario Gantt preview.
  // Multi-select: every selected event's changes are applied to the same
  // baseline and a single combined scenario CPM is computed.
  const [ganttEventIds, setGanttEventIds] = useState<string[]>([]);
  // Hover state for the custom (non-native) tooltip on Gantt rows/bars.
  const [ganttHover, setGanttHover] = useState<{
    x: number;
    y: number;
    rowId: string;
  } | null>(null);
  const [tiaResult, setTiaResult] = useState<TiaResult | null>(null);
  const [isRunningTia, setIsRunningTia] = useState(false);
  const [aiEnhancement, setAiEnhancement] = useState<AiEnhancement | null>(null);
  const [isEnhancing, setIsEnhancing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ── Schedule Quality Diagnostic ──
  // Surfaces structural defects (open ends, sparse critical path) that
  // otherwise make TIA produce a misleading "0d EOT" — every delay gets
  // absorbed by float that doesn't really exist.
  const [qualityResult, setQualityResult] = useState<ScheduleQualityResult | null>(null);
  const [isCheckingQuality, setIsCheckingQuality] = useState(false);
  const [showQualityPanel, setShowQualityPanel] = useState(false);

  // ── Base Schedule Selector (SCL Protocol methodology) ──
  // "__CURRENT__" = contemporaneous TIA (SCL §14.4, recommended).
  // A real baseline id = windows-style retrospective TIA against that snapshot.
  const [availableBaselines, setAvailableBaselines] = useState<
    { id: string; name: string; baselineType: string; createdAt: string; isActive: boolean }[]
  >([]);
  const [selectedBaselineId, setSelectedBaselineId] = useState<string>("__CURRENT__");
  const [showMethodologyInfo, setShowMethodologyInfo] = useState(false);
  const [activeTab, setActiveTab] = useState<
    "quality" | "events" | "results" | "gantt" | "waterfall" | "eot" | "ai"
  >("events");

  // ── AI Advisor State ──
  const [aiMessages, setAiMessages] = useState<
    { id: string; role: "user" | "assistant"; content: string }[]
  >([]);
  const [aiInput, setAiInput] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const aiEndRef = useRef<HTMLDivElement>(null);

  // ── New Event Form State ──
  const [showForm, setShowForm] = useState(false);
  const [formName, setFormName] = useState("");
  const [formDescription, setFormDescription] = useState("");
  const [formDelayType, setFormDelayType] = useState("duration_extension");
  const [formResponsibility, setFormResponsibility] = useState("employer");
  const [formCategory, setFormCategory] = useState("other");
  const [formStartDate, setFormStartDate] = useState("");
  const [formDurationDays, setFormDurationDays] = useState(5);
  const [formActivityIds, setFormActivityIds] = useState<string[]>([]);
  // Hide activities the delay can't physically impact (already-finished work).
  // Toggle to true to override (e.g. retrospective TIA against a baseline
  // where the activity's status now says complete but the analysis cares
  // about the as-planned state).
  const [showAllActivitiesInPicker, setShowAllActivitiesInPicker] = useState(false);
  // Restrict to critical / near-critical activities (totalFloat ≤ N working
  // days). Picking only float-loose activities makes TIA report 0 EOT even
  // when the math is correct — the float absorbs the delay before it
  // reaches the project finish. This filter forces selections that will
  // actually move the project finish.
  const [showCriticalOnly, setShowCriticalOnly] = useState(false);
  // Which per-event card has its activity-level breakdown expanded.
  // Indexed by event idx within tiaResult.delayImpacts. Default collapsed
  // (most users don't need it; those who do can expand on demand).
  const [expandedActImpactIdx, setExpandedActImpactIdx] = useState<Set<number>>(
    new Set()
  );
  // Float threshold for the "Critical only" filter — anything with float
  // ≤ this many working days is treated as critical-or-near-critical.
  // 5 working days is the typical EPC convention for "near-critical".
  const NEAR_CRITICAL_FLOAT_DAYS = 5;
  const [formCustomName, setFormCustomName] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  // null = creating a new event, string = editing the event with that id.
  const [editingEventId, setEditingEventId] = useState<string | null>(null);

  const api = getApiClient(apiBaseUrl);

  // AI activity suggestion state
  const [aiActivityReasoning, setAiActivityReasoning] = useState("");
  const [aiActivityLoading, setAiActivityLoading] = useState(false);

  // ── AI Scope Selector State ──
  // After the user picks a delay-event template we ask the engine to
  // propose scope groupings (locations / disciplines / "Entire project" /
  // "Individual activities") so the user can narrow the blast radius
  // instead of accepting a single AI guess. Clicking a chip pre-fills
  // formActivityIds with that scope's activity_ids.
  const [scopeOptions, setScopeOptions] = useState<ScopeOption[]>([]);
  const [scopeLoading, setScopeLoading] = useState(false);
  const [selectedScopeLabel, setSelectedScopeLabel] = useState<string | null>(
    null
  );
  const [scopeReasoning, setScopeReasoning] = useState("");
  const [scopeError, setScopeError] = useState<string | null>(null);

  // ── Simulator setup for baseline-vs-scenario Gantt ──
  // Convert DB activities to SimActivity shape (used by both simulator and Gantt)
  const baselineSimActivities: SimActivity[] = useMemo(
    () =>
      activities.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        duration: a.duration,
        plannedStart: a.plannedStart ?? a.earlyStart ?? null,
        earlyStart: a.earlyStart ?? null,
        earlyFinish: a.earlyFinish ?? null,
        actualStart: a.actualStart ?? null,
        actualFinish: a.actualFinish ?? null,
        totalFloat: a.totalFloat,
        isCritical: a.isCritical,
        status: a.status,
        percentComplete: a.percentComplete ?? 0,
      })),
    [activities]
  );

  const simDependencies: SimDependency[] = useMemo(
    () =>
      dependencies.map((d) => ({
        id: d.id,
        predecessorId: d.predecessorId,
        successorId: d.successorId,
        type: d.type,
        lagDays: d.lagDays,
      })),
    [dependencies]
  );

  // Baseline CPM pass (no changes) — used to identify the true baseline
  // critical path independently of any stale DB isCritical flag.
  const baselineCpm = useMemo(() => {
    if (baselineSimActivities.length === 0) return null;
    return simulateWhatIf(baselineSimActivities, simDependencies, [], {
      calendar: workCalendar,
    });
  }, [baselineSimActivities, simDependencies, workCalendar]);

  // Run the simulator iteratively for every currently-selected delay event
  // (SCL Protocol methodology): each event is applied chronologically against
  // the schedule produced by the previous event, not stacked into a single
  // CPM pass. This matches the backend `run_tia_postgres` algorithm, so the
  // Critical Path Impact preview agrees with the forensic Net EOT figure
  // instead of diverging when events touch parallel paths or carry absolute
  // `not_before` floors.
  // Events the preview may use: the engine skips REJECTED events and the
  // simulator needs affected activities and a positive duration.
  const previewableEventIds = useMemo(
    () =>
      delayEvents
        .filter(
          (e) =>
            !isRejectedEvent(e) &&
            (e.affectedActivityIds?.length ?? 0) > 0 &&
            e.durationDays > 0
        )
        .map((e) => e.id),
    [delayEvents]
  );
  // The engine always analyses every event, so once its result exists the
  // chart is built from all previewable events rather than the subset
  // picker's selection (the picker is disabled while tiaResult exists).
  const effectiveGanttEventIds = tiaResult
    ? previewableEventIds
    : ganttEventIds;

  const ganttSimResult = useMemo(() => {
    if (effectiveGanttEventIds.length === 0) return null;
    const selected = delayEvents.filter((e) =>
      effectiveGanttEventIds.includes(e.id)
    );
    if (selected.length === 0) return null;

    const eventsForSim = selected
      .filter(
        (e) =>
          !isRejectedEvent(e) &&
          (e.affectedActivityIds?.length ?? 0) > 0 &&
          e.durationDays > 0
      )
      .map((e) => ({
        id: e.id,
        name: e.name,
        delayType: e.delayType,
        durationDays: e.durationDays,
        startDate: e.startDate,
        affectedActivityIds: e.affectedActivityIds,
        responsibility: e.responsibility,
      }));

    if (eventsForSim.length === 0) return null;

    const scenario = simulateWhatIfIterative(
      baselineSimActivities,
      simDependencies,
      eventsForSim,
      { calendar: workCalendar }
    );

    // Responsibility lookup so we can compute a Net-EOT-equivalent slip
    // (employer + neutral only) that mirrors the backend TIA methodology.
    const respById = new Map(selected.map((e) => [e.id, e.responsibility]));
    let netEotSlip = 0;
    let contractorSlip = 0;
    for (const impact of scenario.perEventImpacts) {
      const resp = (respById.get(impact.eventId) ?? "").toLowerCase();
      if (resp === "contractor") {
        contractorSlip += Math.max(0, impact.impactDays);
      } else {
        netEotSlip += Math.max(0, impact.impactDays);
      }
    }

    // Override originalCriticalIds with the true baseline critical path
    // (simulator's own originalCriticalIds reads the stale DB isCritical flag)
    return {
      ...scenario,
      originalCriticalIds:
        baselineCpm?.criticalIds ?? scenario.originalCriticalIds,
      netEotSlip,
      contractorSlip,
    };
  }, [
    effectiveGanttEventIds,
    delayEvents,
    baselineSimActivities,
    simDependencies,
    baselineCpm,
    workCalendar,
  ]);

  // Build Gantt rows for the delay impact visual. Row set is the union of:
  //   - baseline-critical activities (so the baseline critical path is visible)
  //   - scenario-critical activities (so newly-critical activities are visible)
  //   - directly-affected activities named by the delay event (so the user can
  //     see the bar the delay is being applied to, even if it isn't critical)
  //   - any activity whose start or duration changed between baseline and
  //     scenario (so absorbed-by-float delays are still visible)
  const ganttData = useMemo(() => {
    if (!ganttSimResult) return null;

    const {
      activities: scenarioActivities,
      criticalIds: simCriticalIds,
      originalCriticalIds: simOriginalCriticalIds,
    } = ganttSimResult;

    // Prefer the backend's authoritative critical-path sets (and per-activity
    // dates) when TIA has been run — this is the same CPM result that drives
    // the Net EOT / Total Slip / Scenario Finish numbers. Falling back to
    // the simulator's sets keeps the live preview working before TIA runs.
    const backendHasCritSets =
      tiaResult &&
      tiaResult.baselineCriticalIds &&
      tiaResult.impactedCriticalIds;
    const originalCriticalIds = backendHasCritSets
      ? new Set(tiaResult.baselineCriticalIds!)
      : simOriginalCriticalIds;
    const criticalIds = backendHasCritSets
      ? new Set(tiaResult.impactedCriticalIds!)
      : simCriticalIds;

    const backendHasActDates =
      tiaResult &&
      (tiaResult.baselineActivityDates?.length ?? 0) > 0 &&
      (tiaResult.impactedActivityDates?.length ?? 0) > 0;
    const backendBaselineDates = backendHasActDates
      ? new Map(
          tiaResult!.baselineActivityDates!.map((d) => [d.id, d])
        )
      : null;
    const backendImpactedDates = backendHasActDates
      ? new Map(
          tiaResult!.impactedActivityDates!.map((d) => [d.id, d])
        )
      : null;
    // Backend's per-activity shifts in the activity's OWN calendar.
    // Overrides the frontend's workingDaysBetween() which only knows about
    // the project-level calendar — guarantees the per-row "+Nd" number
    // uses the same calendar the CPM engine used, matching Net EOT.
    const backendShifts =
      tiaResult && (tiaResult.activityShifts?.length ?? 0) > 0
        ? new Map(
            tiaResult!.activityShifts!.map((s) => [s.id, s.shift_days])
          )
        : null;

    // Compile the calendar once so per-row shiftDays is measured in WORKING
    // days (to match the summary slip and the backend TIA report, which are
    // all working-day based). A raw wallclock diff would mix calendar days
    // into a panel that otherwise talks in working days and confuse users.
    const cc = compileCalendar(workCalendar);

    const scenarioById = new Map(scenarioActivities.map((a) => [a.id, a]));
    // Use the baseline CPM forward-pass results for baseline bar positions so
    // they line up with the scenario-side dates (both are CPM-computed). Fall
    // back to the raw DB activities if the baseline CPM isn't available.
    const baselineActs = baselineCpm?.activities ?? baselineSimActivities;
    const baselineById = new Map(baselineActs.map((a) => [a.id, a]));

    const toMs = (s: string | null): number | null =>
      s ? parseLocalIso(s).getTime() : null;

    // Directly-affected activity IDs — union across every selected delay event
    const directlyAffected = new Set<string>();
    for (const eid of effectiveGanttEventIds) {
      const ev = delayEvents.find((e) => e.id === eid);
      ev?.affectedActivityIds?.forEach((id) => directlyAffected.add(id));
    }

    type RowBar = {
      startMs: number;
      finishMs: number;
      durationDays: number;
    };
    type Row = {
      id: string;
      code: string;
      name: string;
      baseline: RowBar | null;
      scenario: RowBar | null;
      status:
        | "unchanged"
        | "shifted"
        | "newly-critical"
        | "no-longer-critical"
        | "affected";
      shiftDays: number;
      durationDelta: number;
      onCriticalPath: boolean;
      // Both flags preserved on the Row so the renderer can distinguish
      // "was critical AND still critical" (the persistent critical path)
      // from "newly critical" (new) or "no longer critical" (was).
      wasCritical: boolean;
      isCritical: boolean;
      isDirectlyAffected: boolean;
    };

    // ── Chart filter (Critical Path Impact scope) ──
    // Only render activities that are on the critical path in the baseline
    // OR became critical in the scenario (newly-critical). Completed
    // activities are excluded — their dates are historic facts and they
    // can't be "on" the forward-looking critical path any more. This keeps
    // the chart focused on the activities that actually drive the project
    // finish after the delay cascade.
    const unionIds = new Set<string>();
    originalCriticalIds.forEach((id) => unionIds.add(id));
    criticalIds.forEach((id) => unionIds.add(id));

    const isCompleted = (act: SimActivity | undefined): boolean =>
      !!act && isActivityComplete(act);

    const rows: Row[] = [];
    unionIds.forEach((id) => {
      const baseAct = baselineById.get(id);
      const scenAct = scenarioById.get(id);

      // Drop completed activities — their bars would sit in the historic
      // past and clutter the chart without adding critical-path insight.
      if (isCompleted(baseAct) || isCompleted(scenAct)) return;

      // Always render a baseline bar for every activity in the union, even if
      // it's not on the baseline critical path. We want the user to see the
      // shift on any visible row.
      //
      // Bar finish is derived from the simulator's `earlyFinish`, which the
      // simulator computes via `addWorkingDays(start, duration)` against the
      // project calendar. Using that instead of `start + duration*86400000`
      // keeps the bars (and the summary Baseline/Scenario Finish dates)
      // consistent with the working-day slip shown on every other metric.
      // Pick the best date source for the baseline bar. Backend CPM dates
      // are preferred (they match the headline numbers exactly); the
      // simulator output is the fallback for pre-TIA preview.
      let baseline: RowBar | null = null;
      {
        const bd = backendBaselineDates?.get(id);
        const bdStart = bd ? toMs(bd.early_start) : null;
        const bdFinish = bd ? toMs(bd.early_finish) : null;
        const simStart = baseAct ? toMs(baseAct.plannedStart) : null;
        const simFinish = baseAct ? toMs(baseAct.earlyFinish) : null;
        const startMs = bdStart ?? simStart;
        const finishMs =
          bdFinish ??
          simFinish ??
          (startMs != null && baseAct
            ? startMs + Math.max(baseAct.duration, 0) * 86400000
            : null);
        if (startMs != null && finishMs != null) {
          baseline = {
            startMs,
            finishMs,
            durationDays: baseAct?.duration ?? 0,
          };
        }
      }

      let scenario: RowBar | null = null;
      {
        const sd = backendImpactedDates?.get(id);
        const sdStart = sd ? toMs(sd.early_start) : null;
        const sdFinish = sd ? toMs(sd.early_finish) : null;
        const simStart = scenAct ? toMs(scenAct.plannedStart) : null;
        const simFinish = scenAct ? toMs(scenAct.earlyFinish) : null;
        const startMs = sdStart ?? simStart;
        const finishMs =
          sdFinish ??
          simFinish ??
          (startMs != null && scenAct
            ? startMs + Math.max(scenAct.duration, 0) * 86400000
            : null);
        if (startMs != null && finishMs != null) {
          scenario = {
            startMs,
            finishMs,
            durationDays: scenAct?.duration ?? 0,
          };
        }
      }

      if (!baseline && !scenario) return;

      const wasCritical = originalCriticalIds.has(id);
      const isCritical = criticalIds.has(id);
      const onCriticalPath = wasCritical || isCritical;

      let status: Row["status"] = "unchanged";
      let shiftDays = 0;
      let durationDelta = 0;
      if (baseline && scenario) {
        // Prefer backend's per-activity shift (signed working days in that
        // activity's OWN calendar). Falls back to a local project-calendar
        // computation when the backend didn't supply it (pre-TIA preview
        // or older engine). Without this the fallback can read e.g. 240d
        // because the project default is Mon–Fri while the backend CPM
        // ran the activity under Mon–Sat — same push, different day count.
        const backendShift = backendShifts?.get(id);
        if (typeof backendShift === "number") {
          shiftDays = backendShift;
        } else if (scenario.startMs >= baseline.startMs) {
          shiftDays = workingDaysBetween(
            new Date(baseline.startMs),
            new Date(scenario.startMs),
            cc
          );
        } else {
          shiftDays = -workingDaysBetween(
            new Date(scenario.startMs),
            new Date(baseline.startMs),
            cc
          );
        }
        durationDelta = scenario.durationDays - baseline.durationDays;
      }

      if (wasCritical && !isCritical) {
        status = "no-longer-critical";
      } else if (!wasCritical && isCritical) {
        status = "newly-critical";
      } else if (shiftDays !== 0 || durationDelta !== 0) {
        status = "shifted";
      } else if (directlyAffected.has(id)) {
        // Delayed but absorbed by float / no net effect on dates
        status = "affected";
      } else {
        status = "unchanged";
      }

      const refAct = baseAct ?? scenAct;
      if (!refAct) return;
      rows.push({
        id,
        code: refAct.code,
        name: refAct.name,
        baseline,
        scenario,
        status,
        shiftDays,
        durationDelta,
        onCriticalPath,
        wasCritical,
        isCritical,
        isDirectlyAffected: directlyAffected.has(id),
      });
    });

    if (rows.length === 0) return null;

    // Sort by earliest start (baseline first, fallback to scenario)
    rows.sort((a, b) => {
      const aStart = a.baseline?.startMs ?? a.scenario?.startMs ?? 0;
      const bStart = b.baseline?.startMs ?? b.scenario?.startMs ?? 0;
      return aStart - bStart;
    });

    // Finish markers. Once the engine has run, the markers, finish labels
    // and slip come from tiaResult — the same fields the sticky headline
    // and summary cards read — never from the simulator. Before that they
    // are the simulator's browser estimate (labelled as such in the UI).
    const simBaselineFinishMs = rows.reduce(
      (acc, r) => Math.max(acc, r.baseline?.finishMs ?? 0),
      0
    );
    const simScenarioFinishMs = rows.reduce(
      (acc, r) => Math.max(acc, r.scenario?.finishMs ?? 0),
      0
    );
    const baselineFinishMs = tiaResult
      ? tiaResult.baselineFinish
        ? parseLocalIso(tiaResult.baselineFinish).getTime()
        : 0
      : simBaselineFinishMs;
    const scenarioFinishMs = tiaResult
      ? tiaResult.impactedFinish
        ? parseLocalIso(tiaResult.impactedFinish).getTime()
        : 0
      : simScenarioFinishMs;
    const baselineFinish = tiaResult
      ? tiaResult.baselineFinish ?? "—"
      : baselineCpm?.projectFinish ||
        (baselineFinishMs > 0 ? toLocalIso(new Date(baselineFinishMs)) : "—");

    const scenarioFinish = tiaResult
      ? tiaResult.impactedFinish ?? "—"
      : ganttSimResult.projectFinish ||
        (scenarioFinishMs > 0 ? toLocalIso(new Date(scenarioFinishMs)) : "—");

    // Timeline bounds (include the finish markers so an engine finish
    // beyond the drawn rows still lands on the chart).
    const allMs: number[] = [];
    rows.forEach((r) => {
      if (r.baseline) allMs.push(r.baseline.startMs, r.baseline.finishMs);
      if (r.scenario) allMs.push(r.scenario.startMs, r.scenario.finishMs);
    });
    if (baselineFinishMs > 0) allMs.push(baselineFinishMs);
    if (scenarioFinishMs > 0) allMs.push(scenarioFinishMs);
    const minMs = Math.min(...allMs);
    const maxMs = Math.max(...allMs);

    // Diff critical ids
    const criticalIdsAdded: string[] = [];
    const criticalIdsRemoved: string[] = [];
    criticalIds.forEach((id) => {
      if (!originalCriticalIds.has(id)) criticalIdsAdded.push(id);
    });
    originalCriticalIds.forEach((id) => {
      if (!criticalIds.has(id)) criticalIdsRemoved.push(id);
    });

    // Slip is always measured in WORKING days so this panel matches the full
    // TIA run on the Impact Analysis tab (the Python engine reports impact in
    // working days too). With an engine result this is the engine's total
    // delay (employer + contractor + neutral, the "Total Slip" card's
    // figure); before that, `ganttSimResult.deltaDays` — already computed via
    // workingDaysBetween() against the project calendar.
    const deltaDays = tiaResult
      ? tiaResult.totalEmployerDelay +
        tiaResult.totalContractorDelay +
        tiaResult.totalNeutralDelay
      : ganttSimResult.deltaDays;

    // Net EOT slip excludes contractor-responsible events (same rule the
    // backend TIA applies when computing Net EOT = employer + neutral). This
    // is the number that should line up with the Net EOT badge at the top
    // of the page, so we surface it separately from the raw "Total Slip".
    const netEotSlip = tiaResult
      ? tiaResult.netEot
      : ganttSimResult.netEotSlip ?? 0;
    const contractorSlip = tiaResult
      ? tiaResult.totalContractorDelay
      : ganttSimResult.contractorSlip ?? 0;

    return {
      rows,
      minMs,
      maxMs,
      baselineFinishMs,
      scenarioFinishMs,
      baselineFinish,
      scenarioFinish,
      projectFinish: scenarioFinish,
      deltaDays,
      netEotSlip,
      contractorSlip,
      perEventImpacts: ganttSimResult.perEventImpacts ?? [],
      criticalIdsAdded,
      criticalIdsRemoved,
    };
  }, [ganttSimResult, baselineSimActivities, baselineCpm, effectiveGanttEventIds, delayEvents, workCalendar, tiaResult]);

  // Load available baselines for this project so the user can pick which
  // snapshot TIA runs against. Default stays "Current Schedule" per SCL §14.4.
  useEffect(() => {
    let cancelled = false;
    api
      .listBaselines(projectId)
      .then((list) => {
        if (cancelled) return;
        setAvailableBaselines(
          list.map((b) => ({
            id: b.id,
            name: b.name,
            baselineType: b.baselineType,
            createdAt: b.createdAt,
            isActive: b.isActive,
          }))
        );
      })
      .catch(() => {
        // Silent — baseline listing is optional. User keeps the "Current
        // Schedule" default.
      });
    return () => {
      cancelled = true;
    };
  }, [api, projectId]);

  // Auto-select every delay event that has affected activities on first load
  // so the Gantt preview starts with the combined impact of all events.
  useEffect(() => {
    if (ganttEventIds.length > 0) return;
    if (previewableEventIds.length > 0) setGanttEventIds(previewableEventIds);
  }, [previewableEventIds, ganttEventIds]);

  // ── Auto-populate activities when template is selected ──
  //
  // Flow:
  //   1. Pick a delay-event template.
  //   2. We fire /ai/identify-delay-scope. The scope endpoint returns
  //      2-6 groupings (e.g. "Location: BOI", "Entire site",
  //      "Individual activities") that the user can click as chips.
  //   3. Clicking a scope chip pre-fills formActivityIds with that scope's
  //      activity_ids (or clears them for "Individual activities"). The
  //      user can still tweak the checklist afterwards.
  //
  // Falling back: if the scope endpoint fails, we degrade to the original
  // /ai/suggest-activities call and keyword-matching, so users aren't
  // stuck when the engine is unreachable.
  const applyTemplate = useCallback(
    (templateName: string) => {
      setFormName(templateName);
      setAiActivityReasoning("");
      setScopeOptions([]);
      setSelectedScopeLabel(null);
      setScopeReasoning("");
      setScopeError(null);

      // Set default start date to today
      const today = toLocalIso(new Date());
      setFormStartDate(today);

      if (!templateName || templateName === "") {
        setFormActivityIds([]);
        return;
      }

      if (templateName === "Custom Event") {
        setFormCustomName("");
        setFormCategory("other");
        setFormResponsibility("employer");
        setFormDelayType("duration_extension");
        setFormActivityIds([]);
        return;
      }

      const tmpl = DELAY_EVENT_TEMPLATES.find((t) => t.name === templateName);
      if (!tmpl) return;

      setFormCategory(tmpl.category);
      setFormResponsibility(tmpl.responsibility);
      setFormDelayType(tmpl.delayType);

      // ── Common: available activities + keyword fallback ──
      const availableActivities = activities
        .filter((a) => !isActivityComplete(a))
        .map((a) => ({ id: a.id, code: a.code, name: a.name }));

      const keywordFallback = (): { ids: string[]; reason: string } => {
        if (availableActivities.length === 0) {
          return { ids: [], reason: "No incomplete activities available." };
        }
        if (tmpl.keywords.length === 0) {
          return {
            ids: availableActivities.map((a) => a.id),
            reason:
              "Template has no keywords — selected all incomplete activities.",
          };
        }
        const matched = activities.filter((a) => {
          if (isActivityComplete(a)) return false;
          const text = `${a.code} ${a.name}`.toLowerCase();
          return tmpl.keywords.some((kw) => text.includes(kw));
        });
        if (matched.length > 0) {
          return {
            ids: matched.map((a) => a.id),
            reason: `Keyword match on: ${tmpl.keywords.join(", ")}`,
          };
        }
        const critical = activities.filter(
          (a) => a.isCritical && !isActivityComplete(a)
        );
        return {
          ids: critical.map((a) => a.id),
          reason:
            critical.length > 0
              ? "No keyword matches — defaulted to critical path activities."
              : "No matches found.",
        };
      };

      // Legacy path: single AI call when scope endpoint is unavailable.
      const runLegacySuggestActivities = () => {
        setAiActivityLoading(true);
        setFormActivityIds([]);
        setAiActivityReasoning("");

        if (availableActivities.length === 0) {
          const { ids, reason } = keywordFallback();
          setFormActivityIds(ids);
          setAiActivityReasoning(reason);
          setAiActivityLoading(false);
          return;
        }

        suggestActivitiesAction({
          eventName: tmpl.name,
          category: tmpl.category,
          activities: availableActivities,
        })
          .then((result) => {
            if (!result.ok) {
              console.warn("[delay-analysis] suggest-activities failed:", result.error);
              const { ids, reason } = keywordFallback();
              setFormActivityIds(ids);
              setAiActivityReasoning(
                `${result.error}. Using keyword fallback. ${reason}`.trim()
              );
              return;
            }
            const data = result.data as { suggested_ids?: string[]; reasoning?: string };
            const suggested: string[] = Array.isArray(data?.suggested_ids)
              ? data.suggested_ids
              : [];
            const validIds = new Set(availableActivities.map((a) => a.id));
            const matched = suggested.filter((id) => validIds.has(id));

            if (matched.length > 0) {
              setFormActivityIds(matched);
              setAiActivityReasoning(
                data?.reasoning ||
                  `AI selected ${matched.length} activit${matched.length === 1 ? "y" : "ies"}.`
              );
              return;
            }
            const { ids, reason } = keywordFallback();
            setFormActivityIds(ids);
            setAiActivityReasoning(
              `${suggested.length === 0 ? "AI returned no suggestions — used keyword fallback." : "AI suggestions did not match any activities — used keyword fallback."} ${reason}`.trim()
            );
          })
          .finally(() => setAiActivityLoading(false));
      };

      // ── AI: Identify scope groupings (primary path) ──
      setScopeLoading(true);
      setFormActivityIds([]);

      if (availableActivities.length === 0) {
        setScopeLoading(false);
        const { ids, reason } = keywordFallback();
        setFormActivityIds(ids);
        setAiActivityReasoning(reason);
        return;
      }

      identifyDelayScopeAction({
        eventName: tmpl.name,
        category: tmpl.category,
        activities: availableActivities,
      })
        .then((result) => {
          if (!result.ok) {
            console.warn("[delay-analysis] identify-delay-scope failed:", result.error);
            setScopeError(result.error);
            runLegacySuggestActivities();
            return;
          }
          const data = result.data as { scopes?: ScopeOption[]; reasoning?: string };
          const rawScopes: ScopeOption[] = Array.isArray(data?.scopes)
            ? data.scopes
            : [];
          const validIds = new Set(availableActivities.map((a) => a.id));
          const cleaned: ScopeOption[] = rawScopes
            .map((s) => {
              const ids = (s.activity_ids ?? []).filter((id) =>
                validIds.has(id)
              );
              return {
                label: String(s.label ?? "Scope").trim() || "Scope",
                description: String(s.description ?? "").trim(),
                activity_ids: ids,
                activity_count: ids.length,
              };
            })
            .filter(
              (s) =>
                // Always keep the "Individual activities" option even if empty.
                s.activity_count > 0 || /individual/i.test(s.label)
            );

          if (cleaned.length === 0) {
            console.warn("[delay-analysis] identify-delay-scope returned no usable scopes");
            setScopeError("no usable scope options");
            runLegacySuggestActivities();
            return;
          }
          setScopeOptions(cleaned);
          setScopeReasoning(String(data?.reasoning ?? "").trim());
        })
        .finally(() => setScopeLoading(false));
    },
    [activities]
  );

  // ── Manual retry for the scope lookup (e.g. after Railway finishes
  //     deploying the new /ai/identify-delay-scope endpoint). ──
  const retryScopeLookup = useCallback(() => {
    const tmpl = DELAY_EVENT_TEMPLATES.find((t) => t.name === formName);
    if (!tmpl) return;
    const availableActivities = activities
      .filter((a) => !isActivityComplete(a))
      .map((a) => ({ id: a.id, code: a.code, name: a.name }));
    if (availableActivities.length === 0) return;

    setScopeLoading(true);
    setScopeError(null);
    setScopeOptions([]);
    setSelectedScopeLabel(null);
    setScopeReasoning("");

    identifyDelayScopeAction({
      eventName: tmpl.name,
      category: tmpl.category,
      activities: availableActivities,
    })
      .then((result) => {
        if (!result.ok) {
          console.warn("[delay-analysis] scope retry failed:", result.error);
          setScopeError(result.error);
          return;
        }
        const data = result.data as { scopes?: ScopeOption[]; reasoning?: string };
        const rawScopes: ScopeOption[] = Array.isArray(data?.scopes)
          ? data.scopes
          : [];
        const validIds = new Set(availableActivities.map((a) => a.id));
        const cleaned: ScopeOption[] = rawScopes
          .map((s) => {
            const ids = (s.activity_ids ?? []).filter((id) =>
              validIds.has(id)
            );
            return {
              label: String(s.label ?? "Scope").trim() || "Scope",
              description: String(s.description ?? "").trim(),
              activity_ids: ids,
              activity_count: ids.length,
            };
          })
          .filter(
            (s) => s.activity_count > 0 || /individual/i.test(s.label)
          );
        if (cleaned.length === 0) {
          setScopeError("no usable scope options");
          return;
        }
        setScopeOptions(cleaned);
        setScopeReasoning(String(data?.reasoning ?? "").trim());
      })
      .finally(() => setScopeLoading(false));
  }, [activities, formName]);

  // ── Scope chip click: refine with a second AI call (Option B) ──
  //
  // The scope chip tells us *which* subset of activities is plausibly in
  // play (e.g. "Location: BOI — 45 activities"). We then re-run
  // /ai/suggest-activities with that narrowed candidate list so the model
  // can pick the handful that are actually impacted inside the scope
  // instead of the user inheriting the full bucket.
  //
  // Fallbacks:
  //   - "Individual activities" (empty scope) → just clear the checklist.
  //   - AI call fails or returns nothing → keep all scope activities
  //     pre-selected so the user still has a usable starting point.
  const selectScope = useCallback(
    (scope: ScopeOption) => {
      setSelectedScopeLabel(scope.label);

      // Empty scope = "Individual activities" — don't call the AI.
      if (scope.activity_ids.length === 0) {
        setFormActivityIds([]);
        setAiActivityReasoning(
          `Scope: ${scope.label} — build your selection manually below.`
        );
        return;
      }

      // Single-activity scope: no point asking the AI to refine.
      if (scope.activity_ids.length === 1) {
        setFormActivityIds(scope.activity_ids);
        setAiActivityReasoning(
          `Scope: ${scope.label} — 1 activity pre-selected.`
        );
        return;
      }

      // Build the candidate pool from the selected scope only.
      const scopeIdSet = new Set(scope.activity_ids);
      const scopedActivities = activities
        .filter((a) => scopeIdSet.has(a.id))
        .map((a) => ({ id: a.id, code: a.code, name: a.name }));

      if (scopedActivities.length === 0) {
        // Defensive: scope ids don't match any activities.
        setFormActivityIds(scope.activity_ids);
        setAiActivityReasoning(
          `Scope: ${scope.label} — ${scope.activity_count} activit${scope.activity_count === 1 ? "y" : "ies"} pre-selected.`
        );
        return;
      }

      // Refine within the scope via a second AI call.
      setAiActivityLoading(true);
      setFormActivityIds([]); // clear while refining
      setAiActivityReasoning("");

      suggestActivitiesAction({
        eventName: formName,
        category: formCategory,
        activities: scopedActivities,
      })
        .then((result) => {
          if (!result.ok) {
            console.warn("[delay-analysis] scope refinement failed:", result.error);
            setFormActivityIds(scope.activity_ids);
            setAiActivityReasoning(
              `Scope: ${scope.label} — AI refinement failed (${result.error}); ${scope.activity_count} activit${scope.activity_count === 1 ? "y" : "ies"} pre-selected from scope.`
            );
            return;
          }
          const data = result.data as { suggested_ids?: string[]; reasoning?: string };
          const suggested: string[] = Array.isArray(data?.suggested_ids)
            ? data.suggested_ids
            : [];
          const matched = suggested.filter((id) => scopeIdSet.has(id));

          if (matched.length > 0) {
            setFormActivityIds(matched);
            const aiReason = data?.reasoning
              ? ` ${data.reasoning}`
              : "";
            setAiActivityReasoning(
              `Scope: ${scope.label} — AI refined to ${matched.length} of ${scope.activity_count} activit${scope.activity_count === 1 ? "y" : "ies"}.${aiReason}`
            );
            return;
          }

          // AI returned nothing usable → keep the full scope selected.
          setFormActivityIds(scope.activity_ids);
          setAiActivityReasoning(
            `Scope: ${scope.label} — AI had no narrower suggestion; ${scope.activity_count} activit${scope.activity_count === 1 ? "y" : "ies"} pre-selected. Adjust below.`
          );
        })
        .finally(() => setAiActivityLoading(false));
    },
    [activities, formName, formCategory]
  );

  // Reset the form back to its empty state — shared by cancel, post-save,
  // and edit-abort paths so they can't drift out of sync.
  const resetForm = useCallback(() => {
    setFormName("");
    setFormCustomName("");
    setFormDescription("");
    setFormDelayType("duration_extension");
    setFormResponsibility("employer");
    setFormCategory("other");
    setFormStartDate("");
    setFormDurationDays(5);
    setFormActivityIds([]);
    setAiActivityReasoning("");
    setScopeOptions([]);
    setSelectedScopeLabel(null);
    setScopeReasoning("");
    setScopeError(null);
    setEditingEventId(null);
  }, []);

  // Drop the engine result and everything derived from it. Called whenever
  // the inputs it was computed from change (event set, base schedule) so an
  // old run is never shown under a new label, and by "Clear result".
  const tiaRunSeqRef = useRef(0);
  const clearTiaResult = useCallback(() => {
    // Invalidate any in-flight run so it cannot land on the new inputs.
    tiaRunSeqRef.current += 1;
    setTiaResult(null);
    setAiEnhancement(null);
    setExpandedActImpactIdx(new Set());
  }, []);

  // ── Create or Update Delay Event ──
  // Same form is used for both. editingEventId decides which API call.
  const handleCreateEvent = useCallback(async () => {
    const eventName = formName === "Custom Event" ? formCustomName : formName;
    if (!eventName || !formStartDate || formActivityIds.length === 0) return;
    setPendingSavePayload(null);
    setIsSaving(true);
    setError(null);
    try {
      const payload = {
        projectId,
        name: eventName,
        description: formDescription,
        delayType: formDelayType as "duration_extension",
        responsibility: formResponsibility as "employer",
        category: formCategory as "other",
        startDate: formStartDate,
        durationDays: formDurationDays,
        affectedActivityIds: formActivityIds,
      };

      if (editingEventId) {
        const updated = await api.updateDelayEvent(editingEventId, payload);
        setDelayEvents((prev) =>
          prev.map((e) => (e.id === editingEventId ? updated : e))
        );
      } else {
        const newEvent = await api.createDelayEvent(payload);
        setDelayEvents((prev) => [...prev, newEvent]);
      }

      // Stale TIA results no longer match the current event set — drop them
      // so the user explicitly re-runs against the new state. Without this,
      // the per-event tables / EOT Summary keep showing rows for events that
      // were just edited or for an outdated event mix.
      clearTiaResult();

      resetForm();
      setShowForm(false);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : `Failed to ${editingEventId ? "update" : "create"} delay event`
      );
    } finally {
      setIsSaving(false);
    }
  }, [
    api,
    projectId,
    editingEventId,
    formName,
    formCustomName,
    formDescription,
    formDelayType,
    formResponsibility,
    formCategory,
    formStartDate,
    formDurationDays,
    formActivityIds,
    resetForm,
    clearTiaResult,
  ]);

  // Drop the cached suggestion summary whenever the date or duration
  // changes — otherwise the banner says "32 candidates 2026-05-29 →
  // 2026-10-15" while the user has already typed a different window.
  useEffect(() => {
    setSuggestionResult(null);
  }, [formStartDate, formDurationDays]);

  // ── Auto-pick suggested activities ──
  // Hits POST /delay-events/suggest-activities with the form's start
  // date + duration. Server returns the activities actually running in
  // that window with float < duration. We pre-fill formActivityIds
  // with the response and stash a small summary for the UI.
  const handleSuggestActivities = useCallback(async () => {
    if (!formStartDate || formDurationDays <= 0) return;
    setSuggestingActivities(true);
    setError(null);
    setSuggestionResult(null);
    try {
      const res = await api.suggestDelayActivities({
        projectId,
        startDate: formStartDate,
        durationDays: formDurationDays,
      });
      // Pre-fill the picker. Replace rather than merge — the user
      // explicitly asked for the engine's pick, so don't keep stale
      // selections from a previous template.
      const ids = res.candidates.map((c) => c.id);
      setFormActivityIds(ids);
      setSuggestionResult({
        totalCandidates: res.totalCandidates,
        criticalCount: res.criticalCount,
        windowStart: res.windowStart,
        windowEnd: res.windowEnd,
        sampleCodes: res.candidates.slice(0, 6).map((c) => c.code),
      });
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Failed to fetch suggested activities"
      );
    } finally {
      setSuggestingActivities(false);
    }
  }, [api, projectId, formStartDate, formDurationDays]);

  // ── Pre-submit guard ──
  // Runs before save. If 100% of selected activities classify as
  // no-impact (complete / outside window / float absorbs entirely)
  // we cache the bucket counts and let the modal ask the user to
  // either pick again or proceed anyway. Saves the user from
  // creating another zero-EOT event by accident — most common
  // scenario: AI Suggest filled "...-01" entry-point activities that
  // were already complete on a partially-progressed schedule.
  const handleSaveClicked = useCallback(() => {
    const eventName = formName === "Custom Event" ? formCustomName : formName;
    if (!eventName || !formStartDate || formActivityIds.length === 0) return;

    const idSet = new Set(formActivityIds);
    const selected = activities.filter((a) => idSet.has(a.id));

    const counts: Record<NoImpactReason | "might_impact", number> = {
      complete: 0,
      in_progress_pinned: 0,
      starts_after_window: 0,
      finishes_before_window: 0,
      float_absorbed: 0,
      moved_no_finish: 0,
      impacted_finish: 0,
      unknown: 0,
      might_impact: 0,
    };
    for (const a of selected) {
      const cls = classifyActivityAgainstDelay(
        a,
        formStartDate,
        formDurationDays,
        compiledCalendar
      );
      if (cls === null) {
        // Not enough data to classify — assume the activity might
        // impact, so the form goes ahead without warning.
        counts.might_impact += 1;
      } else {
        counts[cls] += 1;
      }
    }

    if (counts.might_impact === 0) {
      setPendingSavePayload({ counts });
      return;
    }
    void handleCreateEvent();
  }, [
    activities,
    formActivityIds,
    formCustomName,
    formDurationDays,
    formName,
    formStartDate,
    handleCreateEvent,
    compiledCalendar,
  ]);

  // ── Edit Delay Event ──
  // Pre-populates the form with the event's values and opens it in edit mode.
  const handleEditEvent = useCallback(
    (ev: DelayEvent) => {
      resetForm();
      setEditingEventId(ev.id);
      // If the event's name matches a known template slot use it directly,
      // otherwise fall back to the "Custom Event" slot so users can still
      // edit user-defined events.
      const matchesTemplate = DELAY_EVENT_TEMPLATES.some(
        (t) => t.name === ev.name
      );
      if (matchesTemplate) {
        setFormName(ev.name);
        setFormCustomName("");
      } else {
        setFormName("Custom Event");
        setFormCustomName(ev.name);
      }
      setFormDescription(ev.description ?? "");
      setFormDelayType(ev.delayType);
      setFormResponsibility(ev.responsibility);
      setFormCategory(ev.category);
      setFormStartDate(ev.startDate);
      setFormDurationDays(ev.durationDays);
      setFormActivityIds(ev.affectedActivityIds ?? []);
      setShowForm(true);
    },
    [resetForm]
  );

  // ── Delete Delay Event ──
  const handleDeleteEvent = useCallback(
    async (ev: DelayEvent) => {
      // Deletion is irreversible for users (no soft delete on the backend),
      // so confirm before hitting the API.
      if (
        typeof window !== "undefined" &&
        !window.confirm(
          `Delete "${ev.name}"? This removes it from the TIA calculation and cannot be undone.`
        )
      ) {
        return;
      }
      try {
        await api.deleteDelayEvent(ev.id);
        setDelayEvents((prev) => prev.filter((e) => e.id !== ev.id));
        // If the user was editing the event they just deleted, close the form.
        if (editingEventId === ev.id) {
          resetForm();
          setShowForm(false);
        }
        // Drop it from the Gantt-preview selection too.
        setGanttEventIds((prev) => prev.filter((id) => id !== ev.id));
        // Invalidate any prior TIA result — it still references the deleted
        // event in delayImpacts / waterfallSteps. Leaving it on screen made
        // users think TIA had broken; force them to re-run cleanly.
        clearTiaResult();
      } catch (e) {
        setError(
          e instanceof Error ? e.message : "Failed to delete delay event"
        );
      }
    },
    [api, editingEventId, resetForm, clearTiaResult]
  );

  // ── Run TIA ──
  // `opts.switchToResults` lets a caller (the gantt-tab auto-run effect)
  // opt out of the tab yank on success — everyone else keeps the default
  // (switch to the Results tab), so passing no options is unchanged
  // behaviour.
  const runTia = useCallback(
    async (opts?: { switchToResults?: boolean }) => {
      if (delayEvents.length === 0) return;

      // Pre-TIA quality gate: if the latest report has critical issues, show
      // the dialog instead of running. The user can either cancel, view the
      // full report, or explicitly proceed (which sets bypassGateOnce so
      // this same call isn't intercepted again).
      if (
        !bypassGateOnce &&
        qualityReport &&
        qualityReport.hasCriticalIssues
      ) {
        setShowQualityGate(true);
        return;
      }
      setBypassGateOnce(false);

      const seq = ++tiaRunSeqRef.current;
      setIsRunningTia(true);
      setError(null);
      try {
        // Call the Python engine directly via server action (no Redis/BullMQ needed)
        const res = await runTiaAction({
          projectId,
          delayEventIds: delayEvents.map((e) => e.id),
          baselineId: selectedBaselineId,
        });

        if (seq !== tiaRunSeqRef.current) {
          setError("Inputs changed while the analysis was running. Run it again.");
          return;
        }

        if (!res.ok) {
          setError(res.error);
          return;
        }
        const result = res.data;

        if (result.status === "failed") {
          setError(result.errors?.join(", ") ?? "TIA analysis failed");
          return;
        }

        setTiaResult({
          status: "completed",
          baselineFinish: result.baseline_finish ?? null,
          impactedFinish: result.impacted_finish ?? null,
          totalEmployerDelay: result.total_employer_delay ?? 0,
          totalContractorDelay: result.total_contractor_delay ?? 0,
          totalNeutralDelay: result.total_neutral_delay ?? 0,
          netEot: result.net_eot ?? 0,
          // The server action types these fields as `unknown[]` (it can't
          // see the panel's local interfaces) — cast back to the shape the
          // Python engine has always actually returned.
          delayImpacts: (result.delay_impacts ?? []) as DelayImpact[],
          waterfallSteps: (result.waterfall_steps ?? []) as WaterfallStep[],
          errors: [],
          baselineCriticalIds: result.baseline_critical_ids ?? [],
          impactedCriticalIds: result.impacted_critical_ids ?? [],
          baselineActivityDates: (result.baseline_activity_dates ??
            []) as BackendActivityDates[],
          impactedActivityDates: (result.impacted_activity_dates ??
            []) as BackendActivityDates[],
          activityShifts: (result.activity_shifts ?? []) as BackendActivityShift[],
          // Merge non-fatal engine errors (status:"completed" responses can
          // still carry things like "No delay events found") into warnings
          // so the existing amber warnings banner surfaces them instead of
          // silently dropping them.
          warnings: [...(result.warnings ?? []), ...(result.errors ?? [])],
          dataDate: result.data_date ?? null,
          dataDateSource: result.data_date_source ?? null,
        });
        if (opts?.switchToResults !== false) setActiveTab("results");
      } catch (e) {
        if (seq !== tiaRunSeqRef.current) {
          setError("Inputs changed while the analysis was running. Run it again.");
          return;
        }
        setError(e instanceof Error ? e.message : "Failed to run TIA");
      } finally {
        setIsRunningTia(false);
      }
    },
    [projectId, delayEvents, selectedBaselineId, qualityReport, bypassGateOnce]
  );

  // After the user explicitly proceeds through the quality gate we set
  // `bypassGateOnce` and need to re-fire `runTia`. Doing it in an effect
  // (rather than calling runTia inline from the dialog handler) keeps the
  // run path single-sourced — anyone who calls `runTia` gets the same
  // gate, ergonomics, and error handling.
  // We intentionally trigger only when bypassGateOnce flips on. The
  // current `runTia` closure already reads `bypassGateOnce=true` and skips
  // the gate, so listing every dependency here would re-fire the run on
  // unrelated state changes.
  const runTiaRef = useRef(runTia);
  runTiaRef.current = runTia;
  useEffect(() => {
    if (bypassGateOnce && !isRunningTia) {
      void runTiaRef.current();
    }
  }, [bypassGateOnce, isRunningTia]);

  // Guards the gantt-tab auto-run effect below to a single attempt per set
  // of inputs. Without this, every failure path (engine down, timeout,
  // validation error) leaves tiaResult===null while isRunningTia resets to
  // false in `finally`, so the effect would just re-fire forever — hammering
  // a downed engine on every render. Re-armed whenever the inputs that
  // actually feed TIA change (a new/edited delay event or a different
  // baseline), so the user still gets a fresh auto-run attempt after making
  // a change, just not an infinite retry loop against the same inputs.
  const tiaAutoRunAttemptedRef = useRef(false);
  useEffect(() => {
    tiaAutoRunAttemptedRef.current = false;
  }, [delayEvents, selectedBaselineId]);

  // Auto-run TIA when the user opens the Critical Path Impact tab and we
  // don't yet have an authoritative tiaResult. Without this the CPI Gantt
  // silently falls back to a client-side simulator whose CPM doesn't
  // match the backend (different calendar / float math), and the user
  // sees per-activity shifts that disagree with the headline Net EOT.
  // Running automatically means the bars and per-row badges are always
  // CPM-true the moment the tab loads. Guarded to a single attempt
  // (tiaAutoRunAttemptedRef) — a failed auto-run just shows the error
  // banner instead of retrying forever; the user can retry manually via
  // the "Run TIA" button. Also passes switchToResults:false so a failed
  // or successful background auto-run doesn't yank the user off the tab
  // they're currently looking at.
  useEffect(() => {
    if (
      activeTab === "gantt" &&
      delayEvents.length > 0 &&
      tiaResult === null &&
      !isRunningTia &&
      !tiaAutoRunAttemptedRef.current
    ) {
      tiaAutoRunAttemptedRef.current = true;
      void runTiaRef.current({ switchToResults: false });
    }
  }, [activeTab, delayEvents.length, tiaResult, isRunningTia]);

  // ── Schedule Quality Check ──
  const runQualityCheck = useCallback(async () => {
    setIsCheckingQuality(true);
    setError(null);
    try {
      const result = await runScheduleQualityAction({ projectId });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (result.data.status === "failed") {
        setError(result.data.errors?.join(", ") ?? "Schedule quality check failed");
        return;
      }
      setQualityResult(result.data);
      setShowQualityPanel(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Schedule quality check failed");
    } finally {
      setIsCheckingQuality(false);
    }
  }, [projectId]);

  // ── AI Enhance TIA Results ──
  const enhanceTia = useCallback(async () => {
    if (!tiaResult) return;
    setIsEnhancing(true);
    try {
      const result = await enhanceTiaAction({
        projectId,
        tiaResult,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setAiEnhancement(result.data as AiEnhancement);
    } catch (e) {
      setError(e instanceof Error ? e.message : "AI enhancement failed");
    } finally {
      setIsEnhancing(false);
    }
  }, [tiaResult, projectId]);

  // ── AI Advisor: auto-scroll ──
  useEffect(() => {
    aiEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [aiMessages]);

  // ── Build full schedule context for AI ──
  // The advisor must be able to reason across all four analysis tabs:
  //   1. Delay Events  — the raw events the user logged
  //   2. TIA (Impact Analysis)  — forensic iterative SCL Protocol results
  //   3. Critical Path Impact   — browser estimate before TIA runs; engine
  //                               figures only (none sent) once it has
  //   4. EOT Summary            — derived view of the TIA results
  // Everything below is regenerated on every message so the AI always sees
  // the latest state (after the user runs TIA, toggles events, etc.).
  const buildScheduleContext = useCallback(() => {
    const parts: string[] = [];

    // ── Project overview ───────────────────────────────────────────
    const criticalCount = activities.filter((a) => a.isCritical).length;
    parts.push("=== PROJECT OVERVIEW ===");
    parts.push(
      `Activities: ${activities.length} total, ${criticalCount} on baseline critical path`
    );
    parts.push(`Delay events logged: ${delayEvents.length}`);

    // ── Activities table (full — the AI can search it) ─────────────
    parts.push("\n=== SCHEDULE ACTIVITIES ===");
    parts.push(
      "Format: Code | Name | Duration | TotalFloat | Critical | Status | Start | Finish"
    );
    for (const a of activities) {
      parts.push(
        `${a.code} | ${a.name} | ${a.duration}d | ${a.totalFloat ?? "?"}d | ${
          a.isCritical ? "YES" : "no"
        } | ${a.status} | ${a.plannedStart ?? a.earlyStart ?? "?"} | ${
          a.earlyFinish ?? "?"
        }`
      );
    }

    // ── Tab 1: Delay Events ────────────────────────────────────────
    if (delayEvents.length > 0) {
      parts.push(`\n=== TAB 1 / DELAY EVENTS (${delayEvents.length}) ===`);
      const actCodeById = new Map(activities.map((a) => [a.id, a.code]));
      for (const e of delayEvents) {
        const affectedCodes = (e.affectedActivityIds ?? [])
          .map((id) => actCodeById.get(id) ?? id)
          .join(", ");
        parts.push(
          `• ${e.name}\n` +
            `    type=${e.delayType}  resp=${e.responsibility}  ` +
            `cat=${e.category}  start=${e.startDate}  dur=${e.durationDays}d  ` +
            `status=${e.status}\n` +
            `    affected activities: ${affectedCodes || "(none)"}`
        );
        if (e.description) {
          parts.push(`    description: ${e.description}`);
        }
      }
    }

    // ── Tab 2: TIA (Impact Analysis) ───────────────────────────────
    if (tiaResult) {
      parts.push("\n=== TAB 2 / TIA FORENSIC RESULTS (iterative SCL Protocol) ===");
      parts.push(
        "Method: each delay event is applied one at a time against the then-current schedule, a fresh CPM pass runs after each, and per-event impacts are summed. This is the claim-side forensic number."
      );
      parts.push(`Baseline Finish: ${tiaResult.baselineFinish ?? "—"}`);
      parts.push(`Impacted Finish: ${tiaResult.impactedFinish ?? "—"}`);
      parts.push(`Total Employer Delay: ${tiaResult.totalEmployerDelay}d`);
      parts.push(
        `Total Contractor Delay: ${tiaResult.totalContractorDelay}d`
      );
      parts.push(`Total Neutral Delay: ${tiaResult.totalNeutralDelay}d`);
      parts.push(
        `Net EOT Entitlement (employer + neutral): ${tiaResult.netEot}d`
      );

      parts.push("\nPer-event iterative impact:");
      for (const d of tiaResult.delayImpacts) {
        parts.push(
          `• ${d.delay_event_name}: resp=${d.responsibility}, ` +
            `impact=${d.impact_days}d, ` +
            `float_before=${d.float_before ?? "?"}d, ` +
            `float_consumed=${d.float_consumed}d, ` +
            `eot=${d.eot_entitled}d, ` +
            `was_critical=${d.was_critical}, ` +
            `finish ${d.project_finish_before ?? "?"} → ${d.project_finish_after ?? "?"}`
        );
        if (d.concurrency_note) {
          parts.push(`    concurrency: ${d.concurrency_note}`);
        }
        if (d.narrative) parts.push(`    narrative: ${d.narrative}`);
      }

      if (tiaResult.waterfallSteps.length > 0) {
        parts.push("\nWaterfall (order of application):");
        for (const w of tiaResult.waterfallSteps) {
          parts.push(
            `  ${w.event_name} (${w.responsibility}): +${w.delta_days}d`
          );
        }
      }
    }

    // ── Tab 3: Critical Path Impact ──
    // With an engine result the tab shows the engine's figures only, so no
    // simulator slip / Net EOT / per-event impacts are sent. Without one,
    // the simulator's figures go under a heading marking them as a
    // non-citable browser estimate (the server prompt describes TAB 3 the
    // same way).
    if (tiaResult) {
      parts.push("\n=== TAB 3 / CRITICAL PATH IMPACT ===");
      parts.push(
        "The chart on this tab is drawn from the engine TIA result (TAB 2). It carries no separate figures; cite TAB 2."
      );
    } else if (ganttData) {
      parts.push(
        "\n=== TAB 3 / CRITICAL PATH IMPACT (BROWSER ESTIMATE — NOT CITABLE) ==="
      );
      parts.push(
        "Browser estimate: the engine TIA has not been run. These figures come from an in-browser simulator that stacks the selected delay events and ignores progress on in-progress work, the data date and per-activity calendars. Do not cite them as delay, EOT or finish-date figures; ask the user to run the analysis for engine figures."
      );
      parts.push(`Baseline Finish: ${ganttData.baselineFinish}`);
      parts.push(`Scenario Finish: ${ganttData.scenarioFinish}`);
      parts.push(
        `Total Slip (all events): ${ganttData.deltaDays > 0 ? "+" : ""}${ganttData.deltaDays}d (working days)`
      );
      parts.push(
        `Net EOT Slip (employer + neutral only): +${ganttData.netEotSlip}d`
      );
      parts.push(
        `Contractor-only Slip: +${ganttData.contractorSlip}d (excluded from Net EOT)`
      );
      parts.push(
        `Critical-path changes: +${ganttData.criticalIdsAdded.length} newly critical, −${ganttData.criticalIdsRemoved.length} no longer critical`
      );

      if (ganttData.perEventImpacts.length > 0) {
        parts.push("\nPer-event iterative impact (chronological):");
        for (const p of ganttData.perEventImpacts) {
          parts.push(
            `  • ${p.eventName} (${p.delayType}): +${p.impactDays}d  ` +
              `[${p.finishBefore} → ${p.finishAfter}]`
          );
        }
      }

      // Top shifted / newly critical activities (cap to keep context small)
      const shiftedRows = ganttData.rows
        .filter((r) => r.shiftDays !== 0 || r.status === "newly-critical" || r.status === "no-longer-critical")
        .sort((a, b) => Math.abs(b.shiftDays) - Math.abs(a.shiftDays))
        .slice(0, 30);
      if (shiftedRows.length > 0) {
        parts.push(
          `\nTop ${shiftedRows.length} activities moved by the stacked scenario (browser estimate):`
        );
        parts.push(
          "Code | Name | Shift | DurationΔ | Status | OnCriticalPath | DirectlyAffected"
        );
        for (const r of shiftedRows) {
          parts.push(
            `${r.code} | ${r.name} | ${r.shiftDays >= 0 ? "+" : ""}${r.shiftDays}d | ${
              r.durationDelta >= 0 ? "+" : ""
            }${r.durationDelta}d | ${r.status} | ${r.onCriticalPath ? "YES" : "no"} | ${r.isDirectlyAffected ? "YES" : "no"}`
          );
        }
      }
    }

    // ── Tab 4: EOT Summary ─────────────────────────────────────────
    // Derived entirely from tiaResult but called out separately so the AI
    // can cite it by name when answering "what does the EOT Summary show?".
    if (tiaResult) {
      parts.push("\n=== TAB 4 / EOT SUMMARY ===");
      parts.push(
        `Baseline completion: ${tiaResult.baselineFinish ?? "—"}`
      );
      parts.push(
        `Impacted completion: ${tiaResult.impactedFinish ?? "—"}`
      );
      parts.push(`Net Extension of Time: ${tiaResult.netEot} days`);
      parts.push("\nBreakdown by responsibility (SCL Protocol):");
      parts.push(
        `  Employer:   ${tiaResult.totalEmployerDelay}d delay → +${tiaResult.totalEmployerDelay}d EOT (entitles Contractor to EOT)`
      );
      parts.push(
        `  Contractor: ${tiaResult.totalContractorDelay}d delay → 0d EOT (contractor-caused, no entitlement)`
      );
      parts.push(
        `  Neutral/FM: ${tiaResult.totalNeutralDelay}d delay → +${tiaResult.totalNeutralDelay}d EOT (per force majeure clause)`
      );
      parts.push(`  NET EOT = ${tiaResult.netEot}d (employer + neutral)`);
    }

    return parts.join("\n");
  }, [activities, delayEvents, tiaResult, ganttData]);

  // ── AI Advisor: send message ──
  // We rebuild the context on every call so that if the user runs TIA,
  // toggles selected delay events, or edits an event mid-conversation, the
  // advisor's next reply reflects the latest state of all four tabs.
  const sendAiMessage = useCallback(
    async (text: string) => {
      if (!text.trim() || aiLoading) return;
      const userMsg = { id: `u-${Date.now()}`, role: "user" as const, content: text.trim() };

      const messagesForApi: Array<{ role: string; content: string }> = [
        ...aiMessages.map((m) => ({ role: m.role, content: m.content })),
        { role: "user" as const, content: text.trim() },
      ];

      const assistantId = `a-${Date.now()}`;
      setAiMessages((prev) => [
        ...prev,
        userMsg,
        { id: assistantId, role: "assistant" as const, content: "" },
      ]);
      setAiInput("");
      setAiLoading(true);

      try {
        // Pass the context via the dedicated `context` param — the server
        // action folds it into the system prompt on every request, so the
        // model always sees the current snapshot of Delay Events, TIA,
        // Critical Path Impact, and EOT Summary.
        const responseText = await aiChatAction({
          messages: messagesForApi,
          context: buildScheduleContext(),
        });

        setAiMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId ? { ...m, content: responseText } : m
          )
        );
      } catch (e) {
        setAiMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? { ...m, content: `Error: ${e instanceof Error ? e.message : "Failed"}` }
              : m
          )
        );
      } finally {
        setAiLoading(false);
      }
    },
    [aiMessages, aiLoading, buildScheduleContext]
  );

  // ── Activity toggle for multi-select ──
  const toggleActivity = (actId: string) => {
    setFormActivityIds((prev) =>
      prev.includes(actId)
        ? prev.filter((id) => id !== actId)
        : [...prev, actId]
    );
  };

  const tabs = [
    {
      key: "quality" as const,
      label: qualityReport
        ? `Quality (${qualityReport.grade})`
        : "Quality",
    },
    { key: "events" as const, label: "Delay Events" },
    { key: "results" as const, label: "Impact Analysis" },
    { key: "gantt" as const, label: "Critical Path Impact" },
    { key: "waterfall" as const, label: "Waterfall" },
    { key: "eot" as const, label: "EOT Summary" },
    { key: "ai" as const, label: "AI Advisor" },
  ];

  const employerEvents = delayEvents.filter(
    (d) => d.responsibility === "employer"
  );
  const contractorEvents = delayEvents.filter(
    (d) => d.responsibility === "contractor"
  );

  return (
    <>
      {/* Summary Cards */}
      <div
        className="row"
        style={{ gap: "1rem", marginBottom: "1.5rem" }}
      >
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
            {delayEvents.length}
          </div>
          <div className="muted">Total Events</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div
            style={{ fontSize: "1.5rem", fontWeight: 700, color: "#dc2626" }}
          >
            {employerEvents.length}
          </div>
          <div className="muted">Employer</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div
            style={{ fontSize: "1.5rem", fontWeight: 700, color: "#ea580c" }}
          >
            {contractorEvents.length}
          </div>
          <div className="muted">Contractor</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div
            style={{
              fontSize: "1.5rem",
              fontWeight: 700,
              color: tiaResult ? "#16a34a" : "#94a3b8",
            }}
          >
            {tiaResult ? `${tiaResult.netEot}d` : "—"}
          </div>
          <div className="muted">Net EOT</div>
        </div>
      </div>

      {/* Tab Bar */}
      <div
        style={{
          display: "flex",
          gap: 4,
          marginBottom: "1.5rem",
          borderBottom: "2px solid #e2e8f0",
          paddingBottom: 0,
        }}
      >
        {tabs.map((t) => (
          <button
            type="button"
            key={t.key}
            onClick={() => setActiveTab(t.key)}
            style={{
              padding: "10px 20px",
              border: "none",
              borderBottom:
                activeTab === t.key
                  ? "2px solid #0f172a"
                  : "2px solid transparent",
              background: "none",
              fontWeight: activeTab === t.key ? 700 : 400,
              color: activeTab === t.key ? "#0f172a" : "#64748b",
              cursor: "pointer",
              fontSize: 14,
              marginBottom: -2,
            }}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="card" style={{ marginBottom: "1rem" }}>
          <p className="error-text">{error}</p>
        </div>
      )}

      {/* ── Schedule Quality Tab ── */}
      {activeTab === "quality" && (
        <ScheduleQualityPanel
          projectId={projectId}
          apiBaseUrl={apiBaseUrl}
          initialReport={qualityReport}
          onReportChange={setQualityReport}
        />
      )}

      {/* ── Delay Events Tab ── */}
      {activeTab === "events" && (
        <>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "1rem",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <h3 style={{ margin: 0 }}>Delay Events</h3>
            <div
              style={{
                display: "flex",
                gap: 8,
                alignItems: "center",
                flexWrap: "wrap",
              }}
            >
              {/* Base Schedule selector (SCL Protocol §14.4) */}
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 13,
                  fontWeight: 600,
                  color: "#475569",
                }}
              >
                Base schedule:
                <select
                  value={selectedBaselineId}
                  onChange={(e) => {
                    setSelectedBaselineId(e.target.value);
                    // A result computed against the previous base schedule
                    // must not stay on screen under the new selection.
                    clearTiaResult();
                  }}
                  style={{
                    padding: "6px 10px",
                    borderRadius: 6,
                    border: "1px solid #cbd5e1",
                    background: "#fff",
                    fontSize: 13,
                    minWidth: 220,
                    cursor: "pointer",
                  }}
                  title="Which schedule snapshot TIA uses as the pre-delay state. 'Current Schedule' is the SCL Protocol §14.4 contemporaneous default."
                >
                  <option value="__CURRENT__">
                    Current Schedule (contemporaneous, recommended)
                  </option>
                  {availableBaselines.length > 0 && (
                    <optgroup label="Baselines (windows-style retrospective)">
                      {availableBaselines.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name} — {b.baselineType}
                          {b.isActive ? " (active)" : ""}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>
              <button
                type="button"
                onClick={() => setShowMethodologyInfo((v) => !v)}
                title="TIA methodology (SCL Protocol 2nd Edition)"
                aria-label="Methodology info"
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: "50%",
                  border: "1px solid #cbd5e1",
                  background: showMethodologyInfo ? "#1e293b" : "#f8fafc",
                  color: showMethodologyInfo ? "#fff" : "#475569",
                  cursor: "pointer",
                  fontWeight: 700,
                  fontSize: 14,
                  lineHeight: 1,
                  padding: 0,
                }}
              >
                i
              </button>
              <Button
                onClick={runQualityCheck}
                disabled={isCheckingQuality}
                title="Check the underlying schedule for open ends and float issues. A schedule with huge open-ended float will absorb every TIA delay and report 0d EOT — even when the delays are real."
                style={{
                  background: "#ffffff",
                  color: "#0f172a",
                }}
              >
                {isCheckingQuality
                  ? "Checking..."
                  : "Check Schedule Quality"}
              </Button>
              <Button
                onClick={() => void runTia()}
                disabled={delayEvents.length === 0 || isRunningTia}
              >
                {isRunningTia
                  ? "Running TIA..."
                  : "Run Time Impact Analysis"}
              </Button>
              <Button
                onClick={() => {
                  // Always start from a clean slate so an in-flight edit
                  // can't leak field values into the "+ Add" form.
                  if (showForm) {
                    resetForm();
                    setShowForm(false);
                  } else {
                    resetForm();
                    setShowForm(true);
                  }
                }}
              >
                {showForm ? "Cancel" : "+ Add Delay Event"}
              </Button>
            </div>
          </div>

          {/* ── Schedule Quality Panel ── */}
          {showQualityPanel && qualityResult && (
            <div
              className="card"
              style={{
                marginBottom: "1rem",
                padding: "16px 20px",
                background: qualityResult.warnings.length > 0 ? "#fff7ed" : "#f0fdf4",
                border: `1px solid ${qualityResult.warnings.length > 0 ? "#fdba74" : "#86efac"}`,
                fontSize: 13,
                lineHeight: 1.55,
                color: "#1e293b",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: 12,
                  marginBottom: 12,
                }}
              >
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15 }}>
                    Schedule Quality —{" "}
                    {qualityResult.warnings.length === 0
                      ? "Healthy"
                      : `${qualityResult.warnings.length} issue${
                          qualityResult.warnings.length > 1 ? "s" : ""
                        } detected`}
                  </div>
                  <div style={{ fontSize: 12, color: "#475569", marginTop: 2 }}>
                    {qualityResult.activity_count} activities
                    {qualityResult.completed_count !== undefined &&
                      qualityResult.remaining_count !== undefined && (
                        <>
                          {" "}({qualityResult.completed_count} done,{" "}
                          {qualityResult.remaining_count} remaining)
                        </>
                      )}
                    {" "}· finish {qualityResult.project_finish ?? "—"} ·
                    critical path{" "}
                    {qualityResult.remaining_critical_count !== undefined &&
                    qualityResult.remaining_critical_pct !== undefined ? (
                      <>
                        {qualityResult.remaining_critical_count} of{" "}
                        {qualityResult.remaining_count ?? qualityResult.activity_count}{" "}
                        remaining (
                        {((qualityResult.remaining_critical_pct ?? 0) * 100).toFixed(1)}
                        %)
                      </>
                    ) : (
                      <>
                        {qualityResult.critical_count} (
                        {((qualityResult.critical_pct ?? 0) * 100).toFixed(1)}%)
                      </>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowQualityPanel(false)}
                  style={{
                    background: "transparent",
                    border: "none",
                    cursor: "pointer",
                    color: "#64748b",
                    fontSize: 18,
                    lineHeight: 1,
                    padding: 0,
                  }}
                  aria-label="Close schedule quality panel"
                >
                  ×
                </button>
              </div>

              {qualityResult.warnings.length > 0 && (
                <ul
                  style={{
                    margin: "0 0 12px 0",
                    paddingLeft: 18,
                  }}
                >
                  {qualityResult.warnings.map((w, i) => (
                    <li key={i} style={{ marginBottom: 6 }}>
                      {w}
                    </li>
                  ))}
                </ul>
              )}

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 16,
                }}
              >
                <div>
                  <div
                    style={{
                      fontWeight: 600,
                      fontSize: 12,
                      textTransform: "uppercase",
                      letterSpacing: 0.5,
                      color: "#475569",
                      marginBottom: 6,
                    }}
                  >
                    Float distribution
                  </div>
                  <div style={{ fontSize: 12 }}>
                    {qualityResult.float_buckets.map((b) => (
                      <div
                        key={b.label}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          padding: "2px 0",
                        }}
                      >
                        <span>{b.label}</span>
                        <span
                          style={{
                            fontVariantNumeric: "tabular-nums",
                            fontWeight: b.count > 0 ? 600 : 400,
                            color: b.count > 0 ? "#0f172a" : "#94a3b8",
                          }}
                        >
                          {b.count}
                        </span>
                      </div>
                    ))}
                    <div
                      style={{
                        marginTop: 6,
                        paddingTop: 6,
                        borderTop: "1px solid #e2e8f0",
                        fontSize: 11,
                        color: "#475569",
                      }}
                    >
                      avg {qualityResult.avg_float_days}d · median{" "}
                      {qualityResult.median_float_days}d · max{" "}
                      {qualityResult.max_float_days}d
                    </div>
                  </div>
                </div>

                <div>
                  <div
                    style={{
                      fontWeight: 600,
                      fontSize: 12,
                      textTransform: "uppercase",
                      letterSpacing: 0.5,
                      color: "#475569",
                      marginBottom: 6,
                    }}
                  >
                    Open ends ({qualityResult.open_end_count})
                  </div>
                  {qualityResult.open_ends.length === 0 ? (
                    <div style={{ fontSize: 12, color: "#475569" }}>
                      None — every activity links to the project finish.
                    </div>
                  ) : (
                    <div
                      style={{
                        fontSize: 12,
                        maxHeight: 180,
                        overflowY: "auto",
                      }}
                    >
                      {qualityResult.open_ends.slice(0, 10).map((o) => (
                        <div
                          key={o.id}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            padding: "2px 0",
                            gap: 8,
                          }}
                        >
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={o.name}
                          >
                            <span style={{ fontFamily: "monospace" }}>{o.code}</span>{" "}
                            {o.name}
                          </span>
                          <span
                            style={{
                              fontVariantNumeric: "tabular-nums",
                              color: "#b45309",
                              fontWeight: 600,
                              flexShrink: 0,
                            }}
                          >
                            {o.total_float_days}d float
                          </span>
                        </div>
                      ))}
                      {qualityResult.open_ends.length > 10 && (
                        <div
                          style={{
                            marginTop: 4,
                            fontSize: 11,
                            color: "#475569",
                          }}
                        >
                          +{qualityResult.open_ends.length - 10} more open ends
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ── Methodology popover ── */}
          {showMethodologyInfo && (
            <div
              className="card"
              style={{
                marginBottom: "1rem",
                padding: "14px 18px",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                fontSize: 13,
                lineHeight: 1.55,
                color: "#1e293b",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: 12,
                }}
              >
                <div style={{ flex: 1 }}>
                  <div
                    style={{
                      fontWeight: 700,
                      fontSize: 14,
                      marginBottom: 6,
                    }}
                  >
                    TIA Methodology — SCL Protocol 2nd Edition §14.4
                  </div>
                  <p style={{ margin: "0 0 8px 0" }}>
                    This engine runs <strong>Iterative Time Impact Analysis</strong>.
                    Delay events are inserted one at a time into the selected
                    base schedule, a full CPM pass runs after each event, and the
                    incremental project-finish slip is attributed to that event.
                    EOT entitlement is the float-absorbed impact — not the raw
                    delay duration.
                  </p>
                  <ul
                    style={{
                      margin: "0 0 8px 18px",
                      padding: 0,
                    }}
                  >
                    <li>
                      <strong>Current Schedule</strong> (default) — SCL-compliant
                      contemporaneous TIA. Uses the live updated programme
                      immediately prior to each delay event, with progress and
                      actuals preserved. Best for prospective / &quot;what-if this
                      delay lands now&quot; analysis.
                    </li>
                    <li>
                      <strong>Baseline snapshot</strong> — windows-style retrospective
                      TIA against a stored baseline. Use when claiming for delays
                      that landed between two baseline updates.
                    </li>
                  </ul>
                  <p
                    style={{
                      margin: 0,
                      fontStyle: "italic",
                      color: "#64748b",
                      fontSize: 12,
                    }}
                  >
                    Concurrency is detected per the Malmaison dominant-cause test.
                    Events are applied in chronological order; changing the order
                    changes per-event attribution but not the net EOT.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowMethodologyInfo(false)}
                  aria-label="Close methodology info"
                  style={{
                    background: "transparent",
                    border: "none",
                    cursor: "pointer",
                    fontSize: 18,
                    color: "#64748b",
                    padding: 4,
                    lineHeight: 1,
                  }}
                >
                  ×
                </button>
              </div>
            </div>
          )}

          {/* New Event Form */}
          {showForm && (
            <div
              className="card"
              style={{
                marginBottom: "1.5rem",
                border: "2px solid #3b82f6",
              }}
            >
              <h4 style={{ marginBottom: "1rem" }}>
                {editingEventId ? "Edit Delay Event" : "New Delay Event"}
              </h4>

              {/* Row 1: Event Name dropdown + Scope chips (beside) */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns:
                    formName === "Custom Event" ? "1fr 1fr" : "1fr 2fr",
                  gap: "1rem",
                  marginBottom: "1rem",
                  alignItems: "start",
                }}
              >
                <div>
                  <label style={labelStyle}>Event Name *</label>
                  <select
                    value={formName}
                    onChange={(e) => applyTemplate(e.target.value)}
                    style={selectStyle}
                  >
                    <option value="">-- Select Delay Event --</option>
                    {DELAY_EVENT_TEMPLATES.map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>

                {formName === "Custom Event" ? (
                  <div>
                    <label style={labelStyle}>Custom Event Name *</label>
                    <input
                      type="text"
                      value={formCustomName}
                      onChange={(e) => setFormCustomName(e.target.value)}
                      placeholder="Enter custom event name..."
                      style={inputStyle}
                    />
                  </div>
                ) : (
                  <div>
                    <label style={labelStyle}>
                      Scope{" "}
                      {formName &&
                        !scopeLoading &&
                        scopeOptions.length > 0 && (
                          <span
                            style={{
                              fontWeight: 400,
                              color: "#64748b",
                              fontSize: 11,
                            }}
                          >
                            — click to narrow the blast radius
                          </span>
                        )}
                    </label>
                    {!formName ? (
                      <div
                        style={{
                          ...inputStyle,
                          display: "flex",
                          alignItems: "center",
                          color: "#94a3b8",
                          background: "#f8fafc",
                          cursor: "default",
                        }}
                      >
                        Select an event to see scope options
                      </div>
                    ) : scopeLoading ? (
                      <div
                        style={{
                          ...inputStyle,
                          display: "flex",
                          alignItems: "center",
                          color: "#0369a1",
                          background: "#f0f9ff",
                          border: "1px solid #bae6fd",
                          cursor: "default",
                        }}
                      >
                        Identifying scope groupings...
                      </div>
                    ) : scopeOptions.length > 0 ? (
                      <div
                        style={{
                          padding: "8px 10px",
                          borderRadius: 8,
                          background: "#f0f9ff",
                          border: "1px solid #bae6fd",
                          minHeight: 40,
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            gap: 6,
                          }}
                        >
                          {scopeOptions.map((s) => {
                            const active = selectedScopeLabel === s.label;
                            const isIndividual = /individual/i.test(s.label);
                            return (
                              <button
                                key={s.label}
                                type="button"
                                onClick={() => selectScope(s)}
                                title={s.description || s.label}
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 6,
                                  padding: "5px 11px",
                                  borderRadius: 999,
                                  border: `1px solid ${
                                    active ? "#0284c7" : "#bae6fd"
                                  }`,
                                  background: active
                                    ? "#0284c7"
                                    : isIndividual
                                      ? "#f8fafc"
                                      : "#ffffff",
                                  color: active
                                    ? "#ffffff"
                                    : isIndividual
                                      ? "#475569"
                                      : "#0f172a",
                                  fontSize: 12,
                                  fontWeight: 600,
                                  cursor: "pointer",
                                  transition:
                                    "background 0.15s, color 0.15s",
                                }}
                              >
                                <span>{s.label}</span>
                                {!isIndividual && (
                                  <span
                                    style={{
                                      fontSize: 10,
                                      fontWeight: 500,
                                      padding: "1px 6px",
                                      borderRadius: 10,
                                      background: active
                                        ? "rgba(255,255,255,0.22)"
                                        : "#e0f2fe",
                                      color: active
                                        ? "#ffffff"
                                        : "#0369a1",
                                    }}
                                  >
                                    {s.activity_count}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                        {scopeReasoning && (
                          <div
                            style={{
                              fontSize: 11,
                              color: "#475569",
                              fontStyle: "italic",
                              marginTop: 6,
                              lineHeight: 1.4,
                            }}
                          >
                            {scopeReasoning}
                          </div>
                        )}
                      </div>
                    ) : scopeError ? (
                      <div
                        style={{
                          padding: "8px 10px",
                          borderRadius: 8,
                          background: "#fef2f2",
                          border: "1px solid #fecaca",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          minHeight: 40,
                        }}
                      >
                        <span
                          style={{
                            fontSize: 12,
                            color: "#991b1b",
                            lineHeight: 1.4,
                          }}
                        >
                          Scope lookup failed: {scopeError}
                        </span>
                        <button
                          type="button"
                          onClick={retryScopeLookup}
                          style={{
                            fontSize: 12,
                            padding: "4px 12px",
                            border: "1px solid #b91c1c",
                            borderRadius: 6,
                            background: "#ffffff",
                            color: "#b91c1c",
                            cursor: "pointer",
                            fontWeight: 600,
                            whiteSpace: "nowrap",
                          }}
                        >
                          Retry
                        </button>
                      </div>
                    ) : (
                      <div
                        style={{
                          ...inputStyle,
                          display: "flex",
                          alignItems: "center",
                          color: "#94a3b8",
                          background: "#f8fafc",
                          cursor: "default",
                        }}
                      >
                        No scope options — adjust activities below.
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Description — its own row so it doesn't crowd the scope chips */}
              <div style={{ marginBottom: "1rem" }}>
                <label style={labelStyle}>Description</label>
                <input
                  type="text"
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="Brief description..."
                  style={inputStyle}
                />
              </div>

              {/* Row 2: Delay Type, Responsibility, Category, Duration */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr 1fr 1fr",
                  gap: "1rem",
                  marginBottom: "1rem",
                }}
              >
                <div>
                  <label style={labelStyle}>Delay Type</label>
                  <select
                    value={formDelayType}
                    onChange={(e) => setFormDelayType(e.target.value)}
                    style={selectStyle}
                  >
                    <option value="duration_extension">
                      Duration Extension
                    </option>
                    <option value="late_start">Late Start</option>
                    <option value="suspension">Suspension</option>
                    <option value="added_activity">Added Activity</option>
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Responsibility *</label>
                  <select
                    value={formResponsibility}
                    onChange={(e) => setFormResponsibility(e.target.value)}
                    style={selectStyle}
                  >
                    <option value="employer">Employer</option>
                    <option value="contractor">Contractor</option>
                    <option value="neutral">Neutral / Force Majeure</option>
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Category</label>
                  <select
                    value={formCategory}
                    onChange={(e) => setFormCategory(e.target.value)}
                    style={selectStyle}
                  >
                    <option value="access">Access</option>
                    <option value="design">Design</option>
                    <option value="weather">Weather</option>
                    <option value="variation">Variation</option>
                    <option value="rfi">RFI</option>
                    <option value="material">Material</option>
                    <option value="subcontractor">Subcontractor</option>
                    <option value="permit">Permit</option>
                    <option value="other">Other</option>
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Duration (working days) *</label>
                  <input
                    type="number"
                    value={formDurationDays}
                    min={1}
                    onChange={(e) =>
                      setFormDurationDays(parseInt(e.target.value, 10) || 1)
                    }
                    style={inputStyle}
                  />
                </div>
              </div>

              {/* Row 3: Start Date + End Date */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr 1fr",
                  gap: "1rem",
                  marginBottom: "1rem",
                }}
              >
                <div>
                  <label style={labelStyle}>Start Date *</label>
                  <input
                    type="date"
                    value={formStartDate}
                    onChange={(e) => setFormStartDate(e.target.value)}
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>End Date (auto-calculated)</label>
                  <input
                    type="date"
                    value={
                      formStartDate && formDurationDays > 0
                        ? delayLastDayIso(
                            formStartDate,
                            formDurationDays,
                            compiledCalendar
                          )
                        : ""
                    }
                    readOnly
                    style={{
                      ...inputStyle,
                      background: "#f1f5f9",
                      color: "#475569",
                      cursor: "default",
                    }}
                  />
                </div>
                <div style={{ display: "flex", alignItems: "flex-end" }}>
                  {formStartDate && formDurationDays > 0 && (
                    <span
                      style={{
                        fontSize: 12,
                        color: "#64748b",
                        padding: "8px 0",
                      }}
                    >
                      {formDurationDays} working day{formDurationDays !== 1 ? "s" : ""} (
                      {formStartDate} to{" "}
                      {delayLastDayIso(
                        formStartDate,
                        formDurationDays,
                        compiledCalendar
                      )})
                    </span>
                  )}
                </div>
              </div>

              {/* Activity Multi-Select */}
              {/* Date-aware impactability — an activity is hidden by default
                  if the delay can't physically affect it: already complete
                  (status=COMPLETE or actualFinish set), or its planned/early
                  finish is before the delay even starts. The "Show all"
                  toggle below lets the user override. */}
              <div style={{ marginBottom: "1rem" }}>
                {/* ── Auto-suggest activities for this delay window ──
                    Backed by a deterministic server query (in-progress +
                    NOT_STARTED in window AND float < duration). One click
                    pre-fills formActivityIds with the activities that
                    will actually produce non-zero EOT. Hidden until the
                    user has typed both a start date and a duration —
                    without those the query is meaningless. */}
                {formStartDate && formDurationDays > 0 && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      marginBottom: 8,
                      padding: "8px 12px",
                      borderRadius: 6,
                      background: "#f8fafc",
                      border: "1px dashed #cbd5e1",
                      flexWrap: "wrap",
                    }}
                  >
                    <Button
                      onClick={() => void handleSuggestActivities()}
                      disabled={suggestingActivities}
                      title="Pre-fill the picker with activities the engine knows are exposed to this delay: in-progress, or NOT_STARTED with planned start in the window AND total float less than the delay duration."
                    >
                      {suggestingActivities
                        ? "Finding..."
                        : "Suggest activities for this delay"}
                    </Button>
                    {suggestionResult ? (
                      <span style={{ fontSize: 12, color: "#0f172a" }}>
                        Pre-filled <strong>{suggestionResult.totalCandidates}</strong>{" "}
                        activities ({suggestionResult.criticalCount} critical)
                        running between{" "}
                        <strong>{suggestionResult.windowStart}</strong> and{" "}
                        <strong>{suggestionResult.windowEnd}</strong>.
                        {suggestionResult.sampleCodes.length > 0 && (
                          <>
                            {" "}First few:{" "}
                            <code
                              style={{
                                fontSize: 11,
                                background: "#e2e8f0",
                                padding: "1px 4px",
                                borderRadius: 3,
                              }}
                            >
                              {suggestionResult.sampleCodes.join(", ")}
                            </code>
                          </>
                        )}
                      </span>
                    ) : (
                      <span style={{ fontSize: 12, color: "#64748b" }}>
                        Don&apos;t know which activities to pick? Click to
                        auto-fill with the activities exposed to this delay
                        window.
                      </span>
                    )}
                  </div>
                )}

                {/* ── Delay-type contextual hint ──
                    Suspension and late-start delays typically don't bind
                    to "...-01" entry-point activities (most of which are
                    already complete on a partially-progressed schedule).
                    A short nudge prevents the user from filling the form
                    with no-impact activities just because they were
                    auto-suggested. */}
                {(formDelayType === "suspension" ||
                  formDelayType === "late_start") && (
                  <div
                    style={{
                      fontSize: 11,
                      padding: "6px 10px",
                      marginBottom: 6,
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      borderRadius: 6,
                      color: "#1e40af",
                    }}
                  >
                    <strong>
                      {formDelayType === "suspension"
                        ? "Suspension"
                        : "Late-start"}{" "}
                      delays bind to active work.
                    </strong>{" "}
                    Pick activities <em>in-progress</em> or with{" "}
                    <em>planned start inside the delay window</em>{" "}
                    {formStartDate && formDurationDays > 0 && (
                      <>
                        ({formStartDate} to{" "}
                        {delayLastDayIso(
                          formStartDate,
                          formDurationDays,
                          compiledCalendar
                        )})
                      </>
                    )}{" "}
                    that are <strong>critical</strong> (or with float &lt;
                    delay duration). Use the &quot;Critical only&quot;
                    toggle on the right to filter the list.
                  </div>
                )}
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: 4,
                  }}
                >
                  <label style={{ ...labelStyle, marginBottom: 0 }}>
                    Affected Activities * ({formActivityIds.length} selected)
                  </label>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <label
                      style={{
                        fontSize: 11,
                        color: "#475569",
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        cursor: "pointer",
                      }}
                      title="By default the picker hides activities the delay can't physically impact (already complete, or planned to finish before the delay starts). Tick this to show every activity."
                    >
                      <input
                        type="checkbox"
                        checked={showAllActivitiesInPicker}
                        onChange={(e) =>
                          setShowAllActivitiesInPicker(e.target.checked)
                        }
                      />
                      Show all (incl. completed)
                    </label>
                    <label
                      style={{
                        fontSize: 11,
                        color: "#dc2626",
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        cursor: "pointer",
                        fontWeight: showCriticalOnly ? 700 : 400,
                      }}
                      title={`Restrict to critical / near-critical activities (totalFloat ≤ ${NEAR_CRITICAL_FLOAT_DAYS}d). A delay that hits only loose-float activities won't move the project finish — picking critical activities is what produces a real Net EOT.`}
                    >
                      <input
                        type="checkbox"
                        checked={showCriticalOnly}
                        onChange={(e) =>
                          setShowCriticalOnly(e.target.checked)
                        }
                      />
                      Critical only (≤{NEAR_CRITICAL_FLOAT_DAYS}d float)
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        setFormActivityIds(
                          activities
                            .filter((a) => {
                              if (
                                !showAllActivitiesInPicker &&
                                !isActivityImpactableBy(a, formStartDate, formDurationDays)
                              )
                                return false;
                              if (
                                showCriticalOnly &&
                                (a.totalFloat ?? 999999) > NEAR_CRITICAL_FLOAT_DAYS
                              )
                                return false;
                              return true;
                            })
                            .map((a) => a.id)
                        )
                      }
                      style={{
                        fontSize: 11,
                        padding: "2px 8px",
                        border: "1px solid #cbd5e1",
                        borderRadius: 4,
                        background: "#f8fafc",
                        cursor: "pointer",
                        color: "#475569",
                      }}
                    >
                      Select All
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormActivityIds([])}
                      style={{
                        fontSize: 11,
                        padding: "2px 8px",
                        border: "1px solid #cbd5e1",
                        borderRadius: 4,
                        background: "#f8fafc",
                        cursor: "pointer",
                        color: "#475569",
                      }}
                    >
                      Clear
                    </button>
                  </div>
                </div>
                {aiActivityLoading && (
                  <div
                    style={{
                      fontSize: 12,
                      color: "#3b82f6",
                      marginBottom: 4,
                      fontWeight: 600,
                    }}
                  >
                    {selectedScopeLabel
                      ? `AI is refining activities within "${selectedScopeLabel}"...`
                      : "AI is analyzing your schedule to suggest affected activities..."}
                  </div>
                )}
                {!aiActivityLoading && aiActivityReasoning && (
                  <div
                    style={{
                      fontSize: 11,
                      color: "#3b82f6",
                      marginBottom: 4,
                      fontStyle: "italic",
                      padding: "6px 10px",
                      background: "#eff6ff",
                      borderRadius: 6,
                      border: "1px solid #bfdbfe",
                    }}
                  >
                    <strong>AI Suggestion:</strong> {aiActivityReasoning}
                    <span style={{ color: "#64748b", marginLeft: 4 }}>
                      — You can adjust the selection below.
                    </span>
                  </div>
                )}
                {!aiActivityLoading && formName && formActivityIds.length > 0 && !aiActivityReasoning && (
                  <div
                    style={{
                      fontSize: 11,
                      color: "#3b82f6",
                      marginBottom: 4,
                      fontStyle: "italic",
                    }}
                  >
                    Auto-populated from &quot;{formName}&quot; template. You can
                    adjust the selection below.
                  </div>
                )}
                {(() => {
                  const passesWindow = (a: Activity) =>
                    showAllActivitiesInPicker ||
                    isActivityImpactableBy(a, formStartDate, formDurationDays);
                  const passesCritical = (a: Activity) =>
                    !showCriticalOnly ||
                    (a.totalFloat ?? 999999) <= NEAR_CRITICAL_FLOAT_DAYS;
                  const visible = activities.filter(
                    (a) => passesWindow(a) && passesCritical(a)
                  ).length;
                  const hidden = activities.length - visible;
                  if (hidden === 0 && !showCriticalOnly) return null;
                  const windowMsg = (() => {
                    if (!formStartDate) return "already complete";
                    if (formDurationDays && formDurationDays > 0) {
                      const endIso = delayWindowEndIso(
                        formStartDate,
                        formDurationDays,
                        compiledCalendar
                      );
                      return `complete, finished before ${formStartDate.slice(0, 10)}, or planned to start after ${endIso.slice(0, 10)}`;
                    }
                    return `complete or planned to finish before ${formStartDate.slice(0, 10)}`;
                  })();
                  const reasons: string[] = [];
                  if (!showAllActivitiesInPicker) reasons.push(windowMsg);
                  if (showCriticalOnly)
                    reasons.push(`float > ${NEAR_CRITICAL_FLOAT_DAYS}d`);
                  return (
                    <div
                      style={{
                        fontSize: 11,
                        color: "#475569",
                        marginBottom: 4,
                        fontStyle: "italic",
                      }}
                    >
                      Showing {visible} of {activities.length} activities
                      {hidden > 0 && (
                        <>
                          {" — "}
                          {hidden} hidden ({reasons.join(" · ")})
                        </>
                      )}
                    </div>
                  );
                })()}
                <div
                  style={{
                    maxHeight: 200,
                    overflowY: "auto",
                    border: "1px solid #cbd5e1",
                    borderRadius: 8,
                    padding: 8,
                    opacity: aiActivityLoading ? 0.5 : 1,
                  }}
                >
                  {activities
                    .filter((a) => {
                      if (
                        !showAllActivitiesInPicker &&
                        !isActivityImpactableBy(a, formStartDate, formDurationDays)
                      )
                        return false;
                      if (
                        showCriticalOnly &&
                        (a.totalFloat ?? 999999) > NEAR_CRITICAL_FLOAT_DAYS
                      )
                        return false;
                      return true;
                    })
                    .map((a) => (
                      <label
                        key={a.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          padding: "4px 8px",
                          cursor: "pointer",
                          borderRadius: 4,
                          background: formActivityIds.includes(a.id)
                            ? "#eff6ff"
                            : "transparent",
                          fontSize: 13,
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={formActivityIds.includes(a.id)}
                          onChange={() => toggleActivity(a.id)}
                        />
                        <code style={{ fontWeight: 600 }}>{a.code}</code>
                        <span>{a.name}</span>
                        <span className="muted" style={{ marginLeft: "auto" }}>
                          {a.duration}d, TF=
                          {a.totalFloat ?? 0}d
                          {a.isCritical ? (
                            <span
                              style={{ color: "#dc2626", fontWeight: 600 }}
                            >
                              {" "}
                              CRIT
                            </span>
                          ) : null}
                        </span>
                      </label>
                    ))}
                </div>
              </div>

              <div style={{ display: "flex", gap: 8 }}>
                <Button
                  onClick={() => handleSaveClicked()}
                  disabled={
                    isSaving ||
                    (!formName || (formName === "Custom Event" && !formCustomName)) ||
                    !formStartDate ||
                    formActivityIds.length === 0
                  }
                >
                  {isSaving
                    ? "Saving..."
                    : editingEventId
                      ? "Save Changes"
                      : "Create Delay Event"}
                </Button>
                <Button
                  onClick={() => {
                    resetForm();
                    setShowForm(false);
                  }}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}

          {/* Event List */}
          {delayEvents.length === 0 ? (
            <div className="card" style={{ textAlign: "center", padding: 40 }}>
              <h3 style={{ color: "#64748b" }}>No delay events yet</h3>
              <p className="muted">
                Add delay events to activities to perform SCL Protocol Time
                Impact Analysis
              </p>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {delayEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="card"
                  style={{
                    borderLeft: `4px solid ${
                      ev.responsibility === "employer"
                        ? "#dc2626"
                        : ev.responsibility === "contractor"
                        ? "#ea580c"
                        : "#64748b"
                    }`,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "flex-start",
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 15 }}>
                        {ev.name}
                      </div>
                      {ev.description && (
                        <div className="muted" style={{ fontSize: 13 }}>
                          {ev.description}
                        </div>
                      )}
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <span
                        className="status-badge"
                        style={{
                          background:
                            ev.responsibility === "employer"
                              ? "#fecaca"
                              : ev.responsibility === "contractor"
                              ? "#fed7aa"
                              : "#e0e7ff",
                          color:
                            ev.responsibility === "employer"
                              ? "#dc2626"
                              : ev.responsibility === "contractor"
                              ? "#ea580c"
                              : "#4338ca",
                        }}
                      >
                        {ev.responsibility}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleEditEvent(ev)}
                        style={{
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#0f172a",
                          cursor: "pointer",
                          fontSize: 12,
                          fontWeight: 600,
                          padding: "4px 10px",
                          borderRadius: 6,
                        }}
                        title="Edit delay event"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteEvent(ev)}
                        style={{
                          border: "1px solid #fecaca",
                          background: "#ffffff",
                          color: "#b91c1c",
                          cursor: "pointer",
                          fontSize: 12,
                          fontWeight: 600,
                          padding: "4px 10px",
                          borderRadius: 6,
                        }}
                        title="Delete delay event"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      gap: 16,
                      marginTop: 8,
                      fontSize: 13,
                      flexWrap: "wrap",
                    }}
                  >
                    <span>
                      Type:{" "}
                      <strong>
                        {ev.delayType.replace(/_/g, " ")}
                      </strong>
                    </span>
                    <span>
                      Category: <strong>{ev.category}</strong>
                    </span>
                    <span>
                      Start: <strong>{ev.startDate}</strong>
                    </span>
                    <span>
                      Duration: <strong>{ev.durationDays}d</strong>
                    </span>
                    {ev.affectedActivityIds &&
                      ev.affectedActivityIds.length > 0 && (
                        <span>
                          Activities:{" "}
                          <strong>{ev.affectedActivityIds.length}</strong>
                        </span>
                      )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {/* ── Impact Analysis Tab ── */}
      {activeTab === "results" && (
        <>
          {!tiaResult ? (
            <div className="card" style={{ textAlign: "center", padding: 40 }}>
              <h3 style={{ color: "#64748b" }}>No TIA results yet</h3>
              <p className="muted">
                Run Time Impact Analysis from the Delay Events tab to see
                results
              </p>
            </div>
          ) : (
            <>
              {tiaResult.warnings && tiaResult.warnings.length > 0 && (
                <div
                  className="card"
                  style={{
                    marginBottom: "1rem",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    padding: "10px 14px",
                  }}
                >
                  <strong style={{ fontSize: 13, color: "#92400e" }}>
                    ⚠ {tiaResult.warnings.length === 1 ? "Warning" : `${tiaResult.warnings.length} warnings`}
                  </strong>
                  <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                    {tiaResult.warnings.map((w, i) => (
                      <li key={i} style={{ fontSize: 12.5, color: "#92400e" }}>
                        {w}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {(tiaResult.dataDateSource === "baseline_overlay" ||
                tiaResult.dataDateSource === "none" ||
                tiaResult.dataDateSource === "derived_actuals") && (
                <div
                  className="card"
                  style={{
                    marginBottom: "1rem",
                    background: "#eff6ff",
                    border: "1px solid #bfdbfe",
                    padding: "10px 14px",
                    fontSize: 12.5,
                    color: "#1e40af",
                  }}
                >
                  ℹ{" "}
                  {tiaResult.dataDateSource === "baseline_overlay" ? (
                    "TIA ran as-planned against the baseline snapshot; no data date was applied and actuals were not used."
                  ) : tiaResult.dataDateSource === "none" ? (
                    "No progress is recorded; the schedule ran as-planned with no data date."
                  ) : (
                    <>
                      TIA scheduled remaining work from data date <strong>{tiaResult.dataDate}</strong> (derived from
                      recorded actuals).
                    </>
                  )}
                </div>
              )}
              {/* Summary Row */}
              <div
                className="row"
                style={{ gap: "1rem", marginBottom: "1.5rem" }}
              >
                <div
                  className="card"
                  style={{ flex: 1, textAlign: "center" }}
                >
                  <div style={{ fontSize: 13, color: "#64748b" }}>
                    Baseline Finish
                  </div>
                  <div style={{ fontSize: "1.25rem", fontWeight: 700 }}>
                    {tiaResult.baselineFinish ?? "—"}
                  </div>
                </div>
                <div
                  className="card"
                  style={{ flex: 1, textAlign: "center" }}
                >
                  <div style={{ fontSize: 13, color: "#64748b" }}>
                    Impacted Finish
                  </div>
                  <div
                    style={{
                      fontSize: "1.25rem",
                      fontWeight: 700,
                      color: "#dc2626",
                    }}
                  >
                    {tiaResult.impactedFinish ?? "—"}
                  </div>
                </div>
                <div
                  className="card"
                  style={{ flex: 1, textAlign: "center" }}
                  title="Sum of impact_days across every event (employer + contractor + neutral). This is the raw project-finish movement caused by all events combined, not the EOT entitlement."
                >
                  <div style={{ fontSize: 13, color: "#64748b" }}>
                    Total Delay
                  </div>
                  <div style={{ fontSize: "1.25rem", fontWeight: 700 }}>
                    {tiaResult.totalEmployerDelay +
                      tiaResult.totalContractorDelay +
                      tiaResult.totalNeutralDelay}
                    d
                  </div>
                </div>
                <div
                  className="card"
                  style={{
                    flex: 1,
                    textAlign: "center",
                    background:
                      tiaResult.netEot > 0 ? "#fef3c7" : "#f0fdf4",
                    border:
                      tiaResult.netEot > 0 ? "1px solid #fde68a" : undefined,
                  }}
                  title="Net EOT = employer + neutral delays per SCL Protocol. Same number shown on the Critical Path Impact, Waterfall, and EOT Summary tabs."
                >
                  <div style={{ fontSize: 13, color: "#a16207" }}>
                    Net EOT
                  </div>
                  <div
                    style={{
                      fontSize: "1.25rem",
                      fontWeight: 700,
                      color: tiaResult.netEot > 0 ? "#a16207" : "#16a34a",
                    }}
                  >
                    {tiaResult.netEot > 0 ? `+${tiaResult.netEot}d` : "0d"}
                  </div>
                </div>
              </div>

              {/* Per-Event Impact Cards */}
              <h3 style={{ marginBottom: "1rem" }}>
                Per-Event Impact Analysis
              </h3>
              {tiaResult.delayImpacts.map((di, idx) => (
                <div
                  key={idx}
                  className="card"
                  style={{
                    marginBottom: 12,
                    borderLeft: `4px solid ${
                      di.responsibility === "employer"
                        ? "#dc2626"
                        : di.responsibility === "contractor"
                        ? "#ea580c"
                        : "#64748b"
                    }`,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "flex-start",
                      marginBottom: 8,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 15 }}>
                        {di.delay_event_name}
                      </div>
                      <div style={{ fontSize: 12, color: "#64748b" }}>
                        {di.delay_type.replace(/_/g, " ")} | {di.category} |{" "}
                        {di.start_date} | {di.duration_days}d
                      </div>
                    </div>
                    <div style={{ textAlign: "right" }}>
                      {di.impact_days > 0 ? (
                        <span
                          style={{
                            fontSize: "1.5rem",
                            fontWeight: 700,
                            color: "#dc2626",
                          }}
                        >
                          +{di.impact_days}d
                        </span>
                      ) : (
                        <span
                          style={{
                            fontSize: "1.5rem",
                            fontWeight: 700,
                            color: "#16a34a",
                          }}
                        >
                          0d
                        </span>
                      )}
                      {di.eot_entitled > 0 && (
                        <div style={{ fontSize: 12, color: "#16a34a", fontWeight: 600 }}>
                          EOT: +{di.eot_entitled}d
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Impact Details Grid */}
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(4, 1fr)",
                      gap: 8,
                      marginBottom: 8,
                      fontSize: 13,
                    }}
                  >
                    <div
                      style={{
                        background: "#f1f5f9",
                        padding: "6px 10px",
                        borderRadius: 6,
                      }}
                    >
                      <div style={{ color: "#64748b", fontSize: 11 }}>
                        Finish Before
                      </div>
                      <div style={{ fontWeight: 600 }}>
                        {di.project_finish_before ?? "—"}
                      </div>
                    </div>
                    <div
                      style={{
                        background: "#f1f5f9",
                        padding: "6px 10px",
                        borderRadius: 6,
                      }}
                    >
                      <div style={{ color: "#64748b", fontSize: 11 }}>
                        Finish After
                      </div>
                      <div
                        style={{
                          fontWeight: 600,
                          color: di.impact_days > 0 ? "#dc2626" : "#16a34a",
                        }}
                      >
                        {di.project_finish_after ?? "—"}
                      </div>
                    </div>
                    <div
                      style={{
                        background: "#f1f5f9",
                        padding: "6px 10px",
                        borderRadius: 6,
                      }}
                    >
                      <div style={{ color: "#64748b", fontSize: 11 }}>
                        Float Before
                      </div>
                      <div style={{ fontWeight: 600 }}>
                        {di.float_before ?? 0}d
                      </div>
                    </div>
                    <div
                      style={{
                        background: "#f1f5f9",
                        padding: "6px 10px",
                        borderRadius: 6,
                      }}
                    >
                      <div style={{ color: "#64748b", fontSize: 11 }}>
                        Float Consumed
                      </div>
                      <div style={{ fontWeight: 600 }} title="float_consumed is the conservative (minimum-based) figure. The range shows the spread when affected activities carry heterogeneous float.">
                        {di.float_consumed_min != null &&
                        di.float_consumed_max != null &&
                        di.float_consumed_min !== di.float_consumed_max
                          ? `${di.float_consumed_min}d–${di.float_consumed_max}d`
                          : `${di.float_consumed}d`}
                      </div>
                    </div>
                  </div>

                  {/* Affected Activities */}
                  <div style={{ fontSize: 12, marginBottom: 6 }}>
                    <span style={{ color: "#64748b" }}>Activities: </span>
                    {di.affected_activity_codes.map((code, i) => (
                      <code
                        key={i}
                        style={{
                          background: "#f1f5f9",
                          padding: "2px 6px",
                          borderRadius: 4,
                          marginRight: 4,
                          fontSize: 11,
                        }}
                      >
                        {code}
                      </code>
                    ))}
                    {di.was_critical && (
                      <span
                        style={{
                          color: "#dc2626",
                          fontWeight: 600,
                          marginLeft: 4,
                        }}
                      >
                        (Critical Path)
                      </span>
                    )}
                  </div>

                  {/* Concurrency Note */}
                  {di.concurrency_note && (
                    <div
                      style={{
                        background: "#fefce8",
                        padding: "6px 10px",
                        borderRadius: 6,
                        fontSize: 12,
                        marginBottom: 6,
                        color: "#854d0e",
                      }}
                    >
                      {di.concurrency_note}
                    </div>
                  )}

                  {/* Narrative */}
                  <div
                    style={{
                      background: "#f8fafc",
                      padding: "8px 12px",
                      borderRadius: 6,
                      fontSize: 12,
                      lineHeight: 1.6,
                      color: "#334155",
                      borderLeft: "3px solid #94a3b8",
                    }}
                  >
                    {di.narrative}
                  </div>

                  {/* ── No-impact breakdown card ──
                      When impact_days = 0 we render a structured count
                      of WHY each selected activity didn't push the
                      finish. The Python engine tags each activity with
                      `no_impact_reason`; we group + count here. Far
                      more useful than the prose narrative when the
                      user's selection was wrong (most common: they
                      picked "...-01" entry-point milestones that are
                      already complete on a partially-progressed
                      schedule). */}
                  {di.activity_impacts &&
                    di.activity_impacts.length > 0 &&
                    di.impact_days === 0 &&
                    (() => {
                      const buckets = new Map<NoImpactReason, BackendActivityImpact[]>();
                      for (const ai of di.activity_impacts) {
                        const k = (ai.no_impact_reason ?? "unknown") as NoImpactReason;
                        if (!buckets.has(k)) buckets.set(k, []);
                        buckets.get(k)!.push(ai);
                      }
                      const entries = NO_IMPACT_REASON_ORDER
                        .map((r) => [r, buckets.get(r) ?? []] as const)
                        .filter(([, list]) => list.length > 0);
                      if (entries.length === 0) return null;
                      const total = di.activity_impacts.length;
                      return (
                        <div
                          style={{
                            marginTop: 10,
                            padding: 10,
                            borderRadius: 6,
                            border: "1px solid #e2e8f0",
                            background: "#f8fafc",
                          }}
                        >
                          <div
                            style={{
                              fontSize: 12,
                              fontWeight: 700,
                              color: "#0f172a",
                              marginBottom: 6,
                            }}
                          >
                            Why this delay produced 0d impact
                          </div>
                          <div
                            style={{
                              fontSize: 12,
                              color: "#475569",
                              marginBottom: 8,
                            }}
                          >
                            Of {total} selected activities, none pushed the
                            project finish. Breakdown by reason:
                          </div>
                          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            {entries.map(([reason, list]) => {
                              const color = NO_IMPACT_REASON_COLOR[reason];
                              const sample = list
                                .slice(0, 4)
                                .map((a) => a.code)
                                .join(", ");
                              const more =
                                list.length > 4 ? ` (+${list.length - 4} more)` : "";
                              return (
                                <div
                                  key={reason}
                                  style={{
                                    display: "grid",
                                    gridTemplateColumns: "32px 1fr",
                                    gap: 8,
                                    fontSize: 12,
                                    alignItems: "baseline",
                                  }}
                                >
                                  <span
                                    style={{
                                      fontWeight: 700,
                                      color,
                                      textAlign: "right",
                                    }}
                                  >
                                    {list.length}
                                  </span>
                                  <span style={{ color: "#1e293b" }}>
                                    {NO_IMPACT_REASON_LABELS[reason]}{" "}
                                    <span style={{ color: "#94a3b8" }}>
                                      — {sample}
                                      {more}
                                    </span>
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                          <div
                            style={{
                              fontSize: 11,
                              color: "#64748b",
                              marginTop: 8,
                              fontStyle: "italic",
                            }}
                          >
                            For a non-zero EOT, re-pick activities that are
                            in-progress or NOT-STARTED with a planned start
                            inside the delay window AND total float less than
                            the delay duration.
                          </div>
                        </div>
                      );
                    })()}

                  {/* ── Per-activity breakdown ──
                      Shows pre/post ES + working-day shift + pinned
                      reason for every affected activity. Lets the user
                      see exactly why a delay produced its EOT result —
                      no more guessing what "0 of N rescheduled" means. */}
                  {di.activity_impacts && di.activity_impacts.length > 0 && (
                    <div style={{ marginTop: 8 }}>
                      <button
                        type="button"
                        onClick={() => {
                          setExpandedActImpactIdx((prev) => {
                            const next = new Set(prev);
                            if (next.has(idx)) next.delete(idx);
                            else next.add(idx);
                            return next;
                          });
                        }}
                        style={{
                          background: "transparent",
                          border: "none",
                          color: "#3b82f6",
                          cursor: "pointer",
                          fontSize: 12,
                          padding: 0,
                          fontWeight: 600,
                        }}
                      >
                        {expandedActImpactIdx.has(idx) ? "▼" : "▶"}{" "}
                        Per-activity breakdown ({di.activity_impacts.length})
                      </button>
                      {expandedActImpactIdx.has(idx) && (
                        <div
                          style={{
                            marginTop: 6,
                            border: "1px solid #e2e8f0",
                            borderRadius: 6,
                            overflow: "hidden",
                            fontSize: 11,
                          }}
                        >
                          <div
                            style={{
                              display: "grid",
                              gridTemplateColumns:
                                "1.4fr 0.7fr 1fr 1fr 0.6fr 0.6fr 0.6fr 1.5fr",
                              gap: 0,
                              background: "#f1f5f9",
                              fontWeight: 700,
                              padding: "6px 8px",
                              color: "#475569",
                            }}
                          >
                            <div>Activity</div>
                            <div>Status</div>
                            {/* Not "Pre/Post ES": for an in-progress activity
                                these are the start of its REMAINING work, not
                                its early start, because the early start is the
                                historic actual and cannot move. Labelling them
                                ES would put a date in a claim document that
                                contradicts the activity's own actual start. */}
                            <div title="Start of the remaining work — the date a delay can actually move. For activities not yet started this is the early start.">
                              Movable start (before)
                            </div>
                            <div title="Start of the remaining work after the delay is applied.">
                              Movable start (after)
                            </div>
                            <div style={{ textAlign: "right" }}>Moved</div>
                            <div style={{ textAlign: "right" }}>TF→</div>
                            <div style={{ textAlign: "right" }}>Used</div>
                            <div>Why pinned (if not moved)</div>
                          </div>
                          {di.activity_impacts.map((ai) => {
                            const moved = ai.moved_days !== 0;
                            return (
                              <div
                                key={ai.id}
                                style={{
                                  display: "grid",
                                  gridTemplateColumns:
                                    "1.4fr 0.7fr 1fr 1fr 0.6fr 0.6fr 0.6fr 1.5fr",
                                  gap: 0,
                                  padding: "5px 8px",
                                  borderTop: "1px solid #f1f5f9",
                                  background: moved
                                    ? "#fffbeb"
                                    : "transparent",
                                }}
                              >
                                <div
                                  style={{
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                  title={ai.name}
                                >
                                  <code style={{ fontWeight: 600 }}>
                                    {ai.code}
                                  </code>{" "}
                                  <span style={{ color: "#64748b" }}>
                                    {ai.name}
                                  </span>
                                </div>
                                <div
                                  style={{
                                    color:
                                      isActivityComplete(ai)
                                        ? "#16a34a"
                                        : (ai.status ?? "").toUpperCase() === "IN_PROGRESS"
                                          ? "#3b82f6"
                                          : "#475569",
                                    fontWeight: 600,
                                    fontSize: 10,
                                  }}
                                >
                                  {ai.status}
                                </div>
                                <div style={{ fontVariantNumeric: "tabular-nums" }}>
                                  {ai.pre_early_start ?? "—"}
                                </div>
                                <div
                                  style={{
                                    fontVariantNumeric: "tabular-nums",
                                    color: moved ? "#dc2626" : "inherit",
                                    fontWeight: moved ? 600 : 400,
                                  }}
                                >
                                  {ai.post_early_start ?? "—"}
                                </div>
                                <div
                                  style={{
                                    textAlign: "right",
                                    fontVariantNumeric: "tabular-nums",
                                    color: moved ? "#dc2626" : "#94a3b8",
                                    fontWeight: moved ? 700 : 400,
                                  }}
                                >
                                  {moved
                                    ? `+${ai.moved_days}d`
                                    : "—"}
                                </div>
                                <div
                                  style={{
                                    textAlign: "right",
                                    fontVariantNumeric: "tabular-nums",
                                    color:
                                      ai.post_total_float < 0
                                        ? "#dc2626"
                                        : "#64748b",
                                  }}
                                >
                                  {ai.pre_total_float}→{ai.post_total_float}
                                </div>
                                <div
                                  style={{
                                    textAlign: "right",
                                    fontVariantNumeric: "tabular-nums",
                                    color: ai.float_consumed > 0 ? "#b45309" : "#94a3b8",
                                  }}
                                >
                                  {ai.float_consumed > 0
                                    ? `${ai.float_consumed}d`
                                    : "—"}
                                </div>
                                <div
                                  style={{
                                    color: "#64748b",
                                    fontStyle: ai.pinned_reason
                                      ? "italic"
                                      : "normal",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                  }}
                                  title={ai.pinned_reason ?? ""}
                                >
                                  {moved
                                    ? ""
                                    : ai.pinned_reason
                                      ? ai.pinned_reason.length > 60
                                        ? ai.pinned_reason.slice(0, 60) + "…"
                                        : ai.pinned_reason
                                      : "—"}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </>
          )}
        </>
      )}

      {/* ── Critical Path Impact Tab ── */}
      {activeTab === "gantt" && (
        <>
          {/* Event selector — multi-select chip picker */}
          {(() => {
            const validEvents = delayEvents.filter((e) =>
              previewableEventIds.includes(e.id)
            );
            const allIds = validEvents.map((e) => e.id);
            // The engine analyses every event, so with a result on screen
            // the picker is locked and shows the full set it covers.
            const pickerLocked = tiaResult !== null;
            const shownIds = effectiveGanttEventIds;
            const allSelected =
              allIds.length > 0 &&
              allIds.every((id) => shownIds.includes(id));
            const noneSelected = shownIds.length === 0;
            return (
              <div className="card" style={{ marginBottom: "1rem" }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 12,
                    marginBottom: 10,
                    flexWrap: "wrap",
                  }}
                >
                  <label style={{ fontWeight: 600, fontSize: 13 }}>
                    Preview Delay Events
                    <span
                      style={{
                        marginLeft: 6,
                        color: "#64748b",
                        fontWeight: 500,
                      }}
                    >
                      ({shownIds.filter((id) => allIds.includes(id)).length}/
                      {validEvents.length} selected)
                    </span>
                  </label>
                  <div style={{ display: "flex", gap: 6, marginLeft: "auto" }}>
                    <button
                      type="button"
                      onClick={() => setGanttEventIds(allIds)}
                      disabled={
                        pickerLocked || allSelected || allIds.length === 0
                      }
                      style={{
                        padding: "4px 10px",
                        fontSize: 11,
                        fontWeight: 600,
                        border: "1px solid #e2e8f0",
                        background: allSelected ? "#f1f5f9" : "#fff",
                        color: "#475569",
                        borderRadius: 6,
                        cursor:
                          pickerLocked || allSelected || allIds.length === 0
                            ? "not-allowed"
                            : "pointer",
                        opacity:
                          pickerLocked || allSelected || allIds.length === 0
                            ? 0.5
                            : 1,
                      }}
                    >
                      Select all
                    </button>
                    <button
                      type="button"
                      onClick={() => setGanttEventIds([])}
                      disabled={pickerLocked || noneSelected}
                      style={{
                        padding: "4px 10px",
                        fontSize: 11,
                        fontWeight: 600,
                        border: "1px solid #e2e8f0",
                        background: "#fff",
                        color: "#475569",
                        borderRadius: 6,
                        cursor:
                          pickerLocked || noneSelected
                            ? "not-allowed"
                            : "pointer",
                        opacity: pickerLocked || noneSelected ? 0.5 : 1,
                      }}
                    >
                      Clear
                    </button>
                  </div>
                </div>
                {pickerLocked && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      marginBottom: 10,
                      padding: "6px 10px",
                      fontSize: 11,
                      color: "#1e40af",
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      borderRadius: 6,
                      flexWrap: "wrap",
                    }}
                  >
                    <span>
                      The engine analysis covers all events. Clear the result
                      to preview a subset.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        // Manual clear must not trigger the Gantt auto-run.
                        tiaAutoRunAttemptedRef.current = true;
                        clearTiaResult();
                      }}
                      style={{
                        marginLeft: "auto",
                        padding: "4px 10px",
                        fontSize: 11,
                        fontWeight: 600,
                        border: "1px solid #bfdbfe",
                        background: "#fff",
                        color: "#1e40af",
                        borderRadius: 6,
                        cursor: "pointer",
                      }}
                    >
                      Clear result
                    </button>
                  </div>
                )}
                {validEvents.length === 0 ? (
                  <div
                    style={{
                      padding: "8px 0",
                      fontSize: 12,
                      color: "#64748b",
                    }}
                  >
                    No eligible delay events. Create one on the Delay Events tab.
                  </div>
                ) : (
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: 6,
                    }}
                  >
                    {validEvents.map((e) => {
                      const checked = shownIds.includes(e.id);
                      const respColor =
                        e.responsibility === "employer"
                          ? "#dc2626"
                          : e.responsibility === "contractor"
                          ? "#ea580c"
                          : "#64748b";
                      return (
                        <button
                          key={e.id}
                          type="button"
                          disabled={pickerLocked}
                          onClick={() => {
                            setGanttEventIds((prev) =>
                              prev.includes(e.id)
                                ? prev.filter((x) => x !== e.id)
                                : [...prev, e.id]
                            );
                          }}
                          style={{
                            padding: "6px 12px",
                            fontSize: 11,
                            border: `1px solid ${
                              checked ? respColor : "#e2e8f0"
                            }`,
                            background: checked ? "#fff7ed" : "#fff",
                            color: checked ? "#0f172a" : "#475569",
                            borderRadius: 14,
                            cursor: pickerLocked ? "not-allowed" : "pointer",
                            opacity: pickerLocked ? 0.6 : 1,
                            fontWeight: checked ? 700 : 500,
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            transition: "all 120ms",
                          }}
                          title={`${e.name}\n${e.delayType.replace(/_/g, " ")} · ${e.durationDays}d · ${e.responsibility}`}
                        >
                          <span
                            style={{
                              width: 12,
                              height: 12,
                              borderRadius: 3,
                              border: `1.5px solid ${
                                checked ? respColor : "#cbd5e1"
                              }`,
                              background: checked ? respColor : "#fff",
                              color: "#fff",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              fontSize: 9,
                              fontWeight: 900,
                              lineHeight: 1,
                            }}
                          >
                            {checked ? "✓" : ""}
                          </span>
                          <span
                            style={{
                              maxWidth: 200,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {e.name}
                          </span>
                          <span
                            style={{
                              color: respColor,
                              fontSize: 10,
                              fontWeight: 600,
                            }}
                          >
                            {e.durationDays}d
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {!pickerLocked && (
                  <p
                    className="muted"
                    style={{ fontSize: 11, marginTop: 10, marginBottom: 0 }}
                  >
                    Client-side CPM preview using the project working-day
                    calendar ({workCalendar.name}). Multiple events stack onto a
                    single scenario. For a full forensic TIA report, run the
                    engine on the Delay Events tab.
                  </p>
                )}
              </div>
            );
          })()}

          {!ganttData || !ganttSimResult ? (
            <div
              className="card"
              style={{ textAlign: "center", padding: 40 }}
            >
              <h3 style={{ color: "#64748b" }}>
                {delayEvents.length === 0
                  ? "No delay events yet"
                  : "Select a delay event to preview"}
              </h3>
              <p className="muted">
                {delayEvents.length === 0
                  ? "Create a delay event first to see how it shifts the critical path"
                  : dependencies.length === 0
                  ? "No dependencies loaded — the simulator needs the dependency network to compute impact"
                  : "Choose a delay event above to see how the critical path moves"}
              </p>
            </div>
          ) : (
            (() => {
              const {
                rows,
                minMs,
                maxMs,
                baselineFinishMs,
                scenarioFinishMs,
                baselineFinish,
                projectFinish,
                deltaDays,
                criticalIdsAdded,
                criticalIdsRemoved,
              } = ganttData;

              // Timeline with 3% padding (min 1 day) on each side
              const rawSpan = maxMs - minMs;
              const pad = Math.max(rawSpan * 0.03, 86400000);
              const tMin = minMs - pad;
              const tSpan = rawSpan + pad * 2;
              const toPct = (ms: number) => ((ms - tMin) / tSpan) * 100;

              // 6 evenly-spaced date ticks
              const tickCount = 6;
              const ticks: { label: string; pct: number }[] = [];
              for (let i = 0; i <= tickCount; i++) {
                const t = tMin + (tSpan * i) / tickCount;
                ticks.push({
                  label: toLocalIso(new Date(t)),
                  pct: (i / tickCount) * 100,
                });
              }

              const rowHeight = 42;
              const headerHeight = 30;
              const fmtDate = (ms: number) =>
                toLocalIso(new Date(ms));

              const buildTooltip = (
                row: (typeof rows)[number]
              ): React.ReactNode => {
                const statusText =
                  row.status === "shifted"
                    ? (() => {
                        const parts: string[] = [];
                        if (row.shiftDays !== 0) {
                          // Not "start": the backend measures this against
                          // the start of REMAINING work, so an in-progress
                          // activity can shift while the bar it is drawn on
                          // begins at an actual start that never moves.
                          parts.push(
                            `${row.shiftDays > 0 ? "+" : ""}${row.shiftDays}d`
                          );
                        }
                        if (row.durationDelta !== 0) {
                          parts.push(
                            `duration ${row.durationDelta > 0 ? "+" : ""}${row.durationDelta}d`
                          );
                        }
                        return parts.join(", ");
                      })()
                    : row.status === "newly-critical"
                    ? "NEWLY CRITICAL"
                    : row.status === "no-longer-critical"
                    ? "NO LONGER CRITICAL"
                    : row.status === "affected"
                    ? "delay applied, absorbed by float (no date change)"
                    : "unchanged";

                const labelStyle = {
                  color: "#94a3b8",
                  fontWeight: 600 as const,
                  marginRight: 6,
                };

                return (
                  <>
                    <div
                      style={{
                        fontWeight: 700,
                        fontSize: 12,
                        color: "#f8fafc",
                        marginBottom: 2,
                        wordBreak: "break-word",
                      }}
                    >
                      {row.code} — {row.name}
                    </div>
                    <div
                      style={{
                        fontSize: 10,
                        color: "#cbd5e1",
                        marginBottom: 8,
                      }}
                    >
                      {row.onCriticalPath ? "on critical path" : "non-critical"}
                      {row.isDirectlyAffected
                        ? " · directly affected by delay"
                        : ""}
                    </div>
                    {row.baseline && (
                      <div style={{ marginBottom: 3 }}>
                        <span style={labelStyle}>Baseline</span>
                        {fmtDate(row.baseline.startMs)} →{" "}
                        {fmtDate(row.baseline.finishMs)}{" "}
                        <span style={{ color: "#94a3b8" }}>
                          ({row.baseline.durationDays}d)
                        </span>
                      </div>
                    )}
                    {row.scenario && (
                      <div style={{ marginBottom: 3 }}>
                        <span style={labelStyle}>Scenario</span>
                        {fmtDate(row.scenario.startMs)} →{" "}
                        {fmtDate(row.scenario.finishMs)}{" "}
                        <span style={{ color: "#94a3b8" }}>
                          ({row.scenario.durationDays}d)
                        </span>
                      </div>
                    )}
                    <div style={{ marginTop: 6 }}>
                      <span style={labelStyle}>Status</span>
                      {statusText}
                    </div>
                  </>
                );
              };

              return (
                <div className="card">
                  {/* Header */}
                  <div style={{ marginBottom: "1rem" }}>
                    <h3 style={{ margin: 0, marginBottom: 4 }}>
                      Critical Path Impact
                    </h3>
                    <p
                      className="muted"
                      style={{ fontSize: 12, margin: 0 }}
                    >
                      Rows are scoped to the critical path: activities that
                      were critical in the baseline plus any that became
                      critical after the delays landed (newly-critical).
                      Completed activities are excluded. The{" "}
                      <strong style={{ color: "#475569" }}>grey bar</strong>{" "}
                      is the baseline position; the{" "}
                      <strong style={{ color: "#dc2626" }}>red bar</strong>{" "}
                      is the position after the delay cascades. Hover any bar
                      for details.
                    </p>
                    <p
                      className="muted"
                      style={{
                        fontSize: 11,
                        margin: "6px 0 0",
                        padding: "6px 10px",
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        borderRadius: 6,
                        lineHeight: 1.5,
                      }}
                    >
                      <strong>Methodology:</strong> this preview runs the SCL
                      Protocol iterative method client-side — every selected
                      event is applied chronologically against the schedule
                      that existed when it hit, with a fresh CPM pass between
                      events. When Time Impact Analysis has been run, the{" "}
                      <strong>Net EOT</strong> card below displays the
                      authoritative backend number (same value shown on the
                      Impact Analysis, Waterfall and EOT Summary tabs). The{" "}
                      <strong>Preview Slip</strong> is the client-side
                      browser estimate shown only until the engine has run; it
                      ignores progress, the data date and per-activity
                      calendars, so it can differ from the engine. Once the
                      engine has run, every figure on this tab is the
                      engine&apos;s.
                    </p>
                  </div>

                  {/* Summary strip */}
                  {/* ── Preview vs Authoritative banner ──
                      When TIA hasn't been run, the per-activity shifts on
                      the Gantt below come from a client-side approximate
                      simulator that doesn't match the backend's CPM
                      (different calendar handling, no DB-anchored floats).
                      Make that gap loud so the user doesn't trust preview
                      numbers as forensic-grade. Disappears once TIA has
                      been run. */}
                  {!tiaResult && delayEvents.length > 0 && (
                    <div
                      style={{
                        background: "#fffbeb",
                        border: "1px solid #fde68a",
                        borderLeft: "4px solid #d97706",
                        borderRadius: 8,
                        padding: "10px 14px",
                        marginBottom: "0.75rem",
                        fontSize: 13,
                        color: "#78350f",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 12,
                        flexWrap: "wrap",
                      }}
                    >
                      <div>
                        <strong>
                          Browser estimate — run the analysis for engine
                          figures.
                        </strong>{" "}
                        The finish dates, slip, Net EOT, markers and
                        per-activity shifts below come from an in-browser
                        simulator that ignores progress on in-progress work,
                        the data date and per-activity calendars, so they
                        can differ from the engine. For authoritative SCL
                        Protocol numbers, run Time Impact Analysis.
                      </div>
                      <Button
                        onClick={() => void runTia()}
                        disabled={isRunningTia}
                        title="Runs the backend TIA engine (Python). Result populates the Impact Analysis tab and overrides this preview with authoritative numbers."
                      >
                        {isRunningTia ? "Running TIA..." : "Run TIA now"}
                      </Button>
                    </div>
                  )}

                  {/* ── Headline: Baseline → Impacted = +Nd EOT ──
                      Sticky at the top of the CPI tab so the user can
                      always see the finish-date comparison and EOT
                      figure even while scrolling through a long Gantt.
                      Replaces the previous "you have to scroll back to
                      see the numbers" UX. */}
                  {(() => {
                    const baseFinish = tiaResult?.baselineFinish ?? baselineFinish;
                    const impactFinish = tiaResult?.impactedFinish ?? projectFinish;
                    const netEot = tiaResult?.netEot ?? ganttData.netEotSlip;
                    const eotColor = netEot > 0 ? "#a16207" : "#16a34a";
                    const eotBg = netEot > 0 ? "#fef3c7" : "#f0fdf4";
                    const eotBorder = netEot > 0 ? "#fde68a" : "#86efac";
                    return (
                      <div
                        style={{
                          position: "sticky",
                          top: 0,
                          zIndex: 5,
                          background: eotBg,
                          border: `1px solid ${eotBorder}`,
                          borderRadius: 10,
                          padding: "12px 16px",
                          marginBottom: "0.75rem",
                          display: "flex",
                          alignItems: "center",
                          gap: 16,
                          flexWrap: "wrap",
                        }}
                        title={
                          tiaResult
                            ? "Authoritative Net EOT from the backend TIA. Same number shown on the Impact Analysis, Waterfall, and EOT Summary tabs."
                            : "Net EOT preview from the client-side simulator. Run Time Impact Analysis for the authoritative backend figure."
                        }
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "baseline",
                            gap: 8,
                            fontSize: 14,
                            color: "#0f172a",
                          }}
                        >
                          <span style={{ color: "#475569" }}>Baseline Finish</span>
                          <strong style={{ fontFamily: "ui-monospace, monospace" }}>
                            {baseFinish ?? "—"}
                          </strong>
                          <span style={{ color: "#94a3b8", fontWeight: 700 }}>→</span>
                          <span style={{ color: "#475569" }}>Impacted Finish</span>
                          <strong
                            style={{
                              fontFamily: "ui-monospace, monospace",
                              color: netEot > 0 ? "#dc2626" : "#16a34a",
                            }}
                          >
                            {impactFinish ?? "—"}
                          </strong>
                        </div>
                        <div
                          style={{
                            marginLeft: "auto",
                            display: "flex",
                            alignItems: "baseline",
                            gap: 8,
                          }}
                        >
                          <span
                            style={{
                              fontSize: 11,
                              color: "#64748b",
                              textTransform: "uppercase",
                              letterSpacing: 0.4,
                              fontWeight: 600,
                            }}
                          >
                            Net EOT
                            {tiaResult ? "" : " (preview)"}
                          </span>
                          <span
                            style={{
                              fontSize: 22,
                              fontWeight: 800,
                              color: eotColor,
                              lineHeight: 1,
                            }}
                          >
                            {netEot > 0 ? `+${netEot}d` : "0d"}
                          </span>
                        </div>
                      </div>
                    );
                  })()}

                  <div
                    style={{
                      display: "flex",
                      gap: 12,
                      marginBottom: "1.25rem",
                      flexWrap: "wrap",
                    }}
                  >
                    <div
                      style={{
                        padding: "10px 14px",
                        background: "#f1f5f9",
                        borderRadius: 8,
                        flex: "1 1 140px",
                      }}
                    >
                      <div style={{ fontSize: 11, color: "#64748b" }}>
                        Baseline Finish
                      </div>
                      <div
                        style={{
                          fontSize: 16,
                          fontWeight: 700,
                          color: "#475569",
                        }}
                      >
                        {tiaResult?.baselineFinish ?? baselineFinish}
                      </div>
                    </div>
                    {(() => {
                      // When the authoritative backend TIA has run, use its
                      // Impacted Finish and total-slip figures so this card
                      // matches the Impact Analysis / Waterfall / EOT Summary
                      // tabs exactly. Fall back to the client-side simulator
                      // only when TIA hasn't been run yet. Both are derived
                      // once in `ganttData` (shared with the chart markers).
                      const displayScenarioFinish = projectFinish;
                      const displaySlip = deltaDays;
                      return (
                        <>
                          <div
                            style={{
                              padding: "10px 14px",
                              background: "#fef2f2",
                              borderRadius: 8,
                              flex: "1 1 140px",
                              border:
                                displaySlip > 0
                                  ? "1px solid #fecaca"
                                  : undefined,
                            }}
                          >
                            <div style={{ fontSize: 11, color: "#dc2626" }}>
                              Scenario Finish
                            </div>
                            <div
                              style={{
                                fontSize: 16,
                                fontWeight: 700,
                                color: displaySlip > 0 ? "#dc2626" : "#16a34a",
                              }}
                            >
                              {displayScenarioFinish}
                            </div>
                          </div>
                          <div
                            style={{
                              padding: "10px 14px",
                              background:
                                displaySlip > 0 ? "#fee2e2" : "#f0fdf4",
                              borderRadius: 8,
                              flex: "1 1 140px",
                            }}
                            title={
                              tiaResult
                                ? "Total Slip from the backend TIA — sum of impact_days across every event (employer + contractor + neutral). Matches the 'Total Delay' figure on the Impact Analysis tab."
                                : "Iterative SCL Protocol preview: every selected event applied chronologically against the previous CPM pass. Raw project-finish shift from ALL events combined."
                            }
                          >
                            <div style={{ fontSize: 11, color: "#64748b" }}>
                              Total Slip{tiaResult ? "" : " (preview)"}
                            </div>
                            <div
                              style={{
                                fontSize: 16,
                                fontWeight: 700,
                                color: displaySlip > 0 ? "#dc2626" : "#16a34a",
                              }}
                            >
                              {displaySlip > 0 ? `+${displaySlip}d` : "0d"}
                            </div>
                          </div>
                        </>
                      );
                    })()}
                    {/* Authoritative Net EOT — reads directly from the
                        backend TIA result so it always matches the Impact
                        Analysis / Waterfall / EOT Summary tabs. Falls back to
                        the client-side preview when TIA hasn't been run yet. */}
                    <div
                      style={{
                        padding: "10px 14px",
                        background:
                          (tiaResult?.netEot ?? ganttData.netEotSlip) > 0
                            ? "#fef3c7"
                            : "#f0fdf4",
                        borderRadius: 8,
                        flex: "1 1 140px",
                        border:
                          (tiaResult?.netEot ?? ganttData.netEotSlip) > 0
                            ? "1px solid #fde68a"
                            : undefined,
                      }}
                      title={
                        tiaResult
                          ? "Net EOT from the backend TIA — the authoritative number shared with the Impact Analysis, Waterfall and EOT Summary tabs."
                          : "Net EOT preview from the client-side iterative simulator. Run Time Impact Analysis for the authoritative backend figure."
                      }
                    >
                      <div style={{ fontSize: 11, color: "#a16207" }}>
                        Net EOT{tiaResult ? "" : " (preview)"}
                      </div>
                      <div
                        style={{
                          fontSize: 16,
                          fontWeight: 700,
                          color:
                            (tiaResult?.netEot ?? ganttData.netEotSlip) > 0
                              ? "#a16207"
                              : "#16a34a",
                        }}
                      >
                        {(() => {
                          const v = tiaResult?.netEot ?? ganttData.netEotSlip;
                          return v > 0 ? `+${v}d` : "0d";
                        })()}
                      </div>
                      {/* Preview-vs-backend diff footnote removed: bars now
                          render from the backend's own CPM dates, so the
                          simulator number is no longer displayed. */}
                    </div>
                    {(() => {
                      // How many of the backend's delay_impacts hit the
                      // critical path? This is the answer users actually want
                      // when they see "Critical Path Change". Falls back to
                      // the simulator's added/removed diff when TIA hasn't
                      // been run yet.
                      const eventsOnCP = tiaResult
                        ? tiaResult.delayImpacts.filter((d) => d.was_critical)
                            .length
                        : null;
                      const eventsOffCP = tiaResult
                        ? tiaResult.delayImpacts.length - (eventsOnCP ?? 0)
                        : null;
                      return (
                        <div
                          style={{
                            padding: "10px 14px",
                            background: "#f1f5f9",
                            borderRadius: 8,
                            flex: "1 1 180px",
                          }}
                          title={
                            tiaResult
                              ? "How many delay events hit the critical path in the pre-delay schedule. Events that landed on the critical path push the project finish; events that hit non-critical activities only consume float."
                              : "Diff in critical-path membership from the client-side simulator. Run TIA for the authoritative figure."
                          }
                        >
                          <div style={{ fontSize: 11, color: "#64748b" }}>
                            {tiaResult
                              ? "Events Hitting Critical Path"
                              : "Critical Path Change (preview)"}
                          </div>
                          {tiaResult ? (
                            <div
                              style={{ fontSize: 14, fontWeight: 700 }}
                            >
                              <span
                                style={{
                                  color:
                                    (eventsOnCP ?? 0) > 0
                                      ? "#dc2626"
                                      : "#16a34a",
                                }}
                              >
                                {eventsOnCP}
                              </span>
                              <span
                                style={{
                                  color: "#64748b",
                                  fontSize: 11,
                                  fontWeight: 400,
                                }}
                              >
                                {" "}
                                of {tiaResult.delayImpacts.length} events
                                {(eventsOffCP ?? 0) > 0
                                  ? ` (${eventsOffCP} off-path)`
                                  : ""}
                              </span>
                            </div>
                          ) : (
                            <div style={{ fontSize: 14, fontWeight: 700 }}>
                              <span style={{ color: "#dc2626" }}>
                                +{criticalIdsAdded.length}
                              </span>
                              {" / "}
                              <span style={{ color: "#16a34a" }}>
                                −{criticalIdsRemoved.length}
                              </span>
                              <span
                                style={{
                                  color: "#64748b",
                                  fontSize: 11,
                                  fontWeight: 400,
                                }}
                              >
                                {" "}
                                activities
                              </span>
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>

                  {/* Gantt body: flex layout, label col + timeline col */}
                  <div
                    style={{
                      display: "flex",
                      border: "1px solid #e2e8f0",
                      borderRadius: 8,
                      overflow: "hidden",
                      background: "#fff",
                    }}
                  >
                    {/* Label column */}
                    <div
                      style={{
                        width: 280,
                        flexShrink: 0,
                        borderRight: "1px solid #e2e8f0",
                        background: "#fafbfc",
                      }}
                    >
                      {/* Header */}
                      <div
                        style={{
                          height: headerHeight,
                          padding: "0 12px",
                          display: "flex",
                          alignItems: "center",
                          fontSize: 11,
                          fontWeight: 700,
                          color: "#475569",
                          background: "#f1f5f9",
                          borderBottom: "1px solid #e2e8f0",
                          letterSpacing: "0.05em",
                        }}
                      >
                        ACTIVITY
                      </div>
                      {/* Rows */}
                      {rows.map((row) => (
                        <div
                          key={row.id}
                          onMouseEnter={(e) =>
                            setGanttHover({
                              x: e.clientX,
                              y: e.clientY,
                              rowId: row.id,
                            })
                          }
                          onMouseMove={(e) =>
                            setGanttHover({
                              x: e.clientX,
                              y: e.clientY,
                              rowId: row.id,
                            })
                          }
                          onMouseLeave={() => setGanttHover(null)}
                          style={{
                            height: rowHeight,
                            padding: "0 12px",
                            borderBottom: "1px solid #f1f5f9",
                            display: "flex",
                            flexDirection: "column",
                            justifyContent: "center",
                            gap: 2,
                            overflow: "hidden",
                            cursor: "default",
                            background:
                              ganttHover?.rowId === row.id
                                ? "#f1f5f9"
                                : undefined,
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 6,
                              fontSize: 11,
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                            }}
                          >
                            <code
                              style={{
                                fontWeight: 700,
                                color: row.onCriticalPath
                                  ? "#0f172a"
                                  : "#64748b",
                                flexShrink: 0,
                              }}
                            >
                              {row.code}
                            </code>
                            {row.isDirectlyAffected && (
                              <span
                                style={{
                                  fontSize: 9,
                                  background: "#f59e0b",
                                  color: "#fff",
                                  padding: "1px 5px",
                                  borderRadius: 3,
                                  fontWeight: 700,
                                  letterSpacing: "0.03em",
                                  flexShrink: 0,
                                }}
                              >
                                DELAYED
                              </span>
                            )}
                            {/* Critical in baseline AND still critical in the
                                scenario — the persistent critical path. */}
                            {row.wasCritical && row.isCritical && (
                              <span
                                style={{
                                  fontSize: 9,
                                  background: "#991b1b",
                                  color: "#fff",
                                  padding: "1px 5px",
                                  borderRadius: 3,
                                  fontWeight: 700,
                                  letterSpacing: "0.03em",
                                  flexShrink: 0,
                                }}
                                title="On the critical path both before and after the delays — a persistent driver of the project finish."
                              >
                                CRITICAL
                              </span>
                            )}
                            {row.status === "newly-critical" && (
                              <span
                                style={{
                                  fontSize: 9,
                                  background: "#b91c1c",
                                  color: "#fff",
                                  padding: "1px 5px",
                                  borderRadius: 3,
                                  fontWeight: 700,
                                  letterSpacing: "0.03em",
                                  flexShrink: 0,
                                }}
                                title="Became critical because of the delay cascade — was not on the baseline critical path."
                              >
                                NEW
                              </span>
                            )}
                            {row.status === "no-longer-critical" && (
                              <span
                                style={{
                                  fontSize: 9,
                                  background: "#94a3b8",
                                  color: "#fff",
                                  padding: "1px 5px",
                                  borderRadius: 3,
                                  fontWeight: 700,
                                  letterSpacing: "0.03em",
                                  flexShrink: 0,
                                }}
                                title="Was critical in the baseline but has slack now — a parallel path that picked up float because the project finish extended."
                              >
                                WAS
                              </span>
                            )}
                            {row.status === "shifted" &&
                              row.shiftDays !== 0 && (
                                <span
                                  style={{
                                    fontSize: 10,
                                    color:
                                      row.shiftDays > 0
                                        ? "#dc2626"
                                        : "#16a34a",
                                    fontWeight: 700,
                                    flexShrink: 0,
                                  }}
                                >
                                  {row.shiftDays > 0 ? "+" : ""}
                                  {row.shiftDays}d
                                </span>
                              )}
                            {row.status === "affected" && (
                              <span
                                style={{
                                  fontSize: 10,
                                  color: "#b45309",
                                  fontWeight: 600,
                                  flexShrink: 0,
                                }}
                              >
                                float
                              </span>
                            )}
                          </div>
                          <div
                            style={{
                              color: "#64748b",
                              fontSize: 10,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {row.name}
                          </div>
                        </div>
                      ))}
                    </div>

                    {/* Timeline column */}
                    <div style={{ flex: 1, position: "relative" }}>
                      {/* Baseline finish marker (spans header + bars) */}
                      {baselineFinishMs > 0 && (
                        <div
                          style={{
                            position: "absolute",
                            left: `${toPct(baselineFinishMs)}%`,
                            top: 0,
                            bottom: 0,
                            borderLeft: "2px dashed #475569",
                            opacity: 0.7,
                            pointerEvents: "none",
                            zIndex: 2,
                          }}
                        >
                          <div
                            style={{
                              position: "absolute",
                              top: 2,
                              left: 4,
                              fontSize: 9,
                              color: "#fff",
                              background: "#475569",
                              padding: "2px 6px",
                              borderRadius: 3,
                              whiteSpace: "nowrap",
                              fontWeight: 700,
                              letterSpacing: "0.03em",
                              boxShadow: "0 1px 2px rgba(0,0,0,0.2)",
                            }}
                          >
                            BASELINE {baselineFinish}
                            {tiaResult ? "" : " · browser estimate"}
                          </div>
                        </div>
                      )}

                      {/* Scenario finish marker (spans header + bars) */}
                      {scenarioFinishMs > 0 &&
                        scenarioFinishMs !== baselineFinishMs && (
                          <div
                            style={{
                              position: "absolute",
                              left: `${toPct(scenarioFinishMs)}%`,
                              top: 0,
                              bottom: 0,
                              borderLeft: "2px dashed #dc2626",
                              pointerEvents: "none",
                              zIndex: 2,
                            }}
                          >
                            <div
                              style={{
                                position: "absolute",
                                top: 2,
                                left: 4,
                                fontSize: 9,
                                color: "#fff",
                                background: "#dc2626",
                                padding: "2px 6px",
                                borderRadius: 3,
                                whiteSpace: "nowrap",
                                fontWeight: 700,
                                letterSpacing: "0.03em",
                                boxShadow: "0 1px 2px rgba(0,0,0,0.2)",
                              }}
                            >
                              SCENARIO {projectFinish}
                              {deltaDays > 0 ? ` (+${deltaDays}d)` : ""}
                              {tiaResult ? "" : " · browser estimate"}
                            </div>
                          </div>
                        )}

                      {/* Date axis header */}
                      <div
                        style={{
                          position: "relative",
                          height: headerHeight,
                          background: "#f1f5f9",
                          borderBottom: "1px solid #e2e8f0",
                        }}
                      >
                        {ticks.map((tick, i) => (
                          <div
                            key={`tick-${i}`}
                            style={{
                              position: "absolute",
                              left: `${tick.pct}%`,
                              top: 0,
                              bottom: 0,
                              fontSize: 10,
                              color: "#64748b",
                              transform:
                                i === 0
                                  ? "translateX(0)"
                                  : i === tickCount
                                  ? "translateX(-100%)"
                                  : "translateX(-50%)",
                              padding: "8px 4px 0",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {tick.label}
                          </div>
                        ))}
                      </div>

                      {/* Bars area */}
                      <div
                        style={{
                          position: "relative",
                          height: rows.length * rowHeight,
                        }}
                      >
                        {/* Vertical guide lines (full height) */}
                        {ticks.map((tick, i) => (
                          <div
                            key={`guide-${i}`}
                            style={{
                              position: "absolute",
                              left: `${tick.pct}%`,
                              top: 0,
                              bottom: 0,
                              borderLeft: "1px dashed #f1f5f9",
                              pointerEvents: "none",
                            }}
                          />
                        ))}

                        {/* Rows with bars */}
                        {rows.map((row, idx) => (
                          <div
                            key={row.id}
                            onMouseEnter={(e) =>
                              setGanttHover({
                                x: e.clientX,
                                y: e.clientY,
                                rowId: row.id,
                              })
                            }
                            onMouseMove={(e) =>
                              setGanttHover({
                                x: e.clientX,
                                y: e.clientY,
                                rowId: row.id,
                              })
                            }
                            onMouseLeave={() => setGanttHover(null)}
                            style={{
                              position: "absolute",
                              top: idx * rowHeight,
                              left: 0,
                              right: 0,
                              height: rowHeight,
                              borderBottom: "1px solid #f1f5f9",
                              background:
                                ganttHover?.rowId === row.id
                                  ? "#f1f5f9"
                                  : idx % 2 === 0
                                  ? "#fff"
                                  : "#fafbfc",
                              cursor: "default",
                            }}
                          >
                            {/* Baseline bar (upper) */}
                            {row.baseline && (
                              <div
                                style={{
                                  position: "absolute",
                                  left: `${toPct(row.baseline.startMs)}%`,
                                  width: `${Math.max(
                                    toPct(row.baseline.finishMs) -
                                      toPct(row.baseline.startMs),
                                    0.3
                                  )}%`,
                                  top: 6,
                                  height: 13,
                                  background: row.onCriticalPath
                                    ? "#64748b"
                                    : "#cbd5e1",
                                  borderRadius: 3,
                                  boxShadow:
                                    "0 1px 2px rgba(0,0,0,0.12)",
                                  pointerEvents: "none",
                                }}
                              />
                            )}
                            {/* Scenario bar (lower) */}
                            {row.scenario && (
                              <div
                                style={{
                                  position: "absolute",
                                  left: `${toPct(row.scenario.startMs)}%`,
                                  width: `${Math.max(
                                    toPct(row.scenario.finishMs) -
                                      toPct(row.scenario.startMs),
                                    0.3
                                  )}%`,
                                  top: 23,
                                  height: 13,
                                  background:
                                    row.status === "newly-critical"
                                      ? "#b91c1c"
                                      : row.status === "no-longer-critical"
                                      ? "#94a3b8"
                                      : !row.onCriticalPath
                                      ? "#fca5a5"
                                      : "#dc2626",
                                  border:
                                    row.status === "newly-critical"
                                      ? "1px solid #7f1d1d"
                                      : "none",
                                  borderRadius: 3,
                                  boxShadow:
                                    "0 1px 2px rgba(0,0,0,0.12)",
                                  boxSizing: "border-box",
                                  pointerEvents: "none",
                                }}
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Legend */}
                  <div
                    style={{
                      display: "flex",
                      gap: 20,
                      fontSize: 11,
                      marginTop: 12,
                      flexWrap: "wrap",
                      color: "#475569",
                      alignItems: "center",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          width: 22,
                          height: 10,
                          background: "#64748b",
                          borderRadius: 2,
                        }}
                      />
                      <span>Critical (baseline / scenario)</span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          width: 22,
                          height: 10,
                          background: "#cbd5e1",
                          borderRadius: 2,
                        }}
                      />
                      <div
                        style={{
                          width: 22,
                          height: 10,
                          background: "#fca5a5",
                          borderRadius: 2,
                        }}
                      />
                      <span>Non-critical</span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 9,
                          background: "#f59e0b",
                          color: "#fff",
                          padding: "1px 5px",
                          borderRadius: 3,
                          fontWeight: 700,
                        }}
                      >
                        DELAYED
                      </span>
                      <span>Directly affected by event</span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 9,
                          background: "#991b1b",
                          color: "#fff",
                          padding: "1px 5px",
                          borderRadius: 3,
                          fontWeight: 700,
                        }}
                      >
                        CRITICAL
                      </span>
                      <span>On critical path before + after</span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 9,
                          background: "#b91c1c",
                          color: "#fff",
                          padding: "1px 5px",
                          borderRadius: 3,
                          fontWeight: 700,
                        }}
                      >
                        NEW
                      </span>
                      <span>Newly critical after delays</span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 9,
                          background: "#94a3b8",
                          color: "#fff",
                          padding: "1px 5px",
                          borderRadius: 3,
                          fontWeight: 700,
                        }}
                      >
                        WAS
                      </span>
                      <span>No longer on critical path</span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          width: 2,
                          height: 14,
                          borderLeft: "2px dashed #475569",
                        }}
                      />
                      <span>Baseline finish</span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          width: 2,
                          height: 14,
                          borderLeft: "2px dashed #dc2626",
                        }}
                      />
                      <span>Scenario finish</span>
                    </div>
                  </div>

                  {/* Floating tooltip that follows the mouse */}
                  {ganttHover &&
                    (() => {
                      const row = rows.find((r) => r.id === ganttHover.rowId);
                      if (!row) return null;
                      const tooltipW = 360;
                      const tooltipH = 180;
                      // Offset so tooltip sits just below-right of cursor,
                      // and clamp to viewport so it never overflows.
                      const maxLeft =
                        typeof window !== "undefined"
                          ? window.innerWidth - tooltipW - 12
                          : 1200;
                      const maxTop =
                        typeof window !== "undefined"
                          ? window.innerHeight - tooltipH - 12
                          : 700;
                      const left = Math.max(
                        8,
                        Math.min(ganttHover.x + 14, maxLeft)
                      );
                      const top = Math.max(
                        8,
                        Math.min(ganttHover.y + 14, maxTop)
                      );
                      return (
                        <div
                          style={{
                            position: "fixed",
                            left,
                            top,
                            zIndex: 9999,
                            background: "#0f172a",
                            color: "#f1f5f9",
                            padding: "12px 14px",
                            borderRadius: 8,
                            fontSize: 11,
                            lineHeight: 1.55,
                            fontFamily:
                              "ui-monospace, 'SF Mono', Menlo, monospace",
                            boxShadow: "0 8px 28px rgba(0,0,0,0.4)",
                            border: "1px solid #1e293b",
                            pointerEvents: "none",
                            width: tooltipW,
                            maxWidth: tooltipW,
                            whiteSpace: "normal",
                            wordWrap: "break-word",
                          }}
                        >
                          {buildTooltip(row)}
                        </div>
                      );
                    })()}
                </div>
              );
            })()
          )}
        </>
      )}

      {/* ── Waterfall Tab ── */}
      {activeTab === "waterfall" && (
        <>
          {!tiaResult ? (
            <div className="card" style={{ textAlign: "center", padding: 40 }}>
              <h3 style={{ color: "#64748b" }}>No TIA results yet</h3>
              <p className="muted">
                Run Time Impact Analysis first to see the waterfall chart
              </p>
            </div>
          ) : (
            <div className="card">
              <h3 style={{ marginBottom: "0.5rem" }}>
                Delay Waterfall — SCL Protocol
              </h3>

              {/* Summary strip — shows the same Net EOT as Impact Analysis,
                  Critical Path Impact, and EOT Summary, so users can quickly
                  reconcile the four tabs. */}
              <div
                style={{
                  display: "flex",
                  gap: 12,
                  marginBottom: "1.25rem",
                  flexWrap: "wrap",
                }}
              >
                <div
                  style={{
                    padding: "10px 14px",
                    background: "#f1f5f9",
                    borderRadius: 8,
                    flex: "1 1 160px",
                  }}
                  title="Sum of every event's delta_days — includes contractor-caused slip. This is the raw project-finish movement, not the EOT entitlement."
                >
                  <div style={{ fontSize: 11, color: "#64748b" }}>
                    Cumulative Project Slip
                  </div>
                  <div
                    style={{
                      fontSize: 16,
                      fontWeight: 700,
                      color:
                        tiaResult.waterfallSteps.reduce(
                          (acc, s) => acc + s.delta_days,
                          0
                        ) > 0
                          ? "#dc2626"
                          : "#16a34a",
                    }}
                  >
                    {(() => {
                      const sum = tiaResult.waterfallSteps.reduce(
                        (acc, s) => acc + s.delta_days,
                        0
                      );
                      return sum > 0 ? `+${sum}d` : "0d";
                    })()}
                  </div>
                </div>
                <div
                  style={{
                    padding: "10px 14px",
                    background: tiaResult.netEot > 0 ? "#fef3c7" : "#f0fdf4",
                    border:
                      tiaResult.netEot > 0 ? "1px solid #fde68a" : undefined,
                    borderRadius: 8,
                    flex: "1 1 160px",
                  }}
                  title="Net EOT = employer + neutral delays per SCL Protocol. Same number shown on Impact Analysis, Critical Path Impact, and EOT Summary tabs."
                >
                  <div style={{ fontSize: 11, color: "#a16207" }}>
                    Net EOT (matches other tabs)
                  </div>
                  <div
                    style={{
                      fontSize: 16,
                      fontWeight: 700,
                      color: tiaResult.netEot > 0 ? "#a16207" : "#16a34a",
                    }}
                  >
                    {tiaResult.netEot > 0 ? `+${tiaResult.netEot}d` : "0d"}
                  </div>
                </div>
              </div>

              {/* Waterfall Chart */}
              <div style={{ marginBottom: "1.5rem" }}>
                {(() => {
                  const steps = tiaResult.waterfallSteps;
                  let cumulative = 0;
                  const maxCumulative = steps.reduce(
                    (acc, s) => acc + s.delta_days,
                    0
                  );
                  const barScale = maxCumulative > 0 ? 100 / (maxCumulative + 5) : 1;

                  return steps.map((step, idx) => {
                    const prevCum = cumulative;
                    cumulative += step.delta_days;
                    const color =
                      step.responsibility === "employer"
                        ? "#dc2626"
                        : step.responsibility === "contractor"
                        ? "#ea580c"
                        : "#64748b";

                    return (
                      <div
                        key={idx}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 12,
                          marginBottom: 6,
                        }}
                      >
                        <div
                          style={{
                            width: 180,
                            fontSize: 13,
                            fontWeight: 600,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={step.event_name}
                        >
                          {step.event_name}
                        </div>
                        <div
                          style={{
                            flex: 1,
                            height: 28,
                            background: "#f1f5f9",
                            borderRadius: 4,
                            position: "relative",
                          }}
                        >
                          {/* Offset bar (previous cumulative) */}
                          <div
                            style={{
                              position: "absolute",
                              left: 0,
                              top: 0,
                              height: "100%",
                              width: `${prevCum * barScale}%`,
                              background: "#e2e8f0",
                              borderRadius: "4px 0 0 4px",
                            }}
                          />
                          {/* Delta bar */}
                          {step.delta_days > 0 && (
                            <div
                              style={{
                                position: "absolute",
                                left: `${prevCum * barScale}%`,
                                top: 0,
                                height: "100%",
                                width: `${step.delta_days * barScale}%`,
                                background: color,
                                borderRadius: 4,
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                                color: "#fff",
                                fontSize: 11,
                                fontWeight: 700,
                                minWidth: 30,
                              }}
                            >
                              +{step.delta_days}d
                            </div>
                          )}
                        </div>
                        <div
                          style={{
                            width: 50,
                            fontSize: 13,
                            fontWeight: 700,
                            textAlign: "right",
                          }}
                        >
                          {cumulative}d
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>

              {/* Legend */}
              <div style={{ display: "flex", gap: 16, fontSize: 13 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <div
                    style={{
                      width: 12,
                      height: 12,
                      background: "#dc2626",
                      borderRadius: 2,
                    }}
                  />
                  Employer
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <div
                    style={{
                      width: 12,
                      height: 12,
                      background: "#ea580c",
                      borderRadius: 2,
                    }}
                  />
                  Contractor
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <div
                    style={{
                      width: 12,
                      height: 12,
                      background: "#64748b",
                      borderRadius: 2,
                    }}
                  />
                  Neutral
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ── EOT Summary Tab ── */}
      {activeTab === "eot" && (
        <>
          {!tiaResult ? (
            <div className="card" style={{ textAlign: "center", padding: 40 }}>
              <h3 style={{ color: "#64748b" }}>No TIA results yet</h3>
              <p className="muted">
                Run Time Impact Analysis first to see EOT summary
              </p>
            </div>
          ) : (
            <>
              {/* EOT Summary Cards */}
              <div
                className="row"
                style={{ gap: "1rem", marginBottom: "1.5rem" }}
              >
                <div className="card" style={{ flex: 1 }}>
                  <div
                    style={{
                      fontSize: 13,
                      color: "#64748b",
                      marginBottom: 4,
                    }}
                  >
                    Baseline Completion
                  </div>
                  <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
                    {tiaResult.baselineFinish ?? "—"}
                  </div>
                </div>
                <div className="card" style={{ flex: 1 }}>
                  <div
                    style={{
                      fontSize: 13,
                      color: "#64748b",
                      marginBottom: 4,
                    }}
                  >
                    Impacted Completion
                  </div>
                  <div
                    style={{
                      fontSize: "1.5rem",
                      fontWeight: 700,
                      color: "#dc2626",
                    }}
                  >
                    {tiaResult.impactedFinish ?? "—"}
                  </div>
                </div>
                <div
                  className="card"
                  style={{
                    flex: 1,
                    background: "#f0fdf4",
                    borderColor: "#16a34a",
                  }}
                >
                  <div
                    style={{
                      fontSize: 13,
                      color: "#16a34a",
                      marginBottom: 4,
                    }}
                  >
                    Net Extension of Time
                  </div>
                  <div
                    style={{
                      fontSize: "2rem",
                      fontWeight: 700,
                      color: "#16a34a",
                    }}
                  >
                    {tiaResult.netEot} days
                  </div>
                </div>
              </div>

              {/* Breakdown Table */}
              <div className="card" style={{ marginBottom: "1.5rem" }}>
                <h3 style={{ marginBottom: "1rem" }}>
                  EOT Breakdown by Responsibility
                </h3>
                {(() => {
                  // Sum raw delay durations per responsibility (what the
                  // user actually logged). EOT Entitled separately reflects
                  // the float-absorbed CPM number.
                  const sumDuration = (resp: string) =>
                    tiaResult.delayImpacts
                      .filter((d) => d.responsibility?.toLowerCase() === resp)
                      .reduce((acc, d) => acc + (d.duration_days || 0), 0);
                  const employerDuration = sumDuration("employer");
                  const contractorDuration = sumDuration("contractor");
                  const neutralDuration = sumDuration("neutral");
                  return (
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Responsibility</th>
                          <th
                            title="Sum of the raw event durations logged for this responsibility. Independent of float absorption — the EOT Entitled column applies the SCL Protocol float test."
                          >
                            Total Delay (days)
                          </th>
                          <th>EOT Entitled</th>
                          <th>SCL Protocol Basis</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td>
                            <span style={{ color: "#dc2626", fontWeight: 700 }}>
                              Employer
                            </span>
                          </td>
                          <td>{employerDuration}d</td>
                          <td style={{ color: "#16a34a", fontWeight: 700 }}>
                            +{tiaResult.totalEmployerDelay}d
                          </td>
                          <td>
                            Employer-caused delay entitles Contractor to EOT
                          </td>
                        </tr>
                        <tr>
                          <td>
                            <span style={{ color: "#ea580c", fontWeight: 700 }}>
                              Contractor
                            </span>
                          </td>
                          <td>{contractorDuration}d</td>
                          <td style={{ fontWeight: 700 }}>0d</td>
                          <td>
                            Contractor-caused delay — no EOT entitlement
                          </td>
                        </tr>
                        <tr>
                          <td>
                            <span style={{ color: "#64748b", fontWeight: 700 }}>
                              Neutral / Force Majeure
                            </span>
                          </td>
                          <td>{neutralDuration}d</td>
                          <td style={{ color: "#16a34a", fontWeight: 700 }}>
                            +{tiaResult.totalNeutralDelay}d
                          </td>
                          <td>
                            Neutral event — EOT per contract force majeure
                            clause
                          </td>
                        </tr>
                      </tbody>
                      <tfoot>
                        <tr style={{ fontWeight: 700, fontSize: 15 }}>
                          <td>NET EOT</td>
                          <td>
                            {employerDuration + contractorDuration + neutralDuration}
                            d total delay
                          </td>
                          <td style={{ color: "#16a34a" }}>
                            +{tiaResult.netEot}d
                          </td>
                          <td>
                            Employer + Neutral delays per SCL Protocol
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  );
                })()}
              </div>

              {/* Per-Event EOT Table */}
              <div className="card">
                <h3 style={{ marginBottom: "1rem" }}>
                  Per-Event EOT Assessment
                </h3>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Event</th>
                      <th>Responsibility</th>
                      <th>Duration</th>
                      <th>Impact</th>
                      <th>Float Consumed</th>
                      <th>Critical Path</th>
                      <th>EOT</th>
                      <th>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tiaResult.delayImpacts.map((di, idx) => (
                      <tr key={idx}>
                        <td>
                          <strong>{di.delay_event_name}</strong>
                        </td>
                        <td>
                          <span
                            className="status-badge"
                            style={{
                              background:
                                di.responsibility === "employer"
                                  ? "#fecaca"
                                  : di.responsibility === "contractor"
                                  ? "#fed7aa"
                                  : "#e0e7ff",
                              color:
                                di.responsibility === "employer"
                                  ? "#dc2626"
                                  : di.responsibility === "contractor"
                                  ? "#ea580c"
                                  : "#4338ca",
                            }}
                          >
                            {di.responsibility}
                          </span>
                        </td>
                        <td>{di.duration_days}d</td>
                        <td>
                          {di.impact_days > 0 ? (
                            <span
                              style={{ color: "#dc2626", fontWeight: 700 }}
                            >
                              +{di.impact_days}d
                            </span>
                          ) : (
                            <span style={{ color: "#16a34a" }}>0d</span>
                          )}
                        </td>
                        <td
                          title={
                            di.float_consumed_min != null &&
                            di.float_consumed_max != null &&
                            di.float_consumed_min !== di.float_consumed_max
                              ? `Ranges ${di.float_consumed_min}d–${di.float_consumed_max}d across affected activities`
                              : undefined
                          }
                        >
                          {di.float_consumed}d
                        </td>
                        <td>
                          {di.was_critical ? (
                            <span
                              style={{ color: "#dc2626", fontWeight: 600 }}
                            >
                              Yes
                            </span>
                          ) : (
                            "No"
                          )}
                        </td>
                        <td>
                          {di.eot_entitled > 0 ? (
                            <span
                              style={{ color: "#16a34a", fontWeight: 700 }}
                            >
                              +{di.eot_entitled}d
                            </span>
                          ) : (
                            "0d"
                          )}
                        </td>
                        <td style={{ fontSize: 12 }}>{di.eot_reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* AI Enhancement Section */}
              <div className="card" style={{ marginTop: "1.5rem", border: "1px solid #a78bfa" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
                  <h3 style={{ color: "#0f766e" }}>AI-Enhanced Analysis</h3>
                  <Button
                    onClick={() => void enhanceTia()}
                    disabled={isEnhancing || !tiaResult}
                  >
                    {isEnhancing ? "Generating..." : aiEnhancement ? "Regenerate" : "Generate AI Analysis"}
                  </Button>
                </div>

                {aiEnhancement ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                    <div style={{ background: "#f0fdfa", padding: "12px 16px", borderRadius: 8, borderLeft: "4px solid #0f766e" }}>
                      <div style={{ fontWeight: 700, fontSize: 13, color: "#0f766e", marginBottom: 4 }}>Executive Summary</div>
                      <div style={{ fontSize: 14, lineHeight: 1.6 }}>{aiEnhancement.executive_summary}</div>
                    </div>
                    <div style={{ background: "#f0fdf4", padding: "12px 16px", borderRadius: 8, borderLeft: "4px solid #16a34a" }}>
                      <div style={{ fontWeight: 700, fontSize: 13, color: "#16a34a", marginBottom: 4 }}>EOT Recommendation</div>
                      <div style={{ fontSize: 14, lineHeight: 1.6 }}>{aiEnhancement.eot_recommendation}</div>
                    </div>
                    <div style={{ background: "#fefce8", padding: "12px 16px", borderRadius: 8, borderLeft: "4px solid #ca8a04" }}>
                      <div style={{ fontWeight: 700, fontSize: 13, color: "#ca8a04", marginBottom: 4 }}>Risk Assessment</div>
                      <div style={{ fontSize: 14, lineHeight: 1.6 }}>{aiEnhancement.risk_assessment}</div>
                    </div>
                    {aiEnhancement.per_event_narratives.length > 0 && (
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Enhanced Event Narratives</div>
                        {aiEnhancement.per_event_narratives.map((n, i) => (
                          <div key={i} style={{ background: "#f8fafc", padding: "8px 12px", borderRadius: 6, marginBottom: 6, fontSize: 13, lineHeight: 1.6 }}>
                            <strong>{n.event_name}:</strong> {n.enhanced_narrative}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <p style={{ color: "#94a3b8", fontSize: 13 }}>
                    Click &quot;Generate AI Analysis&quot; to get a DeepSeek-powered executive summary, EOT recommendation, and enhanced narratives for your TIA results.
                  </p>
                )}
              </div>
            </>
          )}
        </>
      )}

      {/* ── AI Advisor Tab ── */}
      {activeTab === "ai" && (
        <div style={{ display: "flex", flexDirection: "column", height: "calc(100vh - 380px)", minHeight: 400 }}>
          {/* Quick Action Buttons */}
          <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
            {[
              ...(tiaResult
                ? [
                    "Analyze TIA results and recommend mitigation strategies",
                    "Which delays should I prioritize to reduce project impact?",
                    "Draft an EOT claim letter based on the TIA results",
                    "Are there concurrent delays? Explain Malmaison implications",
                  ]
                : [
                    "What activities are on the critical path and at risk?",
                    "Which activities have low float and could cause delays?",
                    "Suggest potential delay events I should be monitoring",
                    "What is the overall schedule health and risk profile?",
                  ]),
            ].map((q, i) => (
              <button
                key={i}
                onClick={() => void sendAiMessage(q)}
                disabled={aiLoading}
                style={{
                  padding: "6px 14px",
                  border: "1px solid #e2e8f0",
                  borderRadius: 20,
                  background: "#f8fafc",
                  cursor: aiLoading ? "not-allowed" : "pointer",
                  fontSize: 12,
                  color: "#334155",
                  fontWeight: 500,
                  whiteSpace: "nowrap",
                  transition: "all 0.15s ease",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "#f1f5f9"; e.currentTarget.style.borderColor = "#94a3b8"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "#f8fafc"; e.currentTarget.style.borderColor = "#e2e8f0"; }}
              >
                {q}
              </button>
            ))}
          </div>

          {/* TIA Context Banner */}
          {tiaResult && (
            <div style={{
              display: "flex", gap: 12, marginBottom: 12, padding: "8px 12px",
              background: "#f0fdfa", borderRadius: 8, border: "1px solid #99f6e4",
              fontSize: 12, alignItems: "center", flexWrap: "wrap",
            }}>
              <span style={{ fontWeight: 700, color: "#0f766e" }}>TIA Loaded</span>
              <span>Baseline: <strong>{tiaResult.baselineFinish}</strong></span>
              <span>Impacted: <strong style={{ color: "#dc2626" }}>{tiaResult.impactedFinish}</strong></span>
              <span>EOT: <strong style={{ color: "#16a34a" }}>+{tiaResult.netEot}d</strong></span>
              <span>{tiaResult.delayImpacts.length} events analyzed</span>
            </div>
          )}

          {/* Chat Messages */}
          <div className="card" style={{
            flex: 1, overflowY: "auto", padding: 16,
            display: "flex", flexDirection: "column", gap: 10, marginBottom: 12,
          }}>
            {aiMessages.length === 0 && (
              <div style={{ textAlign: "center", padding: "2rem", color: "#94a3b8" }}>
                <div style={{ fontSize: 20, marginBottom: 8 }}>Delay Analysis AI Advisor</div>
                <p style={{ fontSize: 13, maxWidth: 520, margin: "0 auto" }}>
                  I can see all four tabs — <strong>Delay Events</strong>,{" "}
                  <strong>TIA</strong>, <strong>Critical Path Impact</strong>,
                  and <strong>EOT Summary</strong> — and reason across them.
                  {tiaResult
                    ? " TIA is loaded. Ask me to explain the engine EOT or concurrency, draft an EOT claim, or suggest mitigation."
                    : " Run TIA to unlock the forensic Net EOT and EOT Summary — you can still ask about delay events, the schedule, and the stacked Critical Path Impact preview without it."}
                </p>
              </div>
            )}

            {aiMessages.map((msg) => (
              <div key={msg.id} style={{ display: "flex", justifyContent: msg.role === "user" ? "flex-end" : "flex-start" }}>
                <div style={{
                  maxWidth: msg.role === "assistant" ? "95%" : "85%",
                  padding: msg.role === "assistant" ? "12px 16px" : "10px 14px",
                  borderRadius: msg.role === "user" ? "12px 12px 2px 12px" : "12px 12px 12px 2px",
                  background: msg.role === "user" ? "#0f172a" : "#f8fafc",
                  color: msg.role === "user" ? "#fff" : "#0f172a",
                  border: msg.role === "assistant" ? "1px solid #e2e8f0" : "none",
                  fontSize: 13, lineHeight: 1.6,
                }}>
                  {msg.role === "assistant" && (
                    <div style={{ fontSize: 10, fontWeight: 600, color: "#0f766e", marginBottom: 6, letterSpacing: "0.03em", textTransform: "uppercase" }}>
                      AI Advisor
                    </div>
                  )}
                  {msg.role === "assistant"
                    ? (msg.content ? renderMarkdown(msg.content) : (aiLoading ? "Analyzing..." : ""))
                    : (msg.content || "")
                  }
                </div>
              </div>
            ))}
            <div ref={aiEndRef} />
          </div>

          {/* Input */}
          <form onSubmit={(e) => { e.preventDefault(); void sendAiMessage(aiInput); }} style={{ display: "flex", gap: 8 }}>
            <input
              value={aiInput}
              onChange={(e) => setAiInput(e.target.value)}
              placeholder="Ask about delays, EOT, mitigation strategies, schedule risks..."
              disabled={aiLoading}
              style={{
                flex: 1, padding: "10px 14px", borderRadius: 10,
                border: "1px solid #e2e8f0", fontSize: 13, outline: "none", background: "#fff",
              }}
            />
            <Button type="submit" disabled={aiLoading || !aiInput.trim()}>
              {aiLoading ? "..." : "Ask"}
            </Button>
          </form>
        </div>
      )}

      {/* ── Pre-TIA Quality Gate ── */}
      {qualityReport && (
        <ScheduleQualityGateDialog
          open={showQualityGate}
          projectId={projectId}
          apiBaseUrl={apiBaseUrl}
          report={qualityReport}
          onCancel={() => setShowQualityGate(false)}
          onProceed={() => {
            // Bypass the gate for the next runTia call. The useEffect
            // above watches `bypassGateOnce` and re-fires runTia.
            setShowQualityGate(false);
            setBypassGateOnce(true);
          }}
          onViewReport={() => {
            setShowQualityGate(false);
            setActiveTab("quality");
          }}
        />
      )}

      {/* ── No-impact pre-submit guard ──
          Triggered when handleSaveClicked detected that 100% of the
          selected activities fall into no-impact buckets. Two choices:
          go back to the picker, or save anyway (handleCreateEvent
          runs and clears pendingSavePayload). */}
      {pendingSavePayload && (
        <div
          role="dialog"
          aria-modal="true"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1000,
            padding: 16,
          }}
          onClick={() => setPendingSavePayload(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#fff",
              borderRadius: 12,
              maxWidth: 580,
              width: "100%",
              boxShadow: "0 25px 50px -12px rgba(0,0,0,0.25)",
            }}
          >
            <header
              style={{
                padding: "16px 20px",
                borderBottom: "1px solid #e2e8f0",
                display: "flex",
                gap: 8,
                alignItems: "center",
              }}
            >
              <span style={{ fontSize: 22 }}>⚠️</span>
              <h2 style={{ margin: 0, fontSize: 16, color: "#0f172a", fontWeight: 700 }}>
                This delay event will produce 0d EOT
              </h2>
            </header>
            <div style={{ padding: 20, fontSize: 13, color: "#1e293b" }}>
              <p style={{ marginTop: 0 }}>
                Every selected activity falls into a no-impact bucket — the
                TIA engine will report 0d for this event regardless of
                duration or responsibility. Breakdown:
              </p>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: 6,
                  padding: 10,
                  margin: "8px 0",
                }}
              >
                {NO_IMPACT_REASON_ORDER.filter(
                  (r) => pendingSavePayload.counts[r] > 0
                ).map((r) => (
                  <div
                    key={r}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "32px 1fr",
                      gap: 8,
                      fontSize: 13,
                    }}
                  >
                    <span
                      style={{
                        fontWeight: 700,
                        color: NO_IMPACT_REASON_COLOR[r],
                        textAlign: "right",
                      }}
                    >
                      {pendingSavePayload.counts[r]}
                    </span>
                    <span>{NO_IMPACT_REASON_LABELS[r]}</span>
                  </div>
                ))}
              </div>
              <p style={{ marginBottom: 0, color: "#475569" }}>
                For a real EOT, pick activities that are{" "}
                <strong>in-progress or not-yet-started</strong>, with{" "}
                <strong>planned start inside the delay window</strong>, and{" "}
                <strong>total float less than the delay duration</strong>.
                Use the &quot;Critical only&quot; toggle in the picker for
                a quick filter.
              </p>
            </div>
            <footer
              style={{
                padding: "12px 20px",
                borderTop: "1px solid #e2e8f0",
                background: "#f8fafc",
                display: "flex",
                justifyContent: "flex-end",
                gap: 8,
              }}
            >
              <Button onClick={() => setPendingSavePayload(null)}>
                Pick again
              </Button>
              <Button
                onClick={() => {
                  setPendingSavePayload(null);
                  void handleCreateEvent();
                }}
                style={{
                  background: "#dc2626",
                  color: "#fff",
                  borderColor: "#dc2626",
                }}
              >
                Save anyway
              </Button>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}
