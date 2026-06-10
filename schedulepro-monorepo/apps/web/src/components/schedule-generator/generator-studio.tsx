"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { ApiClient } from "@schedulepro/sdk";
import type { RunInlineCpmRequest } from "@schedulepro/contracts";
import {
  assessScheduleQuality,
  type ActivityInput,
  type DependencyInput,
  type InstantiatedActivity,
  type InstantiatedDependency,
  type ScheduleQualityReport,
} from "@schedulepro/domain";

import { runCpmOnWhiteboardAction } from "../../app/(workspace)/projects/[projectId]/whiteboard/actions";
import {
  PROJECT_TYPES,
  type ProjectTypeDefinition,
} from "../../lib/schedule-generator/project-types";
import {
  applyRefineOps,
  runGenerationPipeline,
  validateAndRepair,
  type GeneratedSchedule,
  type PipelineProgress,
  type RepairLogEntry,
} from "../../lib/schedule-generator/pipeline";
import type { RefineResponse } from "../../lib/schedule-generator/stage-schemas";
import { ActivityFlow, type FlowActivityCpm } from "../build-from-template/activity-flow";

/**
 * Generator Studio — the 10X "Generate with AI" experience.
 *
 *   ┌────────────────────────────────────────────────────────┐
 *   │ stage strip: WBS → Activities n/m → Links → ✓ · Grade A │
 *   ├──────────────┬─────────────────────────────────────────┤
 *   │ config /     │   ActivityFlow rich graph               │
 *   │ refine chat /│   (pan·zoom·drag·minimap·critical path) │
 *   │ issues       │                                         │
 *   └──────────────┴─────────────────────────────────────────┘
 *
 * Reliability model ("works always"):
 *   - staged generation (small calls, retry per stage)
 *   - local validate+repair after every mutation
 *   - inline engine CPM with debounce/abort, local DCMA grade
 *   - draft persisted to localStorage per project
 */

const DEV_HEADERS: Record<string, string> = {
  "X-User-Id": "demo-user",
  "X-Org-Id": "demo-org",
  "X-Role": "owner",
};

const DRAFT_KEY = (projectId: string) => `pl:gen-draft:v1:${projectId}`;

interface ChatMessage {
  role: "user" | "assistant";
  text: string;
}

interface PersistedGenDraft {
  schedule: GeneratedSchedule | null;
  chat: ChatMessage[];
  projectName: string;
  startDate: string;
}

function loadDraft(projectId: string): Partial<PersistedGenDraft> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY(projectId));
    return raw ? (JSON.parse(raw) as PersistedGenDraft) : null;
  } catch {
    return null;
  }
}

type Phase = "configure" | "generating" | "ready";
type LeftTab = "config" | "refine" | "issues";

interface GeneratorStudioProps {
  projectId: string;
  apiBaseUrl: string;
}

