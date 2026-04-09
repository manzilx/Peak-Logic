"use client";

import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { Button } from "@schedulepro/ui";
import { getApiClient } from "../../lib/api/client";
import { runTiaAction, aiChatAction } from "../../app/(workspace)/projects/[projectId]/delay-analysis/actions";
import {
  simulateWhatIf,
  delayEventToChanges,
  type SimActivity,
  type SimDependency,
} from "../../lib/what-if/simulator";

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
  percentComplete?: number;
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
  eot_entitled: number;
  eot_reason: string;
  concurrent_with: string[];
  concurrency_note: string;
  narrative: string;
}

interface WaterfallStep {
  event_name: string;
  delta_days: number;
  responsibility: string;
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
}

// Scheduler engine URL (Python FastAPI — AI/CPM endpoints)
const ENGINE_URL = process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:8000";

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

function addWorkingDays(startDate: string, days: number): string {
  if (!startDate || days < 1) return startDate;
  const d = new Date(startDate + "T00:00:00");
  let added = 0;
  while (added < days) {
    d.setDate(d.getDate() + 1);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) added++;
  }
  return d.toISOString().slice(0, 10);
}

// ── Component ────────────────────────────────────────────────────

export function DelayAnalysisPanel({
  projectId,
  apiBaseUrl,
  initialActivities,
  initialDependencies,
  initialDelayEvents,
}: Props) {
  const [activities] = useState(initialActivities);
  const [dependencies] = useState<Dependency[]>(initialDependencies ?? []);
  const [delayEvents, setDelayEvents] = useState(initialDelayEvents);
  // Which delay event is being previewed in the baseline-vs-scenario Gantt
  const [ganttEventId, setGanttEventId] = useState<string | null>(null);
  const [tiaResult, setTiaResult] = useState<TiaResult | null>(null);
  const [isRunningTia, setIsRunningTia] = useState(false);
  const [aiEnhancement, setAiEnhancement] = useState<AiEnhancement | null>(null);
  const [isEnhancing, setIsEnhancing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<
    "events" | "results" | "gantt" | "waterfall" | "eot" | "ai"
  >("events");

  // ── AI Advisor State ──
  const [aiMessages, setAiMessages] = useState<
    { id: string; role: "user" | "assistant"; content: string }[]
  >([]);
  const [aiInput, setAiInput] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiIndexed, setAiIndexed] = useState(false);
  const [aiIndexing, setAiIndexing] = useState(false);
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
  const [formCustomName, setFormCustomName] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  // AI entitlement suggestion state
  const [aiEntitlement, setAiEntitlement] = useState<{
    entitlement: string;
    reasoning: string;
  } | null>(null);
  const [aiEntitlementLoading, setAiEntitlementLoading] = useState(false);

  const api = getApiClient(apiBaseUrl);

  // AI activity suggestion state
  const [aiActivityReasoning, setAiActivityReasoning] = useState("");
  const [aiActivityLoading, setAiActivityLoading] = useState(false);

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

  // Run simulator for the currently-selected delay event preview
  const ganttSimResult = useMemo(() => {
    if (!ganttEventId) return null;
    const event = delayEvents.find((e) => e.id === ganttEventId);
    if (!event) return null;
    const changes = delayEventToChanges({
      id: event.id,
      name: event.name,
      delayType: event.delayType,
      durationDays: event.durationDays,
      affectedActivityIds: event.affectedActivityIds,
    });
    if (changes.length === 0) return null;
    return simulateWhatIf(baselineSimActivities, simDependencies, changes);
  }, [ganttEventId, delayEvents, baselineSimActivities, simDependencies]);

  // Build critical-path comparison data — baseline critical path vs scenario critical path
  const ganttData = useMemo(() => {
    if (!ganttSimResult) return null;

    const {
      activities: scenarioActivities,
      criticalIds,
      originalCriticalIds,
    } = ganttSimResult;

    type CpBar = {
      id: string;
      code: string;
      name: string;
      startMs: number;
      finishMs: number;
      durationDays: number;
      wasCritical: boolean;
      isCriticalNow: boolean;
    };

    const toMs = (s: string | null): number | null =>
      s ? new Date(s + "T00:00:00").getTime() : null;

    // Baseline critical path — activities that were on the original critical path
    const baselineBars: CpBar[] = [];
    baselineSimActivities.forEach((a) => {
      if (!a.isCritical) return;
      const startMs = toMs(a.plannedStart);
      if (startMs == null) return;
      const finishMs = startMs + Math.max(a.duration, 0) * 86400000;
      baselineBars.push({
        id: a.id,
        code: a.code,
        name: a.name,
        startMs,
        finishMs,
        durationDays: a.duration,
        wasCritical: true,
        isCriticalNow: criticalIds.has(a.id),
      });
    });

    // Scenario critical path — activities on the critical path AFTER the delay cascades
    const scenarioBars: CpBar[] = [];
    scenarioActivities.forEach((a) => {
      if (!a.isCritical) return;
      const startMs = toMs(a.plannedStart);
      if (startMs == null) return;
      const finishMs = startMs + Math.max(a.duration, 0) * 86400000;
      scenarioBars.push({
        id: a.id,
        code: a.code,
        name: a.name,
        startMs,
        finishMs,
        durationDays: a.duration,
        wasCritical: originalCriticalIds.has(a.id),
        isCriticalNow: true,
      });
    });

    baselineBars.sort((x, y) => x.startMs - y.startMs);
    scenarioBars.sort((x, y) => x.startMs - y.startMs);

    if (baselineBars.length === 0 && scenarioBars.length === 0) return null;

    // Timeline bounds
    const allMs: number[] = [];
    baselineBars.forEach((b) => allMs.push(b.startMs, b.finishMs));
    scenarioBars.forEach((b) => allMs.push(b.startMs, b.finishMs));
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

    // Baseline project finish (rightmost baseline-critical activity finish)
    const baselineFinishMs = baselineBars.length > 0
      ? Math.max(...baselineBars.map((b) => b.finishMs))
      : 0;
    const baselineFinish =
      baselineFinishMs > 0
        ? new Date(baselineFinishMs).toISOString().slice(0, 10)
        : "—";
    const scenarioFinishMs = scenarioBars.length > 0
      ? Math.max(...scenarioBars.map((b) => b.finishMs))
      : 0;

    return {
      baselineBars,
      scenarioBars,
      minMs,
      maxMs,
      baselineFinishMs,
      scenarioFinishMs,
      baselineFinish,
      projectFinish: ganttSimResult.projectFinish,
      deltaDays: ganttSimResult.deltaDays,
      criticalIdsAdded,
      criticalIdsRemoved,
    };
  }, [ganttSimResult, baselineSimActivities]);

  // Auto-select first delay event with affected activities for Gantt preview
  useEffect(() => {
    if (ganttEventId) return;
    const first = delayEvents.find(
      (e) => e.affectedActivityIds && e.affectedActivityIds.length > 0
    );
    if (first) setGanttEventId(first.id);
  }, [delayEvents, ganttEventId]);

  // ── Auto-populate activities when template is selected ──
  const applyTemplate = useCallback(
    (templateName: string) => {
      setFormName(templateName);
      setAiEntitlement(null);
      setAiActivityReasoning("");

      // Set default start date to today
      const today = new Date().toISOString().slice(0, 10);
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

      // ── AI: Suggest entitlement (EOT / cost / both) ──
      setAiEntitlementLoading(true);
      fetch(`${ENGINE_URL}/ai/suggest-entitlement`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_name: tmpl.name,
          category: tmpl.category,
          responsibility: tmpl.responsibility,
        }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data) setAiEntitlement(data);
        })
        .catch(() => {})
        .finally(() => setAiEntitlementLoading(false));

      // ── AI: Suggest affected activities ──
      const availableActivities = activities
        .filter((a) => a.status !== "COMPLETE")
        .map((a) => ({ id: a.id, code: a.code, name: a.name }));

      setAiActivityLoading(true);
      setFormActivityIds([]); // Clear while loading
      fetch(`${ENGINE_URL}/ai/suggest-activities`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_name: tmpl.name,
          category: tmpl.category,
          activities: availableActivities,
        }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data && data.suggested_ids) {
            // Filter to only valid IDs that exist in our activity list
            const validIds = new Set(availableActivities.map((a) => a.id));
            const matched = data.suggested_ids.filter((id: string) =>
              validIds.has(id)
            );
            setFormActivityIds(matched);
            setAiActivityReasoning(data.reasoning || "");
          }
        })
        .catch(() => {
          // Fallback: keyword matching if AI fails
          if (tmpl.keywords.length === 0) {
            setFormActivityIds(availableActivities.map((a) => a.id));
          } else {
            const matched = activities.filter((a) => {
              if (a.status === "COMPLETE") return false;
              const text = `${a.code} ${a.name}`.toLowerCase();
              return tmpl.keywords.some((kw) => text.includes(kw));
            });
            setFormActivityIds(
              matched.length > 0
                ? matched.map((a) => a.id)
                : activities
                    .filter((a) => a.isCritical && a.status !== "COMPLETE")
                    .map((a) => a.id)
            );
          }
        })
        .finally(() => setAiActivityLoading(false));
    },
    [activities]
  );

  // ── Create Delay Event ──
  const handleCreateEvent = useCallback(async () => {
    const eventName = formName === "Custom Event" ? formCustomName : formName;
    if (!eventName || !formStartDate || formActivityIds.length === 0) return;
    setIsSaving(true);
    setError(null);
    try {
      const newEvent = await api.createDelayEvent({
        projectId,
        name: eventName,
        description: formDescription,
        delayType: formDelayType as "duration_extension",
        responsibility: formResponsibility as "employer",
        category: formCategory as "other",
        startDate: formStartDate,
        durationDays: formDurationDays,
        affectedActivityIds: formActivityIds,
      });
      setDelayEvents((prev) => [...prev, newEvent]);
      // Reset form
      setFormName("");
      setFormCustomName("");
      setFormDescription("");
      setFormDelayType("duration_extension");
      setFormResponsibility("employer");
      setFormCategory("other");
      setFormStartDate("");
      setFormDurationDays(5);
      setFormActivityIds([]);
      setAiEntitlement(null);
      setShowForm(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create delay event");
    } finally {
      setIsSaving(false);
    }
  }, [
    api,
    projectId,
    formName,
    formCustomName,
    formDescription,
    formDelayType,
    formResponsibility,
    formCategory,
    formStartDate,
    formDurationDays,
    formActivityIds,
  ]);

  // ── Delete Delay Event ──
  const handleDeleteEvent = useCallback(
    async (id: string) => {
      try {
        await api.deleteDelayEvent(id);
        setDelayEvents((prev) => prev.filter((e) => e.id !== id));
      } catch (e) {
        setError(
          e instanceof Error ? e.message : "Failed to delete delay event"
        );
      }
    },
    [api]
  );

  // ── Run TIA ──
  const runTia = useCallback(async () => {
    if (delayEvents.length === 0) return;
    setIsRunningTia(true);
    setError(null);
    try {
      // Call the Python engine directly via server action (no Redis/BullMQ needed)
      const result = await runTiaAction({
        projectId,
        delayEventIds: delayEvents.map((e) => e.id),
      });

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
        delayImpacts: result.delay_impacts ?? [],
        waterfallSteps: result.waterfall_steps ?? [],
        errors: [],
      });
      setActiveTab("results");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to run TIA");
    } finally {
      setIsRunningTia(false);
    }
  }, [projectId, delayEvents]);

  // ── AI Enhance TIA Results ──
  const enhanceTia = useCallback(async () => {
    if (!tiaResult) return;
    setIsEnhancing(true);
    try {
      const res = await fetch(
        `${ENGINE_URL}/ai/enhance-tia`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            project_id: projectId,
            tia_result: tiaResult,
          }),
        }
      );
      if (!res.ok) throw new Error(`AI enhancement failed: ${res.status}`);
      const data = await res.json();
      setAiEnhancement(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : "AI enhancement failed");
    } finally {
      setIsEnhancing(false);
    }
  }, [tiaResult, apiBaseUrl, projectId]);

  // ── AI Advisor: auto-scroll ──
  useEffect(() => {
    aiEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [aiMessages]);

  // ── AI Advisor: index schedule ──
  const indexSchedule = useCallback(async () => {
    setAiIndexing(true);
    try {
      const res = await fetch(`${ENGINE_URL}/ai/index`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_id: projectId }),
      });
      if (res.ok) setAiIndexed(true);
    } catch { /* ignore */ }
    setAiIndexing(false);
  }, [projectId]);

  // ── Build full schedule context for AI ──
  const buildScheduleContext = useCallback(() => {
    const parts: string[] = [];

    // Activities summary (compact: code | name | dur | float | critical)
    parts.push(`SCHEDULE DATA (${activities.length} activities):`);
    parts.push("Code | Name | Duration | Float | Critical | Status");
    for (const a of activities) {
      parts.push(
        `${a.code} | ${a.name} | ${a.duration}d | ${a.totalFloat ?? "?"}d | ${a.isCritical ? "YES" : "no"} | ${a.status}`
      );
    }

    // Delay events
    if (delayEvents.length > 0) {
      parts.push(`\nDELAY EVENTS (${delayEvents.length}):`);
      for (const e of delayEvents) {
        parts.push(
          `${e.name} | type=${e.delayType} | resp=${e.responsibility} | cat=${e.category} | start=${e.startDate} | dur=${e.durationDays}d | status=${e.status}`
        );
      }
    }

    // TIA results if available
    if (tiaResult) {
      parts.push(`\nTIA RESULTS:`);
      parts.push(`Baseline Finish: ${tiaResult.baselineFinish}`);
      parts.push(`Impacted Finish: ${tiaResult.impactedFinish}`);
      parts.push(`Total Employer Delay: ${tiaResult.totalEmployerDelay}d`);
      parts.push(`Total Contractor Delay: ${tiaResult.totalContractorDelay}d`);
      parts.push(`Net EOT Entitlement: ${tiaResult.netEot}d`);
      parts.push("\nPer-Event Impact:");
      for (const d of tiaResult.delayImpacts) {
        parts.push(
          `  ${d.delay_event_name}: resp=${d.responsibility}, impact=${d.impact_days}d, ` +
          `float_before=${d.float_before}d, float_consumed=${d.float_consumed}d, ` +
          `eot=${d.eot_entitled}d, critical=${d.was_critical}, ` +
          `finish ${d.project_finish_before} → ${d.project_finish_after}`
        );
        if (d.narrative) parts.push(`    Narrative: ${d.narrative}`);
      }
    }

    return parts.join("\n");
  }, [activities, delayEvents, tiaResult]);

  // ── AI Advisor: send message ──
  // Track whether schedule context has been injected into the conversation
  const contextInjected = useRef(false);

  const sendAiMessage = useCallback(
    async (text: string) => {
      if (!text.trim() || aiLoading) return;
      const userMsg = { id: `u-${Date.now()}`, role: "user" as const, content: text.trim() };

      // Build messages for API — inject schedule context as first user message only once
      const messagesForApi: Array<{ role: string; content: string }> = [];

      if (!contextInjected.current) {
        // First message: prepend schedule context as a system-context user message
        const ctx = buildScheduleContext();
        messagesForApi.push({
          role: "user",
          content: `[SCHEDULE DATA FOR CONTEXT — do not repeat this back, just use it to answer questions]\n\n${ctx}`,
        });
        messagesForApi.push({
          role: "assistant",
          content: "Understood. I have the full schedule data loaded. Ask me anything about the project schedule, critical path, delays, or risk.",
        });
        contextInjected.current = true;
      }

      messagesForApi.push(
        ...aiMessages.map((m) => ({ role: m.role, content: m.content })),
        { role: "user" as const, content: text.trim() },
      );

      const assistantId = `a-${Date.now()}`;
      setAiMessages((prev) => [
        ...prev,
        userMsg,
        { id: assistantId, role: "assistant" as const, content: "" },
      ]);
      setAiInput("");
      setAiLoading(true);

      try {
        const responseText = await aiChatAction({
          messages: messagesForApi,
          context: "", // context is now in the message history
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

      {/* ── Delay Events Tab ── */}
      {activeTab === "events" && (
        <>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "1rem",
            }}
          >
            <h3>Delay Events</h3>
            <div style={{ display: "flex", gap: 8 }}>
              <Button
                onClick={runTia}
                disabled={delayEvents.length === 0 || isRunningTia}
              >
                {isRunningTia
                  ? "Running TIA..."
                  : "Run Time Impact Analysis"}
              </Button>
              <Button onClick={() => setShowForm(!showForm)}>
                {showForm ? "Cancel" : "+ Add Delay Event"}
              </Button>
            </div>
          </div>

          {/* New Event Form */}
          {showForm && (
            <div
              className="card"
              style={{
                marginBottom: "1.5rem",
                border: "2px solid #3b82f6",
              }}
            >
              <h4 style={{ marginBottom: "1rem" }}>New Delay Event</h4>

              {/* Row 1: Event Name dropdown + Custom Name + Description */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: formName === "Custom Event" ? "1fr 1fr 1fr" : "1fr 1fr",
                  gap: "1rem",
                  marginBottom: "1rem",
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
                {formName === "Custom Event" && (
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
                )}
                <div>
                  <label style={labelStyle}>Description</label>
                  <input
                    type="text"
                    value={formDescription}
                    onChange={(e) => setFormDescription(e.target.value)}
                    placeholder="Brief description..."
                    style={inputStyle}
                  />
                </div>
              </div>

              {/* AI Entitlement Suggestion */}
              {formName && formName !== "" && (
                <div
                  style={{
                    marginBottom: "1rem",
                    padding: "10px 14px",
                    borderRadius: 8,
                    background: aiEntitlement
                      ? aiEntitlement.entitlement === "BOTH"
                        ? "#fef3c7"
                        : aiEntitlement.entitlement === "EOT"
                          ? "#dbeafe"
                          : "#fce7f3"
                      : "#f1f5f9",
                    border: "1px solid",
                    borderColor: aiEntitlement
                      ? aiEntitlement.entitlement === "BOTH"
                        ? "#fbbf24"
                        : aiEntitlement.entitlement === "EOT"
                          ? "#60a5fa"
                          : "#f472b6"
                      : "#e2e8f0",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      fontSize: 13,
                    }}
                  >
                    <span style={{ fontWeight: 700, fontSize: 12, color: "#3b82f6" }}>
                      AI ENTITLEMENT
                    </span>
                    {aiEntitlementLoading ? (
                      <span style={{ color: "#64748b" }}>
                        Analyzing entitlement...
                      </span>
                    ) : aiEntitlement ? (
                      <>
                        <span
                          style={{
                            fontWeight: 700,
                            fontSize: 14,
                            padding: "2px 10px",
                            borderRadius: 6,
                            background:
                              aiEntitlement.entitlement === "BOTH"
                                ? "#f59e0b"
                                : aiEntitlement.entitlement === "EOT"
                                  ? "#3b82f6"
                                  : "#ec4899",
                            color: "#fff",
                          }}
                        >
                          {aiEntitlement.entitlement === "BOTH"
                            ? "EOT + Cost"
                            : aiEntitlement.entitlement === "EOT"
                              ? "EOT Only"
                              : "Cost Only"}
                        </span>
                        <span style={{ color: "#475569", fontSize: 12 }}>
                          {aiEntitlement.reasoning}
                        </span>
                      </>
                    ) : (
                      <span style={{ color: "#94a3b8" }}>
                        Select an event to get AI entitlement suggestion
                      </span>
                    )}
                  </div>
                </div>
              )}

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
                        ? addWorkingDays(formStartDate, formDurationDays)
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
                      {addWorkingDays(formStartDate, formDurationDays)})
                    </span>
                  )}
                </div>
              </div>

              {/* Activity Multi-Select */}
              <div style={{ marginBottom: "1rem" }}>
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
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      onClick={() =>
                        setFormActivityIds(
                          activities
                            .filter((a) => a.status !== "COMPLETE")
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
                    AI is analyzing your schedule to suggest affected activities...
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
                    .filter((a) => a.status !== "COMPLETE")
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
                  onClick={() => void handleCreateEvent()}
                  disabled={
                    isSaving ||
                    (!formName || (formName === "Custom Event" && !formCustomName)) ||
                    !formStartDate ||
                    formActivityIds.length === 0
                  }
                >
                  {isSaving ? "Saving..." : "Create Delay Event"}
                </Button>
                <Button onClick={() => setShowForm(false)}>Cancel</Button>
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
                        onClick={() => void handleDeleteEvent(ev.id)}
                        style={{
                          border: "none",
                          background: "none",
                          color: "#94a3b8",
                          cursor: "pointer",
                          fontSize: 18,
                          padding: 4,
                        }}
                        title="Delete"
                      >
                        &times;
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
                      <div style={{ fontWeight: 600 }}>
                        {di.float_consumed}d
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
                </div>
              ))}
            </>
          )}
        </>
      )}

      {/* ── Critical Path Impact Tab ── */}
      {activeTab === "gantt" && (
        <>
          {/* Event selector */}
          <div className="card" style={{ marginBottom: "1rem" }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <label style={{ fontWeight: 600, fontSize: 13, minWidth: 160 }}>
                Preview Delay Event:
              </label>
              <select
                value={ganttEventId ?? ""}
                onChange={(e) => setGanttEventId(e.target.value || null)}
                style={{ ...selectStyle, flex: 1, minWidth: 240 }}
                disabled={delayEvents.length === 0}
              >
                <option value="">— Select a delay event —</option>
                {delayEvents
                  .filter(
                    (e) =>
                      e.affectedActivityIds &&
                      e.affectedActivityIds.length > 0 &&
                      e.durationDays > 0
                  )
                  .map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name} ({e.delayType.replace(/_/g, " ")},{" "}
                      {e.durationDays}d, {e.responsibility})
                    </option>
                  ))}
              </select>
            </div>
            <p
              className="muted"
              style={{ fontSize: 11, marginTop: 8, marginBottom: 0 }}
            >
              Rapid client-side CPM preview using a 7-day calendar forward
              pass — indicative only. For calendar-exact forensic analysis,
              run the full TIA engine on the Delay Events tab.
            </p>
          </div>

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
                baselineBars,
                scenarioBars,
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
                  label: new Date(t).toISOString().slice(0, 10),
                  pct: (i / tickCount) * 100,
                });
              }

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
                      How the critical path shifts when the selected delay
                      event cascades — baseline on top, scenario below.
                    </p>
                  </div>

                  {/* Summary strip */}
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
                        {baselineFinish}
                      </div>
                    </div>
                    <div
                      style={{
                        padding: "10px 14px",
                        background: "#fef2f2",
                        borderRadius: 8,
                        flex: "1 1 140px",
                        border:
                          deltaDays > 0 ? "1px solid #fecaca" : undefined,
                      }}
                    >
                      <div style={{ fontSize: 11, color: "#dc2626" }}>
                        Scenario Finish
                      </div>
                      <div
                        style={{
                          fontSize: 16,
                          fontWeight: 700,
                          color: deltaDays > 0 ? "#dc2626" : "#16a34a",
                        }}
                      >
                        {projectFinish}
                      </div>
                    </div>
                    <div
                      style={{
                        padding: "10px 14px",
                        background: deltaDays > 0 ? "#fee2e2" : "#f0fdf4",
                        borderRadius: 8,
                        flex: "1 1 100px",
                      }}
                    >
                      <div style={{ fontSize: 11, color: "#64748b" }}>
                        Slip
                      </div>
                      <div
                        style={{
                          fontSize: 16,
                          fontWeight: 700,
                          color: deltaDays > 0 ? "#dc2626" : "#16a34a",
                        }}
                      >
                        {deltaDays > 0 ? `+${deltaDays}d` : "0d"}
                      </div>
                    </div>
                    <div
                      style={{
                        padding: "10px 14px",
                        background: "#f1f5f9",
                        borderRadius: 8,
                        flex: "1 1 160px",
                      }}
                    >
                      <div style={{ fontSize: 11, color: "#64748b" }}>
                        Critical Path Change
                      </div>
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
                    </div>
                  </div>

                  {/* Chart */}
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "110px 1fr",
                      border: "1px solid #e2e8f0",
                      borderRadius: 8,
                      overflow: "hidden",
                    }}
                  >
                    {/* Axis row: empty label + date ticks */}
                    <div
                      style={{
                        height: 28,
                        background: "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                        borderRight: "1px solid #e2e8f0",
                      }}
                    />
                    <div
                      style={{
                        position: "relative",
                        height: 28,
                        background: "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                      }}
                    >
                      {ticks.map((tick, i) => (
                        <div
                          key={i}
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
                            padding: "7px 4px 0",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {tick.label}
                        </div>
                      ))}
                    </div>

                    {/* Baseline label */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "flex-end",
                        padding: "0 12px",
                        background: "#f8fafc",
                        borderRight: "1px solid #e2e8f0",
                        borderBottom: "1px solid #e2e8f0",
                        fontSize: 11,
                        fontWeight: 700,
                        color: "#475569",
                        letterSpacing: "0.05em",
                      }}
                    >
                      BASELINE
                    </div>

                    {/* Baseline track */}
                    <div
                      style={{
                        position: "relative",
                        height: 56,
                        background: "#fff",
                        borderBottom: "1px solid #e2e8f0",
                      }}
                    >
                      {/* Guide lines */}
                      {ticks.map((tick, i) => (
                        <div
                          key={`bg-${i}`}
                          style={{
                            position: "absolute",
                            left: `${tick.pct}%`,
                            top: 0,
                            bottom: 0,
                            borderLeft: "1px dashed #f1f5f9",
                          }}
                        />
                      ))}
                      {/* Baseline finish marker */}
                      {baselineFinishMs > 0 && (
                        <div
                          style={{
                            position: "absolute",
                            left: `${toPct(baselineFinishMs)}%`,
                            top: 0,
                            bottom: 0,
                            borderLeft: "2px dashed #475569",
                            opacity: 0.6,
                          }}
                        />
                      )}
                      {/* Bars */}
                      {baselineBars.map((bar) => {
                        const leftPct = toPct(bar.startMs);
                        const widthPct = Math.max(
                          toPct(bar.finishMs) - leftPct,
                          0.3
                        );
                        const startLabel = new Date(bar.startMs)
                          .toISOString()
                          .slice(0, 10);
                        const finishLabel = new Date(bar.finishMs)
                          .toISOString()
                          .slice(0, 10);
                        return (
                          <div
                            key={bar.id}
                            title={`${bar.code} — ${bar.name}\n${startLabel} → ${finishLabel} (${bar.durationDays}d)`}
                            style={{
                              position: "absolute",
                              left: `${leftPct}%`,
                              width: `${widthPct}%`,
                              top: 12,
                              height: 32,
                              background: "#64748b",
                              borderRadius: 4,
                              display: "flex",
                              alignItems: "center",
                              paddingLeft: 6,
                              paddingRight: 6,
                              color: "#fff",
                              fontSize: 10,
                              fontWeight: 600,
                              overflow: "hidden",
                              whiteSpace: "nowrap",
                              textOverflow: "ellipsis",
                              boxShadow: "0 1px 2px rgba(0,0,0,0.1)",
                            }}
                          >
                            {bar.code}
                          </div>
                        );
                      })}
                    </div>

                    {/* Scenario label */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "flex-end",
                        padding: "0 12px",
                        background: "#fef2f2",
                        borderRight: "1px solid #e2e8f0",
                        fontSize: 11,
                        fontWeight: 700,
                        color: "#dc2626",
                        letterSpacing: "0.05em",
                      }}
                    >
                      SCENARIO
                    </div>

                    {/* Scenario track */}
                    <div
                      style={{
                        position: "relative",
                        height: 56,
                        background: "#fffbfb",
                      }}
                    >
                      {/* Guide lines */}
                      {ticks.map((tick, i) => (
                        <div
                          key={`sg-${i}`}
                          style={{
                            position: "absolute",
                            left: `${tick.pct}%`,
                            top: 0,
                            bottom: 0,
                            borderLeft: "1px dashed #fee2e2",
                          }}
                        />
                      ))}
                      {/* Baseline finish marker (ghost reference) */}
                      {baselineFinishMs > 0 && (
                        <div
                          style={{
                            position: "absolute",
                            left: `${toPct(baselineFinishMs)}%`,
                            top: 0,
                            bottom: 0,
                            borderLeft: "2px dashed #475569",
                            opacity: 0.35,
                          }}
                        />
                      )}
                      {/* Scenario finish marker */}
                      {scenarioFinishMs > 0 && (
                        <div
                          style={{
                            position: "absolute",
                            left: `${toPct(scenarioFinishMs)}%`,
                            top: 0,
                            bottom: 0,
                            borderLeft: "2px dashed #dc2626",
                          }}
                        />
                      )}
                      {/* Bars */}
                      {scenarioBars.map((bar) => {
                        const leftPct = toPct(bar.startMs);
                        const widthPct = Math.max(
                          toPct(bar.finishMs) - leftPct,
                          0.3
                        );
                        const startLabel = new Date(bar.startMs)
                          .toISOString()
                          .slice(0, 10);
                        const finishLabel = new Date(bar.finishMs)
                          .toISOString()
                          .slice(0, 10);
                        const isNew = !bar.wasCritical;
                        return (
                          <div
                            key={bar.id}
                            title={`${bar.code} — ${bar.name}\n${startLabel} → ${finishLabel} (${bar.durationDays}d)${isNew ? "\nNEW on critical path" : ""}`}
                            style={{
                              position: "absolute",
                              left: `${leftPct}%`,
                              width: `${widthPct}%`,
                              top: 12,
                              height: 32,
                              background: isNew ? "#b91c1c" : "#dc2626",
                              border: isNew ? "2px solid #7f1d1d" : "none",
                              borderRadius: 4,
                              display: "flex",
                              alignItems: "center",
                              paddingLeft: 6,
                              paddingRight: 6,
                              color: "#fff",
                              fontSize: 10,
                              fontWeight: 600,
                              overflow: "hidden",
                              whiteSpace: "nowrap",
                              textOverflow: "ellipsis",
                              boxShadow: "0 1px 2px rgba(0,0,0,0.1)",
                            }}
                          >
                            {bar.code}
                          </div>
                        );
                      })}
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
                          height: 12,
                          background: "#64748b",
                          borderRadius: 2,
                        }}
                      />
                      <span>Baseline critical activity</span>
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
                          height: 12,
                          background: "#dc2626",
                          borderRadius: 2,
                        }}
                      />
                      <span>Scenario critical activity</span>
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
                          height: 12,
                          background: "#b91c1c",
                          border: "2px solid #7f1d1d",
                          borderRadius: 2,
                          boxSizing: "border-box",
                        }}
                      />
                      <span>Newly critical (not on original path)</span>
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
                          height: 16,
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
                          height: 16,
                          borderLeft: "2px dashed #dc2626",
                        }}
                      />
                      <span>
                        Scenario finish
                        {deltaDays > 0 ? ` (+${deltaDays}d slip)` : ""}
                      </span>
                    </div>
                  </div>

                  <p
                    className="muted"
                    style={{ fontSize: 11, marginTop: 12 }}
                  >
                    Only <strong>critical-path</strong> activities are
                    shown. Each bar is placed at its scheduled time on a
                    shared date axis — watch how scenario bars shift right
                    compared to baseline, and how the dashed finish lines
                    diverge. That gap is the slip.
                  </p>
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
              <h3 style={{ marginBottom: "1rem" }}>
                Delay Waterfall — SCL Protocol
              </h3>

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
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Responsibility</th>
                      <th>Total Delay (days)</th>
                      <th>EOT Entitled</th>
                      <th>SCL Protocol Basis</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>
                        <span
                          style={{ color: "#dc2626", fontWeight: 700 }}
                        >
                          Employer
                        </span>
                      </td>
                      <td>{tiaResult.totalEmployerDelay}d</td>
                      <td style={{ color: "#16a34a", fontWeight: 700 }}>
                        +{tiaResult.totalEmployerDelay}d
                      </td>
                      <td>
                        Employer-caused delay entitles Contractor to EOT
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <span
                          style={{ color: "#ea580c", fontWeight: 700 }}
                        >
                          Contractor
                        </span>
                      </td>
                      <td>{tiaResult.totalContractorDelay}d</td>
                      <td style={{ fontWeight: 700 }}>0d</td>
                      <td>
                        Contractor-caused delay — no EOT entitlement
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <span
                          style={{ color: "#64748b", fontWeight: 700 }}
                        >
                          Neutral / Force Majeure
                        </span>
                      </td>
                      <td>{tiaResult.totalNeutralDelay}d</td>
                      <td style={{ color: "#16a34a", fontWeight: 700 }}>
                        +{tiaResult.totalNeutralDelay}d
                      </td>
                      <td>
                        Neutral event — EOT per contract force majeure clause
                      </td>
                    </tr>
                  </tbody>
                  <tfoot>
                    <tr style={{ fontWeight: 700, fontSize: 15 }}>
                      <td>NET EOT</td>
                      <td>
                        {tiaResult.totalEmployerDelay +
                          tiaResult.totalContractorDelay +
                          tiaResult.totalNeutralDelay}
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
                        <td>{di.float_consumed}d</td>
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
                    Click &quot;Generate AI Analysis&quot; to get Grok-powered executive summary, EOT recommendation, and enhanced narratives for your TIA results.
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
                <p style={{ fontSize: 13 }}>
                  {tiaResult
                    ? "TIA results are loaded. Ask me to analyze delays, suggest mitigations, draft EOT claims, or explain the impact on your schedule."
                    : "Ask me about your schedule, critical path, float analysis, or potential delays. Run TIA first for full delay analysis context."}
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
    </>
  );
}
