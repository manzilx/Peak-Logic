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
  runGenerationPipeline,
  type GeneratedSchedule,
  type PipelineProgress,
  type RepairLogEntry,
} from "../../lib/schedule-generator/pipeline";
import {
  RefineCopilot,
  type CopilotChatMessage,
  type RefineApplyPayload,
  type RefineCopilotHandle,
} from "../copilot/refine-copilot";
import { IssuesPanel } from "../copilot/issues-panel";
import { buildFixInstruction } from "../copilot/quick-actions";
import {
  useScheduleHistory,
  type HistoryEntry,
} from "../copilot/use-schedule-history";
import { ActivityFlow, type FlowActivityCpm } from "../build-from-template/activity-flow";
import {
  ActivityEditor,
  type CpmSource,
  type ExternalCpm,
} from "../build-from-template/activity-editor";
import {
  applyInstantiatedEdits,
  genSchedulesEqual,
} from "../../lib/schedule-generator/gen-bridge";
import { NodeInspector } from "../schedule-editor/node-inspector";
import { PanelSplitter } from "../schedule-editor/panel-splitter";
import { useStudioLayout } from "../schedule-editor/use-studio-layout";
import {
  computeOpenEnds,
  validateNewDependency,
} from "../../lib/schedule-editor/graph-mutations";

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

interface PersistedGenDraft {
  schedule: GeneratedSchedule | null;
  chat: CopilotChatMessage[];
  projectName: string;
  startDate: string;
  /** Optional — absent in older drafts. */
  durationMonths?: number;
  notes?: string;
  /** Optional — only the most recent few undo entries (see the autosave
   *  effect's comment for why it's capped). Absent in older drafts. */
  history?: HistoryEntry<GeneratedSchedule>[];
}

/** Minimal structural check on a restored draft's `schedule` — just
 *  enough to guarantee the mount-time CPM effect
 *  (`schedule.activities.length`) and `flowDependencies`
 *  (`d.depType.toLowerCase()`) don't throw on a malformed/stale
 *  localStorage payload. A schedule that fails this discards the
 *  WHOLE draft rather than partially trusting it. */
function isValidDraftSchedule(schedule: unknown): schedule is GeneratedSchedule {
  if (!schedule || typeof schedule !== "object") return false;
  const s = schedule as { wbs?: unknown; activities?: unknown; dependencies?: unknown };
  return (
    Array.isArray(s.wbs) &&
    Array.isArray(s.activities) &&
    Array.isArray(s.dependencies) &&
    s.dependencies.every(
      (d) =>
        typeof d === "object" &&
        d !== null &&
        typeof (d as { depType?: unknown }).depType === "string"
    )
  );
}

/** Guards the persisted `history` field the same way `isValidDraftSchedule`
 *  guards `schedule` — but a bad history is dropped, NOT treated as
 *  invalidating the whole draft, since undo/redo is a convenience on top
 *  of the schedule, not the schedule itself. */
function isValidDraftHistory(
  history: unknown
): history is HistoryEntry<GeneratedSchedule>[] {
  return (
    Array.isArray(history) &&
    history.every(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        typeof (e as { label?: unknown }).label === "string" &&
        typeof (e as { snapshot?: unknown }).snapshot === "object" &&
        (e as { snapshot?: unknown }).snapshot !== null
    )
  );
}

function loadDraft(projectId: string): Partial<PersistedGenDraft> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY(projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedGenDraft;
    if (parsed.schedule && !isValidDraftSchedule(parsed.schedule)) {
      return null; // malformed schedule — discard the whole draft
    }
    if (parsed.history && !isValidDraftHistory(parsed.history)) {
      delete parsed.history; // malformed history — drop it, keep the rest
    }
    return parsed;
  } catch {
    return null;
  }
}

type Phase = "configure" | "generating" | "ready";
type LeftTab = "config" | "refine" | "issues";

interface GeneratorStudioProps {
  projectId: string;
  apiBaseUrl: string;
  /** The project's real start date — the sane default for a fresh
   *  draft's CPM anchor. A persisted draft's own `startDate` always
   *  wins (see the `startDate` state init below). */
  projectStartDate?: string | null;
}