export function GeneratorStudio({ projectId, apiBaseUrl }: GeneratorStudioProps) {
  const router = useRouter();
  const initial = useMemo(() => loadDraft(projectId) ?? {}, [projectId]);

  const [phase, setPhase] = useState<Phase>(
    initial.schedule ? "ready" : "configure"
  );
  const [leftTab, setLeftTab] = useState<LeftTab>(
    initial.schedule ? "refine" : "config"
  );

  // ── Config state ──
  const [selectedType, setSelectedType] =
    useState<ProjectTypeDefinition | null>(null);
  const [scopeStates, setScopeStates] = useState<
    Record<string, { included: boolean; customerScope: boolean }>
  >({});
  const [projectName, setProjectName] = useState(initial.projectName ?? "");
  const [durationMonths, setDurationMonths] = useState(36);
  const [startDate, setStartDate] = useState(
    initial.startDate ?? new Date().toISOString().slice(0, 10)
  );
  const [notes, setNotes] = useState("");

  // ── Generation state ──
  const [progress, setProgress] = useState<PipelineProgress | null>(null);
  const [schedule, setSchedule] = useState<GeneratedSchedule | null>(
    initial.schedule ?? null
  );
  const [repairs, setRepairs] = useState<RepairLogEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const generateAbortRef = useRef<AbortController | null>(null);

  // ── CPM + quality state ──
  const [cpmByCode, setCpmByCode] = useState<Map<string, FlowActivityCpm>>(
    () => new Map()
  );
  const [projectFinish, setProjectFinish] = useState<string | null>(null);
  const [cpmStatus, setCpmStatus] = useState<"idle" | "computing" | "engine" | "offline">("idle");
  const [quality, setQuality] = useState<ScheduleQualityReport | null>(null);
  const cpmAbortRef = useRef<AbortController | null>(null);

  // ── Chat state ──
  const [chat, setChat] = useState<ChatMessage[]>(initial.chat ?? []);
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const chatEndRef = useRef<HTMLDivElement>(null);

  // ── Export state ──
  const [exporting, setExporting] = useState(false);
  const [exportDone, setExportDone] = useState(false);

  const apiClient = useMemo(
    () => new ApiClient(apiBaseUrl, { headers: DEV_HEADERS }),
    [apiBaseUrl]
  );

  // ── Draft autosave ──
  useEffect(() => {
    const handle = window.setTimeout(() => {
      try {
        window.localStorage.setItem(
          DRAFT_KEY(projectId),
          JSON.stringify({
            schedule,
            chat,
            projectName,
            startDate,
          } satisfies PersistedGenDraft)
        );
      } catch {
        // storage unavailable — draft just won't survive refresh
      }
    }, 400);
    return () => window.clearTimeout(handle);
  }, [projectId, schedule, chat, projectName, startDate]);

  // ── Inline CPM + DCMA grade on every schedule change ──
  useEffect(() => {
    cpmAbortRef.current?.abort();
    if (!schedule || schedule.activities.length === 0) {
      setCpmByCode(new Map());
      setQuality(null);
      setCpmStatus("idle");
      return;
    }
    setCpmStatus("computing");
    const controller = new AbortController();
    cpmAbortRef.current = controller;
    const handle = window.setTimeout(async () => {
      const payload: RunInlineCpmRequest = {
        activities: schedule.activities.map((a) => ({
          id: a.code,
          duration: a.duration,
          calendarId: null,
          actualStart: null,
          actualFinish: null,
          plannedStart: null,
          constraintType: null,
          constraintDate: null,
          status: "not_started",
          percentComplete: null,
        })),
        dependencies: schedule.dependencies.map((d) => ({
          predecessorId: d.predecessorCode,
          successorId: d.successorCode,
          type: d.depType,
          lagDays: d.lag,
        })),
        calendars: [],
        projectStart: startDate,
        dataDate: null,
      };
      try {
        const result = await apiClient.runInlineCpm(payload, controller.signal);
        if (controller.signal.aborted) return;
        const next = new Map<string, FlowActivityCpm>();
        for (const a of result.activities) {
          next.set(a.id, {
            earlyStart: a.earlyStart,
            earlyFinish: a.earlyFinish,
            lateStart: a.lateStart,
            lateFinish: a.lateFinish,
            totalFloat: a.totalFloat,
            freeFloat: a.freeFloat,
            isCritical: a.isCritical,
          });
        }
        setCpmByCode(next);
        setProjectFinish(result.projectFinish);
        setCpmStatus("engine");
        // DCMA grade with engine floats.
        setQuality(computeQuality(schedule, next));
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setCpmStatus("offline");
        // Grade without floats — structural checks still run.
        setQuality(computeQuality(schedule, new Map()));
      }
    }, 300);
    return () => {
      window.clearTimeout(handle);
      controller.abort();
    };
  }, [schedule, startDate, apiClient]);

  // Scroll chat to bottom on new messages.
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chat]);

  // ── Handlers ──

  const handleSelectType = useCallback((pt: ProjectTypeDefinition) => {
    setSelectedType(pt);
    setDurationMonths(pt.defaultDurationMonths);
    const next: Record<string, { included: boolean; customerScope: boolean }> = {};
    for (const sp of pt.scopePackages) {
      next[sp.id] = { included: sp.defaultIncluded, customerScope: false };
    }
    setScopeStates(next);
    if (!projectName) setProjectName(pt.name);
  }, [projectName]);

  const handleGenerate = useCallback(async () => {
    if (!selectedType) return;
    setError(null);
    setPhase("generating");
    setExportDone(false);
    generateAbortRef.current?.abort();
    const controller = new AbortController();
    generateAbortRef.current = controller;
    try {
      const result = await runGenerationPipeline(
        {
          projectType: selectedType.id,
          projectName: projectName || selectedType.name,
          durationMonths,
          scopePackages: selectedType.scopePackages.map((sp) => ({
            name: sp.name,
            included: scopeStates[sp.id]?.included ?? sp.defaultIncluded,
            customerScope: scopeStates[sp.id]?.customerScope ?? false,
          })),
          notes,
        },
        setProgress,
        controller.signal
      );
      setSchedule(result.schedule);
      setRepairs(result.repairs);
      setPhase("ready");
      setLeftTab("refine");
      setChat([
        {
          role: "assistant",
          text: `Generated ${result.schedule.activities.length} activities across ${result.schedule.wbs.filter((w) => w.parentCode !== null || true).length} WBS nodes with ${result.schedule.dependencies.length} links${result.repairs.length > 0 ? ` (${result.repairs.length} auto-repairs applied)` : ""}. Tell me what to change — e.g. "compress commissioning to 60 days" or "add a switchyard package".`,
        },
      ]);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      setError(e instanceof Error ? e.message : "Generation failed");
      setPhase(schedule ? "ready" : "configure");
    }
  }, [selectedType, projectName, durationMonths, scopeStates, notes, schedule]);

  const handleRefine = useCallback(async () => {
    const instruction = chatInput.trim();
    if (!instruction || !schedule || chatBusy) return;
    setChatInput("");
    setChat((prev) => [...prev, { role: "user", text: instruction }]);
    setChatBusy(true);
    try {
      const res = await fetch("/api/generate-schedule/refine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction, schedule }),
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(payload?.error ?? `refine failed (${res.status})`);
      }
      const refine = (await res.json()) as RefineResponse;
      if (refine.ops.length === 0) {
        setChat((prev) => [...prev, { role: "assistant", text: refine.summary }]);
        return;
      }
      const appliedResult = applyRefineOps(schedule, refine.ops);
      const repaired = validateAndRepair(appliedResult.schedule);
      setSchedule(repaired.schedule);
      setRepairs(repaired.repairs);
      setExportDone(false);
      const skippedNote =
        appliedResult.skipped.length > 0
          ? ` (${appliedResult.skipped.length} ops skipped: ${appliedResult.skipped[0]}${appliedResult.skipped.length > 1 ? "…" : ""})`
          : "";
      setChat((prev) => [
        ...prev,
        {
          role: "assistant",
          text: `${refine.summary} — ${appliedResult.applied} change(s) applied${skippedNote}.`,
        },
      ]);
    } catch (e) {
      setChat((prev) => [
        ...prev,
        {
          role: "assistant",
          text: `Couldn't apply that: ${e instanceof Error ? e.message : "unknown error"}. Try rephrasing.`,
        },
      ]);
    } finally {
      setChatBusy(false);
    }
  }, [chatInput, schedule, chatBusy]);

  const handleExport = useCallback(async () => {
    if (!schedule) return;
    const needsConfirm = quality && quality.grade !== "A" && quality.grade !== "B";
    if (
      needsConfirm &&
      !window.confirm(
        `Schedule Quality is grade ${quality.grade}. Export anyway? You can refine it first to fix the issues.`
      )
    ) {
      return;
    }
    setExporting(true);
    setError(null);
    try {
      const res = await fetch(`${apiBaseUrl}/activities/bulk-import`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...DEV_HEADERS },
        body: JSON.stringify({
          projectId,
          wbs: schedule.wbs,
          activities: schedule.activities.map((a) => ({
            code: a.code,
            name: a.name,
            wbsCode: a.wbsCode,
            duration: a.duration,
            activityType: a.activityType,
          })),
          dependencies: schedule.dependencies.map((d) => ({
            predecessorCode: d.predecessorCode,
            successorCode: d.successorCode,
            type: d.depType,
            lag: d.lag,
          })),
        }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Export failed (${res.status}): ${text.slice(0, 300)}`);
      }
      // Authoritative CPM on the persisted schedule — engine writes
      // dates/floats to the DB so Activities/Gantt are live
      // immediately. Failure here is non-fatal (user can run CPM
      // from Compute Jobs); the export itself already succeeded.
      await runCpmOnWhiteboardAction(projectId).catch(() => null);
      setExportDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Export failed");
    } finally {
      setExporting(false);
    }
  }, [schedule, quality, apiBaseUrl, projectId]);

  const handleDiscard = useCallback(() => {
    if (!window.confirm("Discard the generated schedule and start over?")) return;
    try {
      window.localStorage.removeItem(DRAFT_KEY(projectId));
    } catch {
      // ignore
    }
    setSchedule(null);
    setChat([]);
    setQuality(null);
    setRepairs([]);
    setPhase("configure");
    setLeftTab("config");
    setExportDone(false);
  }, [projectId]);

  /** Clicking a node drops its code into the chat input for easy reference. */
  const handleNodeClick = useCallback((code: string) => {
    setLeftTab("refine");
    setChatInput((prev) => (prev.endsWith(" ") || prev === "" ? `${prev}${code} ` : `${prev} ${code} `));
  }, []);

  // ── Flow mapping ──
  const flowActivities = useMemo<InstantiatedActivity[]>(() => {
    if (!schedule) return [];
    return schedule.activities.map((a) => ({
      code: a.code,
      wbsCode: a.wbsCode,
      name: a.name,
      duration: a.duration,
      activityType: a.activityType,
      responsibility: "contractor" as const,
    }));
  }, [schedule]);

  const flowDependencies = useMemo<InstantiatedDependency[]>(() => {
    if (!schedule) return [];
    return schedule.dependencies.map((d) => ({
      predecessorCode: d.predecessorCode,
      successorCode: d.successorCode,
      type: d.depType.toLowerCase() as "fs" | "ss" | "ff" | "sf",
      lagDays: d.lag,
    }));
  }, [schedule]);

  const criticalCount = useMemo(() => {
    let n = 0;
    for (const c of cpmByCode.values()) if (c.isCritical) n += 1;
    return n;
  }, [cpmByCode]);

  return (
    <div style={rootStyle}>
      {/* ── Stage strip ── */}
      <div style={stripStyle}>
        <StageStrip phase={phase} progress={progress} />
        <div style={stripRightStyle}>
          {cpmStatus === "engine" && projectFinish && (
            <span style={finishChipStyle}>Finish {projectFinish}</span>
          )}
          {cpmStatus === "offline" && (
            <span style={offlineChipStyle}>⚠ engine offline</span>
          )}
          {quality && (
            <button
              type="button"
              onClick={() => setLeftTab("issues")}
              style={gradeChipStyle(quality.grade)}
              title={`Score ${quality.score}/100 — click for issues`}
            >
              Grade {quality.grade}
            </button>
          )}
          {schedule && (
            <button
              type="button"
              onClick={handleExport}
              disabled={exporting || exportDone}
              style={exportBtnStyle}
            >
              {exporting
                ? "Exporting…"
                : exportDone
                  ? "✓ Exported"
                  : "Export to Project"}
            </button>
          )}
          {exportDone && (
            <button
              type="button"
              onClick={() => router.push(`/projects/${projectId}/activities`)}
              style={openBtnStyle}
            >
              Open Activities →
            </button>
          )}
        </div>
      </div>

      {error && (
        <div style={errorBannerStyle}>
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} style={dismissBtnStyle}>
            ×
          </button>
        </div>
      )}

      <div style={bodyStyle}>
        {/* ── Left panel ── */}
        <aside style={leftPaneStyle}>
          {schedule && (
            <div style={tabRowStyle}>
              {(["refine", "issues", "config"] as LeftTab[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setLeftTab(t)}
                  style={{
                    ...tabBtnStyle,
                    ...(leftTab === t ? tabActiveStyle : {}),
                  }}
                >
                  {t === "refine" ? "✨ Refine" : t === "issues" ? `Issues${quality ? ` (${quality.issues.length})` : ""}` : "Config"}
                </button>
              ))}
            </div>
          )}

          {(leftTab === "config" || !schedule) && (
            <ConfigPanel
              selectedType={selectedType}
              onSelectType={handleSelectType}
              scopeStates={scopeStates}
              onScopeChange={setScopeStates}
              projectName={projectName}
              onProjectNameChange={setProjectName}
              durationMonths={durationMonths}
              onDurationChange={setDurationMonths}
              startDate={startDate}
              onStartDateChange={setStartDate}
              notes={notes}
              onNotesChange={setNotes}
              phase={phase}
              hasSchedule={schedule !== null}
              onGenerate={handleGenerate}
              onDiscard={handleDiscard}
            />
          )}

          {leftTab === "refine" && schedule && (
            <div style={chatPaneStyle}>
              <div style={chatScrollStyle}>
                {chat.map((m, i) => (
                  <div
                    key={i}
                    style={m.role === "user" ? chatUserStyle : chatAssistantStyle}
                  >
                    {m.text}
                  </div>
                ))}
                {chatBusy && <div style={chatAssistantStyle}>Thinking…</div>}
                <div ref={chatEndRef} />
              </div>
              <div style={chatInputRowStyle}>
                <textarea
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleRefine();
                    }
                  }}
                  placeholder='e.g. "compress commissioning to 60 days" — click a node to reference it'
                  style={chatTextareaStyle}
                  rows={2}
                  disabled={chatBusy}
                />
                <button
                  type="button"
                  onClick={() => void handleRefine()}
                  disabled={chatBusy || !chatInput.trim()}
                  style={chatSendBtnStyle}
                >
                  ➤
                </button>
              </div>
            </div>
          )}

          {leftTab === "issues" && schedule && (
            <IssuesPanel quality={quality} repairs={repairs} criticalCount={criticalCount} />
          )}
        </aside>

        {/* ── Graph ── */}
        <main style={graphPaneStyle}>
          {schedule ? (
            <div style={graphFillStyle}>
              <ActivityFlow
                activities={flowActivities}
                dependencies={flowDependencies}
                cpmByCode={cpmByCode}
                onNodeClick={handleNodeClick}
                fullscreen
              />
            </div>
          ) : phase === "generating" ? (
            <GeneratingOverlay progress={progress} />
          ) : (
            <div style={emptyGraphStyle}>
              <h3 style={{ margin: 0 }}>Your schedule will appear here</h3>
              <p style={{ color: "#64748b", maxWidth: 420, textAlign: "center" }}>
                Pick a project type on the left, tune the scope, and hit
                Generate. The AI builds the schedule in stages — WBS, then
                activities per package, then the dependency network — and
                grades it against DCMA-14 before you export.
              </p>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

// ── Quality computation ────────────────────────────────────

function computeQuality(
  schedule: GeneratedSchedule,
  cpm: Map<string, FlowActivityCpm>
): ScheduleQualityReport {
  const activities: ActivityInput[] = schedule.activities.map((a) => {
    const c = cpm.get(a.code);
    return {
      id: a.code,
      code: a.code,
      name: a.name,
      duration: a.duration,
      totalFloat: c ? c.totalFloat : null,
      isCritical: c?.isCritical ?? false,
      status: "not_started",
      activityType: a.activityType,
    };
  });
  const dependencies: DependencyInput[] = schedule.dependencies.map((d) => ({
    predecessorId: d.predecessorCode,
    successorId: d.successorCode,
  }));
  return assessScheduleQuality(activities, dependencies);
}

// ── Sub-components ─────────────────────────────────────────

function StageStrip({
  phase,
  progress,
}: {
  phase: Phase;
  progress: PipelineProgress | null;
}) {
  const stages = [
    { id: "wbs", label: "WBS" },
    { id: "activities", label: "Activities" },
    { id: "dependencies", label: "Links" },
    { id: "validate", label: "Validate" },
    { id: "done", label: "Ready" },
  ] as const;
  const order = ["wbs", "activities", "dependencies", "validate", "done"];
  const currentIdx =
    phase === "configure"
      ? -1
      : phase === "ready"
        ? order.length
        : progress
          ? order.indexOf(progress.stage)
          : 0;

  return (
    <div style={stageStripStyle}>
      {stages.map((s, i) => {
        const isDone = phase === "ready" || i < currentIdx;
        const isActive = phase === "generating" && i === currentIdx;
        const label =
          s.id === "activities" &&
          isActive &&
          progress?.total !== undefined
            ? `Activities ${progress.completed}/${progress.total}`
            : s.label;
        return (
          <span
            key={s.id}
            style={{
              ...stagePillStyle,
              ...(isDone ? stagePillDoneStyle : {}),
              ...(isActive ? stagePillActiveStyle : {}),
            }}
          >
            {isDone ? "✓ " : ""}
            {label}
          </span>
        );
      })}
    </div>
  );
}

function GeneratingOverlay({ progress }: { progress: PipelineProgress | null }) {
  const pct =
    progress?.stage === "activities" && progress.total
      ? Math.round(((progress.completed ?? 0) / progress.total) * 100)
      : null;
  return (
    <div style={emptyGraphStyle}>
      <div style={spinnerStyle} />
      <h3 style={{ margin: 0 }}>{progress?.message ?? "Starting…"}</h3>
      {pct !== null && (
        <div style={progressBarOuterStyle}>
          <div style={{ ...progressBarInnerStyle, width: `${pct}%` }} />
        </div>
      )}
      <p style={{ color: "#64748b", fontSize: "0.85rem" }}>
        Staged generation — each package is a separate small AI call, so
        nothing times out and you can watch it assemble.
      </p>
    </div>
  );
}

function ConfigPanel(props: {
  selectedType: ProjectTypeDefinition | null;
  onSelectType: (pt: ProjectTypeDefinition) => void;
  scopeStates: Record<string, { included: boolean; customerScope: boolean }>;
  onScopeChange: (
    next: Record<string, { included: boolean; customerScope: boolean }>
  ) => void;
  projectName: string;
  onProjectNameChange: (v: string) => void;
  durationMonths: number;
  onDurationChange: (v: number) => void;
  startDate: string;
  onStartDateChange: (v: string) => void;
  notes: string;
  onNotesChange: (v: string) => void;
  phase: Phase;
  hasSchedule: boolean;
  onGenerate: () => void;
  onDiscard: () => void;
}) {
  const {
    selectedType,
    onSelectType,
    scopeStates,
    onScopeChange,
    projectName,
    onProjectNameChange,
    durationMonths,
    onDurationChange,
    startDate,
    onStartDateChange,
    notes,
    onNotesChange,
    phase,
    hasSchedule,
    onGenerate,
    onDiscard,
  } = props;

  return (
    <div style={configScrollStyle}>
      <h3 style={configHeaderStyle}>Project type</h3>
      <div style={typeGridStyle}>
        {PROJECT_TYPES.map((pt) => (
          <button
            key={pt.id}
            type="button"
            onClick={() => onSelectType(pt)}
            style={{
              ...typeCardStyle,
              ...(selectedType?.id === pt.id ? typeCardActiveStyle : {}),
            }}
          >
            <strong style={{ fontSize: "0.85rem" }}>{pt.name}</strong>
            <span style={typeCardMetaStyle}>
              {pt.scopePackages.length} packages · ~{pt.defaultDurationMonths}mo
            </span>
          </button>
        ))}
      </div>

      {selectedType && (
        <>
          <h3 style={configHeaderStyle}>Scope</h3>
          <div style={scopeListStyle}>
            {selectedType.scopePackages.map((sp) => {
              const st = scopeStates[sp.id] ?? {
                included: sp.defaultIncluded,
                customerScope: false,
              };
              return (
                <div key={sp.id} style={scopeRowStyle}>
                  <label style={scopeLabelStyle}>
                    <input
                      type="checkbox"
                      checked={st.included || st.customerScope}
                      onChange={(e) =>
                        onScopeChange({
                          ...scopeStates,
                          [sp.id]: {
                            included: e.target.checked,
                            customerScope: st.customerScope && e.target.checked,
                          },
                        })
                      }
                    />
                    <span>{sp.name}</span>
                  </label>
                  {sp.canBeCustomerScope && (st.included || st.customerScope) && (
                    <button
                      type="button"
                      onClick={() =>
                        onScopeChange({
                          ...scopeStates,
                          [sp.id]: {
                            included: !st.customerScope ? false : true,
                            customerScope: !st.customerScope,
                          },
                        })
                      }
                      style={{
                        ...customerToggleStyle,
                        ...(st.customerScope ? customerToggleOnStyle : {}),
                      }}
                      title="Customer scope = interface milestones only, no activities"
                    >
                      Customer
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          <h3 style={configHeaderStyle}>Details</h3>
          <label style={fieldLabelStyle}>
            Project name
            <input
              type="text"
              value={projectName}
              onChange={(e) => onProjectNameChange(e.target.value)}
              style={fieldInputStyle}
            />
          </label>
          <div style={{ display: "flex", gap: 8 }}>
            <label style={{ ...fieldLabelStyle, flex: 1 }}>
              Duration (months)
              <input
                type="number"
                min={1}
                max={240}
                value={durationMonths}
                onChange={(e) =>
                  onDurationChange(
                    Math.max(1, parseInt(e.target.value, 10) || 1)
                  )
                }
                style={fieldInputStyle}
              />
            </label>
            <label style={{ ...fieldLabelStyle, flex: 1 }}>
              Start date
              <input
                type="date"
                value={startDate}
                onChange={(e) => onStartDateChange(e.target.value)}
                style={fieldInputStyle}
              />
            </label>
          </div>
          <label style={fieldLabelStyle}>
            Notes (optional)
            <textarea
              value={notes}
              onChange={(e) => onNotesChange(e.target.value)}
              placeholder="Site constraints, monsoon windows, client hold points…"
              style={{ ...fieldInputStyle, minHeight: 60, resize: "vertical" }}
            />
          </label>

          <button
            type="button"
            onClick={onGenerate}
            disabled={phase === "generating"}
            style={generateBtnStyle}
          >
            {phase === "generating"
              ? "Generating…"
              : hasSchedule
                ? "↻ Regenerate (replaces current)"
                : "⚡ Generate Schedule"}
          </button>
          {hasSchedule && (
            <button type="button" onClick={onDiscard} style={discardBtnStyle}>
              Discard draft
            </button>
          )}
        </>
      )}
    </div>
  );
}

function IssuesPanel({
  quality,
  repairs,
  criticalCount,
}: {
  quality: ScheduleQualityReport | null;
  repairs: RepairLogEntry[];
  criticalCount: number;
}) {
  if (!quality) {
    return <div style={configScrollStyle}>Quality check runs after CPM…</div>;
  }
  return (
    <div style={configScrollStyle}>
      <div style={qualitySummaryStyle}>
        <span style={{ ...bigGradeStyle, color: gradeColor(quality.grade) }}>
          {quality.grade}
        </span>
        <div>
          <div style={{ fontWeight: 700 }}>{quality.score}/100</div>
          <div style={{ fontSize: "0.75rem", color: "#64748b" }}>
            {criticalCount} critical-path activities ·{" "}
            {quality.tiaReliable ? "TIA-reliable" : "not TIA-reliable yet"}
          </div>
        </div>
      </div>

      {quality.issues.length === 0 && (
        <p style={{ color: "#059669", fontSize: "0.85rem" }}>
          No issues — this schedule passes the DCMA-14 gate.
        </p>
      )}
      {quality.issues.map((issue) => (
        <div key={issue.code} style={issueCardStyle(issue.severity)}>
          <strong style={{ fontSize: "0.8rem" }}>{issue.title}</strong>
          <p style={issueTextStyle}>{issue.message}</p>
          <p style={{ ...issueTextStyle, color: "#0f766e" }}>
            Fix: {issue.fixSuggestion}
          </p>
        </div>
      ))}

      {repairs.length > 0 && (
        <>
          <h4 style={{ ...configHeaderStyle, marginTop: 16 }}>
            Auto-repairs ({repairs.length})
          </h4>
          {repairs.slice(0, 20).map((r, i) => (
            <p key={i} style={repairLineStyle}>
              · {r.detail}
            </p>
          ))}
          {repairs.length > 20 && (
            <p style={repairLineStyle}>…and {repairs.length - 20} more</p>
          )}
        </>
      )}
    </div>
  );
}

// ── Styles ─────────────────────────────────────────────────

const rootStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  height: "calc(100vh - 120px)",
  minHeight: 560,
};

const stripStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  padding: "10px 24px",
  borderBottom: "1px solid #e2e8f0",
  background: "#ffffff",
  flexWrap: "wrap",
};

const stageStripStyle: React.CSSProperties = {
  display: "flex",
  gap: 6,
  alignItems: "center",
  flexWrap: "wrap",
};

const stagePillStyle: React.CSSProperties = {
  padding: "3px 10px",
  borderRadius: 12,
  fontSize: "0.72rem",
  fontWeight: 600,
  background: "#f1f5f9",
  color: "#94a3b8",
};

const stagePillDoneStyle: React.CSSProperties = {
  background: "#d1fae5",
  color: "#065f46",
};

const stagePillActiveStyle: React.CSSProperties = {
  background: "#dbeafe",
  color: "#1d4ed8",
  animation: "pulse 1.5s ease-in-out infinite",
};

const stripRightStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  alignItems: "center",
};

const finishChipStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  fontFamily: "ui-monospace, SF Mono, monospace",
  color: "#0f172a",
  background: "#f1f5f9",
  padding: "3px 8px",
  borderRadius: 6,
};

const offlineChipStyle: React.CSSProperties = {
  fontSize: "0.72rem",
  color: "#991b1b",
  background: "#fee2e2",
  padding: "3px 8px",
  borderRadius: 6,
  fontWeight: 600,
};

function gradeChipStyle(grade: string): React.CSSProperties {
  return {
    fontSize: "0.8rem",
    fontWeight: 800,
    padding: "4px 12px",
    borderRadius: 8,
    border: "none",
    cursor: "pointer",
    color: "#ffffff",
    background: gradeColor(grade),
  };
}

function gradeColor(grade: string): string {
  switch (grade) {
    case "A":
      return "#059669";
    case "B":
      return "#0891b2";
    case "C":
      return "#d97706";
    default:
      return "#dc2626";
  }
}

const exportBtnStyle: React.CSSProperties = {
  padding: "7px 16px",
  background: "#2563eb",
  color: "#fff",
  border: "none",
  borderRadius: 6,
  fontWeight: 700,
  cursor: "pointer",
  fontSize: "0.85rem",
};

const openBtnStyle: React.CSSProperties = {
  ...exportBtnStyle,
  background: "#059669",
};

const errorBannerStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  padding: "8px 24px",
  background: "#fef2f2",
  borderBottom: "1px solid #fecaca",
  color: "#991b1b",
  fontSize: "0.85rem",
};

const dismissBtnStyle: React.CSSProperties = {
  border: "none",
  background: "transparent",
  fontSize: 18,
  cursor: "pointer",
  color: "#991b1b",
};

const bodyStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "380px 1fr",
  flex: 1,
  minHeight: 0,
};

const leftPaneStyle: React.CSSProperties = {
  borderRight: "1px solid #e2e8f0",
  background: "#ffffff",
  display: "flex",
  flexDirection: "column",
  minHeight: 0,
};

const tabRowStyle: React.CSSProperties = {
  display: "flex",
  borderBottom: "1px solid #e2e8f0",
};

const tabBtnStyle: React.CSSProperties = {
  flex: 1,
  padding: "10px 8px",
  border: "none",
  background: "transparent",
  fontSize: "0.8rem",
  fontWeight: 600,
  color: "#64748b",
  cursor: "pointer",
  borderBottom: "2px solid transparent",
};

const tabActiveStyle: React.CSSProperties = {
  color: "#1d4ed8",
  borderBottom: "2px solid #2563eb",
};

const configScrollStyle: React.CSSProperties = {
  overflow: "auto",
  padding: 16,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  minHeight: 0,
};

const configHeaderStyle: React.CSSProperties = {
  margin: "8px 0 4px",
  fontSize: "0.72rem",
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  color: "#475569",
};

const typeGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr 1fr",
  gap: 8,
};

const typeCardStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  padding: 10,
  borderRadius: 8,
  border: "1px solid #e2e8f0",
  background: "#ffffff",
  cursor: "pointer",
  textAlign: "left",
};

const typeCardActiveStyle: React.CSSProperties = {
  borderColor: "#2563eb",
  background: "#eff6ff",
  boxShadow: "0 0 0 1px #2563eb",
};

const typeCardMetaStyle: React.CSSProperties = {
  fontSize: "0.68rem",
  color: "#64748b",
};

const scopeListStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
};

const scopeRowStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 8,
};

const scopeLabelStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  alignItems: "center",
  fontSize: "0.82rem",
  color: "#0f172a",
};

const customerToggleStyle: React.CSSProperties = {
  fontSize: "0.65rem",
  padding: "2px 8px",
  borderRadius: 10,
  border: "1px solid #cbd5e1",
  background: "#fff",
  color: "#64748b",
  cursor: "pointer",
  fontWeight: 600,
};

const customerToggleOnStyle: React.CSSProperties = {
  background: "#fef3c7",
  borderColor: "#f59e0b",
  color: "#92400e",
};

const fieldLabelStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: "0.78rem",
  fontWeight: 600,
  color: "#0f172a",
};

const fieldInputStyle: React.CSSProperties = {
  padding: "7px 9px",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  fontSize: "0.85rem",
  fontWeight: 400,
};

const generateBtnStyle: React.CSSProperties = {
  marginTop: 12,
  padding: "11px 16px",
  background: "#0f172a",
  color: "#fff",
  border: "none",
  borderRadius: 8,
  fontWeight: 700,
  fontSize: "0.9rem",
  cursor: "pointer",
};

const discardBtnStyle: React.CSSProperties = {
  padding: "7px 12px",
  fontSize: "0.75rem",
  borderRadius: 6,
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#991b1b",
  cursor: "pointer",
  fontWeight: 600,
};

const chatPaneStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flex: 1,
  minHeight: 0,
};

const chatScrollStyle: React.CSSProperties = {
  flex: 1,
  overflow: "auto",
  padding: 12,
  display: "flex",
  flexDirection: "column",
  gap: 8,
};

const chatUserStyle: React.CSSProperties = {
  alignSelf: "flex-end",
  maxWidth: "85%",
  background: "#2563eb",
  color: "#fff",
  padding: "8px 12px",
  borderRadius: "12px 12px 2px 12px",
  fontSize: "0.82rem",
  lineHeight: 1.4,
};

const chatAssistantStyle: React.CSSProperties = {
  alignSelf: "flex-start",
  maxWidth: "90%",
  background: "#f1f5f9",
  color: "#0f172a",
  padding: "8px 12px",
  borderRadius: "12px 12px 12px 2px",
  fontSize: "0.82rem",
  lineHeight: 1.4,
};

const chatInputRowStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  padding: 12,
  borderTop: "1px solid #e2e8f0",
};

const chatTextareaStyle: React.CSSProperties = {
  flex: 1,
  padding: "8px 10px",
  borderRadius: 8,
  border: "1px solid #cbd5e1",
  fontSize: "0.82rem",
  resize: "none",
  fontFamily: "inherit",
};

const chatSendBtnStyle: React.CSSProperties = {
  width: 40,
  borderRadius: 8,
  border: "none",
  background: "#2563eb",
  color: "#fff",
  fontSize: 16,
  cursor: "pointer",
};

const graphPaneStyle: React.CSSProperties = {
  minWidth: 0,
  minHeight: 0,
  display: "flex",
  background: "#f8fafc",
};

const graphFillStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: "flex",
  padding: 12,
};

const emptyGraphStyle: React.CSSProperties = {
  flex: 1,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: 12,
  padding: 24,
};

const spinnerStyle: React.CSSProperties = {
  width: 36,
  height: 36,
  borderRadius: "50%",
  border: "4px solid #e2e8f0",
  borderTopColor: "#2563eb",
  animation: "spin 0.9s linear infinite",
};

const progressBarOuterStyle: React.CSSProperties = {
  width: 280,
  height: 8,
  borderRadius: 4,
  background: "#e2e8f0",
  overflow: "hidden",
};

const progressBarInnerStyle: React.CSSProperties = {
  height: "100%",
  background: "#2563eb",
  transition: "width 0.4s ease",
};

const qualitySummaryStyle: React.CSSProperties = {
  display: "flex",
  gap: 12,
  alignItems: "center",
  padding: 12,
  borderRadius: 8,
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
};

const bigGradeStyle: React.CSSProperties = {
  fontSize: "2rem",
  fontWeight: 800,
};

function issueCardStyle(severity: string): React.CSSProperties {
  const colours: Record<string, { bg: string; border: string }> = {
    critical: { bg: "#fef2f2", border: "#fecaca" },
    warning: { bg: "#fffbeb", border: "#fde68a" },
    info: { bg: "#eff6ff", border: "#bfdbfe" },
  };
  const c = colours[severity] ?? colours.info;
  return {
    padding: 10,
    borderRadius: 8,
    background: c.bg,
    border: `1px solid ${c.border}`,
    display: "flex",
    flexDirection: "column",
    gap: 4,
  };
}

const issueTextStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.74rem",
  color: "#334155",
  lineHeight: 1.4,
};

const repairLineStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.72rem",
  color: "#64748b",
  lineHeight: 1.5,
};