export function GeneratorStudio({
  projectId,
  apiBaseUrl,
  projectStartDate,
}: GeneratorStudioProps) {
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
  const [durationMonths, setDurationMonths] = useState(
    initial.durationMonths ?? 36
  );
  const [startDate, setStartDate] = useState(
    initial.startDate ?? projectStartDate ?? new Date().toISOString().slice(0, 10)
  );
  const [notes, setNotes] = useState(initial.notes ?? "");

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
  const [chat, setChat] = useState<CopilotChatMessage[]>(initial.chat ?? []);
  const copilotRef = useRef<RefineCopilotHandle>(null);

  /** Undo/redo over refine-applies (snapshot per applied step). */
  const history = useScheduleHistory<GeneratedSchedule>();

  // Seed the undo stack from the persisted draft — once, on mount, so a
  // reload doesn't leave Undo/Redo looking broken while the chat still
  // shows every applied refine. Must run only once: repeating this on
  // every render would clobber live undo state built up afterward.
  useEffect(() => {
    if (initial.history && initial.history.length > 0) {
      history.restoreUndo(initial.history);
    }
  }, []);

  // ── Table drawer state ──
  const [drawerOpen, setDrawerOpen] = useState(false);
  /** Activity code shown in the floating inspector; null = closed. */
  const [inspectorCode, setInspectorCode] = useState<string | null>(null);

  // Resizable / collapsible workspace (shared with Build Studio,
  // persisted globally): drag the rail + drawer, or maximize the graph.
  const {
    layout,
    resizeRail,
    resizeDrawer,
    toggleRail,
    setRailCollapsed,
    resetRail,
    resetDrawer,
  } = useStudioLayout();
  const graphMaximized = layout.railCollapsed && !drawerOpen;
  const toggleMaximize = useCallback(() => {
    if (layout.railCollapsed && !drawerOpen) {
      setRailCollapsed(false);
      setDrawerOpen(true);
    } else {
      setRailCollapsed(true);
      setDrawerOpen(false);
    }
  }, [layout.railCollapsed, drawerOpen, setRailCollapsed]);
  /** Remounts the table editor on EXTERNAL schedule changes (refine
   *  apply, undo/redo, regenerate) — the editor owns its rows from
   *  initialActivities, so without the remount a later table keystroke
   *  would re-apply a stale snapshot and silently revert the external
   *  change. Never bumped for editor-origin edits. */
  const [revision, setRevision] = useState(0);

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
      const draft: PersistedGenDraft = {
        schedule,
        chat,
        projectName,
        startDate,
        durationMonths,
        notes,
        // Only the most recent 3 — snapshots are whole schedules and the
        // localStorage quota is ~5MB; a failed write loses the entire
        // draft, not just the history, so we keep this slice small.
        history: history.recentUndo(3),
      };
      try {
        window.localStorage.setItem(DRAFT_KEY(projectId), JSON.stringify(draft));
      } catch {
        // Write failed — likely the history snapshots pushed it over
        // quota. Retry once without them so an oversized history can
        // never cost the user their schedule/chat.
        try {
          window.localStorage.setItem(
            DRAFT_KEY(projectId),
            JSON.stringify({ ...draft, history: [] })
          );
        } catch {
          // storage unavailable — draft just won't survive refresh
        }
      }
    }, 400);
    return () => window.clearTimeout(handle);
  }, [projectId, schedule, chat, projectName, startDate, durationMonths, notes, history]);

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
          // Pass set_constraint results through so the live finish
          // preview reflects them (enums match InlineActivitySchema).
          constraintType: a.constraintType ?? null,
          constraintDate: a.constraintDate ?? null,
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
      history.clear();
      setRevision((r) => r + 1);
      setPhase("ready");
      setLeftTab("refine");
      setChat([
        {
          role: "assistant",
          text: `Generated ${result.schedule.activities.length} activities across ${result.schedule.wbs.length} WBS nodes with ${result.schedule.dependencies.length} links${result.repairs.length > 0 ? ` (${result.repairs.length} auto-repairs applied)` : ""}. Tell me what to change — e.g. "compress commissioning to 60 days" or "add a switchyard package".`,
        },
      ]);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      setError(e instanceof Error ? e.message : "Generation failed");
      setPhase(schedule ? "ready" : "configure");
    }
  }, [selectedType, projectName, durationMonths, scopeStates, notes, schedule, history]);

  /** Copilot applied+repaired a refine — adopt the new schedule. */
  const handleRefineApply = useCallback(
    (payload: RefineApplyPayload) => {
      setError(null);
      if (schedule) history.record(payload.summary.slice(0, 60), schedule);
      setSchedule(payload.schedule);
      setRepairs(payload.repairs);
      setRevision((r) => r + 1);
      setExportDone(false);
    },
    [schedule, history]
  );

  const handleUndo = useCallback(() => {
    setError(null);
    if (!schedule) return;
    const snap = history.undo(schedule);
    if (!snap) return;
    setSchedule(snap);
    setRevision((r) => r + 1);
    setExportDone(false);
  }, [schedule, history]);

  const handleRedo = useCallback(() => {
    setError(null);
    if (!schedule) return;
    const snap = history.redo(schedule);
    if (!snap) return;
    setSchedule(snap);
    setRevision((r) => r + 1);
    setExportDone(false);
  }, [schedule, history]);

  /** Table-drawer edits lift here (debounced by the editor). Convert
   *  back to Gen form PRESERVING the generator's WBS tree, and drop
   *  the mount echo (value-equal apply) so a drawer open/remount
   *  never re-triggers CPM, draft save, or pending-proposal churn. */
  const handleEditorApply = useCallback(
    (acts: InstantiatedActivity[], deps: InstantiatedDependency[]) => {
      setSchedule((prev) => {
        if (!prev) return prev;
        const next = applyInstantiatedEdits(prev, acts, deps);
        return genSchedulesEqual(prev, next) ? prev : next;
      });
      setExportDone(false);
    },
    []
  );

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
            description: a.description,
            constraintType: a.constraintType ?? undefined,
            constraintDate: a.constraintDate ?? undefined,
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
      history.clear();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Export failed");
    } finally {
      setExporting(false);
    }
  }, [schedule, quality, apiBaseUrl, projectId, history]);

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
    setDrawerOpen(false);
    setInspectorCode(null);
    setRevision((r) => r + 1);
    history.clear();
  }, [projectId, history]);

  /** Graph node click → open the inspector. (The old insert-into-chat
   *  behavior lives on as a button inside the inspector.) */
  const handleNodeClick = useCallback((code: string) => {
    setInspectorCode(code);
  }, []);

  /** Inspector / edge edits — external changes: convert back to Gen
   *  form (WBS-preserving) and remount the table via revision bump. */
  const handleInspectorEdit = useCallback(
    (acts: InstantiatedActivity[], deps: InstantiatedDependency[]) => {
      setSchedule((prev) => {
        if (!prev) return prev;
        const next = applyInstantiatedEdits(prev, acts, deps);
        return genSchedulesEqual(prev, next) ? prev : next;
      });
      setRevision((r) => r + 1);
      setExportDone(false);
    },
    []
  );

  /** Edge popover: patch ALL Gen deps matching the pred→succ pair
   *  (visual edges are deduped — see ActivityFlow ghost-edge note). */
  const handleEdgeUpdate = useCallback(
    (
      pred: string,
      succ: string,
      patch: { type?: InstantiatedDependency["type"]; lagDays?: number }
    ) => {
      setSchedule((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          dependencies: prev.dependencies.map((d) =>
            d.predecessorCode === pred && d.successorCode === succ
              ? {
                  ...d,
                  depType: patch.type
                    ? (patch.type.toUpperCase() as "FS" | "SS" | "FF" | "SF")
                    : d.depType,
                  lag: patch.lagDays ?? d.lag,
                }
              : d
          ),
        };
      });
      setRevision((r) => r + 1);
      setExportDone(false);
    },
    []
  );

  const handleEdgeDelete = useCallback((pred: string, succ: string) => {
    setSchedule((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        dependencies: prev.dependencies.filter(
          (d) => !(d.predecessorCode === pred && d.successorCode === succ)
        ),
      };
    });
    setRevision((r) => r + 1);
    setExportDone(false);
  }, []);

  /** Drag-to-link: validate against current deps; reject with reason. */
  const handleCreateDependency = useCallback(
    (pred: string, succ: string): string | null => {
      if (!schedule) return "No schedule yet.";
      const err = validateNewDependency(schedule.dependencies, pred, succ);
      if (err) return err;
      setSchedule((prev) =>
        prev
          ? {
              ...prev,
              dependencies: [
                ...prev.dependencies,
                {
                  predecessorCode: pred,
                  successorCode: succ,
                  depType: "FS" as const,
                  lag: 0,
                },
              ],
            }
          : prev
      );
      setRevision((r) => r + 1);
      setExportDone(false);
      return null;
    },
    [schedule]
  );

  /** The studio's own CPM effect stays the single engine authority —
   *  the table editor consumes its results instead of running a
   *  duplicate /cpm/run-inline per edit. */
  const externalCpm = useMemo<ExternalCpm>(() => {
    const sourceMap: Record<typeof cpmStatus, CpmSource> = {
      idle: "idle",
      computing: "computing",
      engine: "engine",
      offline: "fallback",
    };
    return {
      byCode: cpmByCode,
      source: sourceMap[cpmStatus],
      projectFinish,
    };
  }, [cpmByCode, cpmStatus, projectFinish]);

  // ── Flow mapping ──
  const flowActivities = useMemo<InstantiatedActivity[]>(() => {
    if (!schedule) return [];
    return schedule.activities.map((a) => ({
      code: a.code,
      wbsCode: a.wbsCode,
      name: a.name,
      duration: a.duration,
      activityType: a.activityType,
      responsibility: a.responsibility ?? ("contractor" as const),
      constraintType: a.constraintType ?? undefined,
      constraintDate: a.constraintDate ?? undefined,
      description: a.description,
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
          {schedule && (
            <>
              <button
                type="button"
                onClick={handleUndo}
                disabled={!history.canUndo}
                style={undoBtnStyle(!history.canUndo)}
                title={history.canUndo ? `Undo: ${history.undoLabel}` : "Nothing to undo"}
              >
                ↩ Undo
              </button>
              <button
                type="button"
                onClick={handleRedo}
                disabled={!history.canRedo}
                style={undoBtnStyle(!history.canRedo)}
                title={history.canRedo ? `Redo: ${history.redoLabel}` : "Nothing to redo"}
              >
                ↪ Redo
              </button>
              <button
                type="button"
                onClick={handleDiscard}
                style={discardHeaderBtnStyle}
                title="Discard the generated schedule and start over"
              >
                Discard draft
              </button>
            </>
          )}
          {cpmStatus === "engine" && projectFinish && (
            <span style={finishChipStyle}>Finish {projectFinish}</span>
          )}
          {cpmStatus === "offline" && (
            <span style={offlineChipStyle}>⚠ engine offline</span>
          )}
          {quality && cpmStatus === "computing" && (
            <button
              type="button"
              onClick={() => setLeftTab("issues")}
              style={gradingChipStyle}
              title="Waiting for CPM engine — grade refreshes automatically"
            >
              Grading…
            </button>
          )}
          {quality && cpmStatus !== "computing" && (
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
        {/* ── Left panel ── Collapsible only once a schedule exists;
             before that the ConfigPanel must stay visible to generate. */}
        {!(layout.railCollapsed && schedule) && (
          <>
            <aside style={{ ...leftPaneStyle, width: layout.railWidth }}>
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
            />
          )}

          {/* Copilot stays MOUNTED (hidden) on other tabs so input
              text and in-flight refines survive tab switches. */}
          {schedule && (
            <div
              style={{
                display: leftTab === "refine" ? "flex" : "none",
                flexDirection: "column",
                flex: 1,
                minHeight: 0,
              }}
            >
              <RefineCopilot
                ref={copilotRef}
                schedule={schedule}
                chat={chat}
                onChatChange={setChat}
                onApply={handleRefineApply}
                context={{
                  projectName: projectName || undefined,
                  durationMonths,
                  startDate,
                  notes: notes || undefined,
                }}
                placeholder='e.g. "compress commissioning to 60 days" — click a node to reference it'
              />
            </div>
          )}

          {leftTab === "issues" && schedule && (
            <IssuesPanel
              quality={quality}
              repairs={repairs}
              criticalCount={criticalCount}
              cpmPending={cpmStatus === "computing"}
              emptyText="Quality check runs after CPM…"
              onFixIssue={(issue) => {
                setLeftTab("refine");
                // Hand the model app-computed targets (open-ended codes,
                // worst floats) — deriving them from a 100+ row dependency
                // table is exactly the set arithmetic LLMs get wrong.
                copilotRef.current?.sendInstruction(
                  buildFixInstruction(issue, {
                    openEnds: computeOpenEnds(
                      schedule.dependencies.map((d) => ({
                        predecessorCode: d.predecessorCode,
                        successorCode: d.successorCode,
                      })),
                      schedule.activities.map((a) => a.code)
                    ),
                    topFloat: schedule.activities
                      .map((a) => ({
                        code: a.code,
                        totalFloat: cpmByCode.get(a.code)?.totalFloat ?? 0,
                      }))
                      .filter((t) => t.totalFloat > 200)
                      .sort((x, y) => y.totalFloat - x.totalFloat),
                  })
                );
              }}
            />
          )}
            </aside>
            <PanelSplitter
              orientation="vertical"
              onDrag={resizeRail}
              onReset={resetRail}
              ariaLabel="Resize the side panel"
            />
          </>
        )}

        {/* ── Graph ── */}
        <main style={graphPaneStyle}>
          {schedule && (
            <div style={graphToolbarStyle}>
              <button
                type="button"
                onClick={toggleRail}
                style={graphToolBtnStyle}
                title={layout.railCollapsed ? "Show side panel" : "Hide side panel"}
              >
                {layout.railCollapsed ? "▶ Panel" : "◀ Panel"}
              </button>
              <button
                type="button"
                onClick={toggleMaximize}
                style={graphToolBtnStyle}
                title={graphMaximized ? "Restore panels" : "Maximize diagram"}
              >
                {graphMaximized ? "⤡ Restore" : "⤢ Maximize"}
              </button>
            </div>
          )}
          {schedule ? (
            <div style={graphFillStyle}>
              <ActivityFlow
                activities={flowActivities}
                dependencies={flowDependencies}
                cpmByCode={cpmByCode}
                onNodeClick={handleNodeClick}
                onEdgeUpdate={handleEdgeUpdate}
                onEdgeDelete={handleEdgeDelete}
                onCreateDependency={handleCreateDependency}
                fullscreen
              />
              {inspectorCode && (
                <NodeInspector
                  code={inspectorCode}
                  activities={flowActivities}
                  dependencies={flowDependencies}
                  cpm={cpmByCode.get(inspectorCode) ?? null}
                  startDate={startDate}
                  activityTypeOptions={["task", "milestone"]}
                  onChange={handleInspectorEdit}
                  onClose={() => setInspectorCode(null)}
                  onInsertIntoChat={(code) => {
                    setLeftTab("refine");
                    copilotRef.current?.insertText(code);
                  }}
                />
              )}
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

      {/* ── Table drawer (mirrors Build Studio; externalCpm keeps the
             studio's inline-CPM effect as the single engine caller) ── */}
      {schedule && phase === "ready" && (
        <div style={drawerStyle}>
          {drawerOpen && (
            <PanelSplitter
              orientation="horizontal"
              onDrag={resizeDrawer}
              onReset={resetDrawer}
              ariaLabel="Resize the activity table"
            />
          )}
          <button
            type="button"
            onClick={() => setDrawerOpen((o) => !o)}
            style={drawerToggleStyle}
          >
            ▤ Activity Table ({schedule.activities.length}){" "}
            <span style={{ marginLeft: "auto" }}>{drawerOpen ? "▼" : "▲"}</span>
          </button>
          <div
            style={{
              ...drawerBodyStyle,
              height: drawerOpen ? layout.drawerHeight : 0,
              display: drawerOpen ? "block" : "none",
            }}
          >
            <ActivityEditor
              key={`rev-${revision}`}
              initialActivities={flowActivities}
              initialDependencies={flowDependencies}
              onApply={handleEditorApply}
              apiClient={apiClient}
              startDate={startDate}
              externalCpm={externalCpm}
              activityTypeOptions={["task", "milestone"]}
            />
          </div>
        </div>
      )}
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
      constraintType: a.constraintType ?? null,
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

const drawerStyle: React.CSSProperties = {
  borderTop: "1px solid #e2e8f0",
  background: "#ffffff",
};

const drawerToggleStyle: React.CSSProperties = {
  display: "flex",
  width: "100%",
  padding: "8px 24px",
  border: "none",
  background: "#f8fafc",
  fontSize: "0.8rem",
  fontWeight: 700,
  color: "#0f172a",
  cursor: "pointer",
  alignItems: "center",
};

const drawerBodyStyle: React.CSSProperties = {
  // Height is set inline from the resizable layout; keep scroll here.
  overflow: "auto",
  padding: "8px 24px 16px",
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

const gradingChipStyle: React.CSSProperties = {
  fontSize: "0.8rem",
  fontWeight: 700,
  padding: "4px 12px",
  borderRadius: 8,
  border: "1px solid #cbd5e1",
  cursor: "pointer",
  color: "#64748b",
  background: "#f1f5f9",
};

function undoBtnStyle(disabled: boolean): React.CSSProperties {
  return {
    padding: "5px 10px",
    fontSize: "0.75rem",
    fontWeight: 600,
    borderRadius: 6,
    border: "1px solid #cbd5e1",
    background: "#ffffff",
    color: disabled ? "#cbd5e1" : "#475569",
    cursor: disabled ? "default" : "pointer",
  };
}

/** Header sibling of Undo/Redo — same metrics, danger colouring, since
 *  it throws work away. Matches the destructive-button convention used
 *  for Delete elsewhere in the app (mirrors Build Studio's header). */
const discardHeaderBtnStyle: React.CSSProperties = {
  padding: "5px 10px",
  fontSize: "0.75rem",
  fontWeight: 600,
  borderRadius: 6,
  border: "1px solid #fecaca",
  background: "#ffffff",
  color: "#b91c1c",
  cursor: "pointer",
};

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
  display: "flex",
  flex: 1,
  minHeight: 0,
};

const leftPaneStyle: React.CSSProperties = {
  flex: "none",
  borderRight: "1px solid #e2e8f0",
  background: "#ffffff",
  display: "flex",
  flexDirection: "column",
  minHeight: 0,
  overflow: "hidden",
};

const graphToolbarStyle: React.CSSProperties = {
  position: "absolute",
  top: 8,
  left: 8,
  zIndex: 4,
  display: "flex",
  gap: 6,
};

const graphToolBtnStyle: React.CSSProperties = {
  padding: "4px 10px",
  fontSize: "0.72rem",
  fontWeight: 700,
  color: "#334155",
  background: "rgba(255,255,255,0.92)",
  border: "1px solid #cbd5e1",
  borderRadius: 6,
  cursor: "pointer",
  boxShadow: "0 1px 2px rgba(15,23,42,0.08)",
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

const graphPaneStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  display: "flex",
  background: "#f8fafc",
  // Anchor for the floating graph toolbar (collapse / maximize).
  position: "relative",
};

const graphFillStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: "flex",
  padding: 12,
  // Anchor for the floating NodeInspector overlay.
  position: "relative",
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

