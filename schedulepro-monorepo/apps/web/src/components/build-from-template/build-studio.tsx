"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { ApiClient } from "@schedulepro/sdk";
import type { BuildFromTemplateResult } from "@schedulepro/contracts";
import {
  SCHEDULE_TEMPLATES,
  getTemplate,
  instantiateTemplate,
  assessScheduleQuality,
  type ActivityInput,
  type DependencyInput,
  type InstantiatedActivity,
  type InstantiatedDependency,
  type ScheduleQualityReport,
} from "@schedulepro/domain";

import {
  fromGenSchedule,
  toGenSchedule,
} from "../../lib/schedule-generator/gen-bridge";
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
import { ActivityEditor } from "./activity-editor";
import { ActivityFlow, type FlowActivityCpm } from "./activity-flow";
import { NodeInspector } from "../schedule-editor/node-inspector";
import { PanelSplitter } from "../schedule-editor/panel-splitter";
import { useStudioLayout } from "../schedule-editor/use-studio-layout";
import {
  computeOpenEnds,
  validateNewDependency,
} from "../../lib/schedule-editor/graph-mutations";

/**
 * Build Studio — the graph-centric rebuild of "Build from Scratch".
 *
 *   ┌──────────────────────────────────────────────────────────┐
 *   │ header: seed · finish chip · engine status · Grade · Build│
 *   ├───────────┬──────────────────────────────────────────────┤
 *   │ Refine /  │   ActivityFlow rich graph (centerpiece)      │
 *   │ Issues /  │   pan · zoom · drag · minimap · critical red │
 *   │ Setup     │                                              │
 *   ├───────────┴──────────────────────────────────────────────┤
 *   │ ▤ Activity Table (collapsible drawer, spreadsheet editor)│
 *   └──────────────────────────────────────────────────────────┘
 *
 * Replaces the old 6-step wizard. The seed step (Blank / Generic
 * EPC / Hydro EPC + start date) is a single overlay; everything
 * after is live: edits in the table or the refine chat flow into
 * the graph, engine CPM, and the DCMA-14 grade continuously.
 *
 * Reliability: draft persists to localStorage per project; the
 * table drawer stays mounted (hidden) so engine CPM keeps running
 * while you work in the graph; refine output is validated +
 * auto-repaired before it touches state.
 */

const DEV_HEADERS: Record<string, string> = {
  "X-User-Id": "demo-user",
  "X-Org-Id": "demo-org",
  "X-Role": "owner",
};

const DRAFT_KEY = (projectId: string) => `pl:bfs-studio:v1:${projectId}`;

/** Snapshot shape recorded by this studio's undo/redo — must match the
 *  T instantiated below via `useScheduleHistory<...>()`. */
type ScheduleSnapshot = {
  activities: InstantiatedActivity[];
  dependencies: InstantiatedDependency[];
};

interface PersistedDraft {
  templateId: string | null;
  projectName: string;
  startDate: string;
  activities: InstantiatedActivity[] | null;
  dependencies: InstantiatedDependency[] | null;
  chat: CopilotChatMessage[];
  /** Optional refine context — absent in older drafts. */
  durationMonths?: number;
  notes?: string;
  /** Last few undo entries, oldest→newest — see the autosave effect
   *  for why only 3 are kept. Absent in older drafts. */
  history?: HistoryEntry<ScheduleSnapshot>[];
}

/** Minimal structural check on a restored draft's `activities` /
 *  `dependencies` — enough to guarantee mount-time reads
 *  (`activities.length`, `dependencies.map(d => d.type)`, etc.) don't
 *  throw on a malformed/stale localStorage payload. Failing this
 *  discards the WHOLE draft rather than partially trusting it.
 *  `history` is checked separately (see `sanitizeHistory` below) since
 *  a bad undo entry should only cost undo/redo, not the whole draft. */
function isValidDraftShape(draft: PersistedDraft): boolean {
  if (draft.activities != null && !Array.isArray(draft.activities)) {
    return false;
  }
  if (draft.dependencies != null) {
    if (!Array.isArray(draft.dependencies)) return false;
    const validDep = (d: unknown): d is InstantiatedDependency =>
      typeof d === "object" &&
      d !== null &&
      typeof (d as InstantiatedDependency).predecessorCode === "string" &&
      typeof (d as InstantiatedDependency).successorCode === "string" &&
      typeof (d as InstantiatedDependency).type === "string";
    if (!draft.dependencies.every(validDep)) return false;
  }
  return true;
}

/** Drops a malformed `history` instead of failing the whole draft —
 *  absent (older drafts) is fine; present-but-bad is just discarded. */
function sanitizeHistory(
  history: unknown
): HistoryEntry<ScheduleSnapshot>[] | undefined {
  const validEntry = (e: unknown): e is HistoryEntry<ScheduleSnapshot> =>
    typeof e === "object" &&
    e !== null &&
    typeof (e as HistoryEntry<ScheduleSnapshot>).label === "string" &&
    typeof (e as HistoryEntry<ScheduleSnapshot>).snapshot === "object" &&
    (e as HistoryEntry<ScheduleSnapshot>).snapshot !== null;
  if (!Array.isArray(history) || !history.every(validEntry)) return undefined;
  return history;
}

function loadDraft(projectId: string): Partial<PersistedDraft> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY(projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedDraft;
    if (!isValidDraftShape(parsed)) return null; // malformed shape — discard the whole draft
    parsed.history = sanitizeHistory(parsed.history);
    return parsed;
  } catch {
    return null;
  }
}

type LeftTab = "refine" | "issues" | "setup";

interface BuildStudioProps {
  projectId: string;
  apiBaseUrl: string;
  /** The project's real start date, if known. Seeds `startDate` when
   *  there's no persisted draft — otherwise CPM anchors on today's
   *  date, shifting every generated activity date. */
  projectStartDate?: string | null;
}

export function BuildStudio({
  projectId,
  apiBaseUrl,
  projectStartDate,
}: BuildStudioProps) {
  const router = useRouter();
  const initial = useMemo(() => loadDraft(projectId) ?? {}, [projectId]);

  const [templateId, setTemplateId] = useState<string | null>(
    initial.templateId ?? null
  );
  const [projectName, setProjectName] = useState(initial.projectName ?? "");
  // Draft wins (explicit user edit), then the project's real start
  // date, then today as a last resort — never anchor CPM on today
  // when the project's actual start is known.
  const [startDate, setStartDate] = useState(
    initial.startDate ?? projectStartDate ?? new Date().toISOString().slice(0, 10)
  );
  const [durationMonths, setDurationMonths] = useState<number | undefined>(
    initial.durationMonths
  );
  const [notes, setNotes] = useState(initial.notes ?? "");
  const [activities, setActivities] = useState<InstantiatedActivity[] | null>(
    initial.activities ?? null
  );
  const [dependencies, setDependencies] = useState<
    InstantiatedDependency[] | null
  >(initial.dependencies ?? null);
  /** Bumped on EXTERNAL changes (refine chat, reset) to remount the
   *  table editor with fresh initial state. Editor-originated edits
   *  flow up via onApply and must NOT bump this. */
  const [revision, setRevision] = useState(0);

  const [leftTab, setLeftTab] = useState<LeftTab>("refine");
  const [drawerOpen, setDrawerOpen] = useState(true);
  /** Activity code shown in the floating inspector; null = closed. */
  const [inspectorCode, setInspectorCode] = useState<string | null>(null);

  // Resizable / collapsible workspace: drag the rail + drawer, or
  // maximize the graph to the full canvas. Persisted globally.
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

  const [cpmByCode, setCpmByCode] = useState<Map<string, FlowActivityCpm>>(
    () => new Map()
  );
  const [cpmSource, setCpmSource] = useState<"engine" | "fallback">("engine");
  const [projectFinish, setProjectFinish] = useState<string | null>(null);
  const [quality, setQuality] = useState<ScheduleQualityReport | null>(null);
  /** True between a schedule mutation and the next CPM result — the
   *  grade shown during this window is computed from stale floats, so
   *  the chip renders "Grading…" instead of a misleading letter. */
  const [cpmPending, setCpmPending] = useState(false);

  const [chat, setChat] = useState<CopilotChatMessage[]>(initial.chat ?? []);
  const copilotRef = useRef<RefineCopilotHandle>(null);

  /** Undo/redo over refine-applies. Snapshots the INSTANTIATED form
   *  so responsibility/constraints/description survive undo exactly.
   *  Manual table edits don't push entries; the two-way swap keeps
   *  them recoverable across an undo→redo round trip. */
  const history = useScheduleHistory<ScheduleSnapshot>();

  const [building, setBuilding] = useState(false);
  const [buildResult, setBuildResult] = useState<BuildFromTemplateResult | null>(
    null
  );
  const [error, setError] = useState<string | null>(null);

  const apiClient = useMemo(
    () => new ApiClient(apiBaseUrl, { headers: DEV_HEADERS }),
    [apiBaseUrl]
  );

  const seeded = activities !== null;

  // ── Restore persisted undo history (once) ──
  // Chat already persists (see `initial.chat` above), so after a
  // reload it still lists applied refines — without this, Undo/Redo
  // stay disabled and look broken next to that chat history. Must
  // only run on mount: restoreUndo() replaces the whole stack, so
  // calling it again later would clobber live undo state.
  useEffect(() => {
    if (initial.history && initial.history.length > 0) {
      history.restoreUndo(initial.history);
    }
  }, []);

  // ── Draft autosave ──
  useEffect(() => {
    const handle = window.setTimeout(() => {
      const draft: PersistedDraft = {
        templateId,
        projectName,
        startDate,
        activities,
        dependencies,
        chat,
        durationMonths,
        notes,
        // Snapshots are whole schedules and the storage quota is
        // ~5MB, so only the most recent 3 undo entries are kept —
        // enough to make Undo/Redo survive a reload without risking
        // a write large enough to fail (see the retry below).
        history: history.recentUndo(3),
      };
      try {
        window.localStorage.setItem(DRAFT_KEY(projectId), JSON.stringify(draft));
      } catch {
        // A failed write here would otherwise cost the user the
        // WHOLE draft, not just history — retry once without it.
        try {
          window.localStorage.setItem(
            DRAFT_KEY(projectId),
            JSON.stringify({ ...draft, history: [] } satisfies PersistedDraft)
          );
        } catch {
          // storage unavailable — draft just won't survive refresh
        }
      }
    }, 400);
    return () => window.clearTimeout(handle);
  }, [projectId, templateId, projectName, startDate, activities, dependencies, chat, durationMonths, notes, history]);

  // ── Quality recompute whenever CPM or activities change ──
  useEffect(() => {
    if (!activities || activities.length === 0) {
      setQuality(null);
      return;
    }
    const acts: ActivityInput[] = activities.map((a) => {
      const c = cpmByCode.get(a.code);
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
    const deps: DependencyInput[] = (dependencies ?? []).map((d) => ({
      predecessorId: d.predecessorCode,
      successorId: d.successorCode,
    }));
    setQuality(assessScheduleQuality(acts, deps));
  }, [activities, dependencies, cpmByCode]);

  // Any schedule mutation invalidates the current CPM floats until the
  // editor's debounced engine call lands (handleCpmUpdate clears this).
  useEffect(() => {
    if (activities && activities.length > 0) setCpmPending(true);
  }, [activities, dependencies]);

  // ── Handlers ──

  const handleSeed = useCallback(
    (id: string) => {
      setTemplateId(id);
      const template = getTemplate(id);
      if (!template) return;
      if (!projectName) setProjectName(template.name);
      if (id === "blank") {
        setActivities([]);
        setDependencies([]);
      } else {
        const schedule = instantiateTemplate(template, { startDate });
        setActivities(schedule.activities);
        setDependencies(schedule.dependencies);
      }
      setRevision((r) => r + 1);
      history.clear();
      setChat([
        {
          role: "assistant",
          text:
            id === "blank"
              ? "Blank canvas ready. Add activities in the table below (▤), or just tell me what to build — e.g. \"add an engineering package with 5 design activities\"."
              : `Seeded from ${template.name}. Edit the table, drag nodes in the graph, or tell me what to change — e.g. "extend procurement durations by 20%".`,
        },
      ]);
      setBuildResult(null);
    },
    [projectName, startDate, history]
  );

  /** Editor lifts every edit (debounced) — keep studio state in sync. */
  const handleEditorApply = useCallback(
    (acts: InstantiatedActivity[], deps: InstantiatedDependency[]) => {
      setActivities(acts);
      setDependencies(deps);
      setBuildResult(null);
    },
    []
  );

  const handleCpmUpdate = useCallback(
    (
      _critical: Set<string>,
      cpm: Map<string, FlowActivityCpm>,
      source: "engine" | "fallback",
      finish: string | null
    ) => {
      setCpmByCode(cpm);
      setCpmSource(source);
      setProjectFinish(finish);
      // Editor calls this even for fallback CPM, so the pending state
      // can't wedge when the engine is offline.
      setCpmPending(false);
    },
    []
  );

  /** Current schedule in Gen form for the copilot (null until seeded). */
  const genSchedule = useMemo(
    () => (activities ? toGenSchedule(activities, dependencies ?? []) : null),
    [activities, dependencies]
  );

  /** Copilot applied+repaired a refine — map back to Instantiated form. */
  const handleRefineApply = useCallback(
    (payload: RefineApplyPayload) => {
      setError(null);
      history.record(payload.summary.slice(0, 60), {
        activities: activities ?? [],
        dependencies: dependencies ?? [],
      });
      const mapped = fromGenSchedule(payload.schedule, activities ?? []);
      setActivities(mapped.activities);
      setDependencies(mapped.dependencies);
      setRevision((r) => r + 1); // external change → remount editor
      setBuildResult(null);
    },
    [activities, dependencies, history]
  );

  const handleUndo = useCallback(() => {
    setError(null);
    const snap = history.undo({
      activities: activities ?? [],
      dependencies: dependencies ?? [],
    });
    if (!snap) return;
    setActivities(snap.activities);
    setDependencies(snap.dependencies);
    setRevision((r) => r + 1); // external change → remount editor
    setBuildResult(null);
  }, [activities, dependencies, history]);

  const handleRedo = useCallback(() => {
    setError(null);
    const snap = history.redo({
      activities: activities ?? [],
      dependencies: dependencies ?? [],
    });
    if (!snap) return;
    setActivities(snap.activities);
    setDependencies(snap.dependencies);
    setRevision((r) => r + 1);
    setBuildResult(null);
  }, [activities, dependencies, history]);

  const handleBuild = useCallback(async () => {
    if (!activities || activities.length === 0 || !templateId) return;
    const needsConfirm =
      quality && quality.grade !== "A" && quality.grade !== "B";
    if (
      needsConfirm &&
      !window.confirm(
        `Schedule Quality is grade ${quality.grade}. Build anyway? The API will auto-fix open ends, but you can also refine first.`
      )
    ) {
      return;
    }
    setBuilding(true);
    setError(null);
    try {
      const res = await apiClient.buildFromTemplate({
        projectId,
        templateId: templateId as "blank" | "generic-epc" | "hydro-epc",
        startDate,
        customActivities: activities.map((a) => ({
          code: a.code,
          wbsCode: a.wbsCode,
          name: a.name,
          duration: a.duration,
          activityType: a.activityType,
          responsibility: a.responsibility,
          constraintType: a.constraintType,
          constraintDate: a.constraintDate,
          description: a.description,
        })),
        customDependencies: (dependencies ?? []).map((d) => ({
          predecessorCode: d.predecessorCode,
          successorCode: d.successorCode,
          type: d.type,
          lagDays: d.lagDays,
          description: d.description,
        })),
      });
      setBuildResult(res);
      history.clear();
      try {
        window.localStorage.removeItem(DRAFT_KEY(projectId));
      } catch {
        // ignore
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Build failed");
    } finally {
      setBuilding(false);
    }
  }, [activities, dependencies, templateId, quality, apiClient, projectId, startDate, history]);

  /** Throw the working draft away and leave an empty canvas.
   *
   *  Lives in the header so it's reachable from every tab. It used to be
   *  the only discard, buried at the bottom of the Setup panel, which
   *  meant anyone working in Refine had no visible way to clear a draft
   *  they didn't want. Delegates to the blank seed so the emptied canvas
   *  is indistinguishable from one created via "Start blank". */
  const handleDiscard = useCallback(() => {
    if (
      !window.confirm(
        "Discard this draft? The activities and links built here will be cleared and you'll get an empty canvas. Your project's committed schedule is not affected."
      )
    ) {
      return;
    }
    try {
      window.localStorage.removeItem(DRAFT_KEY(projectId));
    } catch {
      // Storage unavailable — the in-memory reset below still applies.
    }
    // handleSeed covers activities/dependencies/chat/history/revision;
    // these are studio-level and it doesn't touch them.
    setQuality(null);
    setInspectorCode(null);
    handleSeed("blank");
    // handleSeed only names an *unnamed* draft, so on its own it would
    // leave the discarded template's label behind — an empty canvas still
    // called "Hydro Power Plant (EPC)", which then gets committed by
    // Build into Project. Clear it so the user names their own schedule
    // (the build payload sends undefined for an empty label).
    setProjectName("");
  }, [projectId, handleSeed]);

  /** Drop all the way back to the template picker.
   *
   *  Distinct from handleDiscard: clearing `activities` to null un-seeds
   *  the studio, which is the only thing that brings the SeedOverlay
   *  back. Without this, discarding to an empty canvas would leave no
   *  route to seeding a different template. */
  const handleReset = useCallback(() => {
    if (!window.confirm("Start over and choose a different template?")) return;
    try {
      window.localStorage.removeItem(DRAFT_KEY(projectId));
    } catch {
      // ignore
    }
    setTemplateId(null);
    setActivities(null);
    setDependencies(null);
    setChat([]);
    setQuality(null);
    setBuildResult(null);
    setInspectorCode(null);
    setRevision((r) => r + 1);
    history.clear();
  }, [projectId, history]);

  /** "Show in table" — open the table drawer + flash the row.
   *  (Previously the node-click behavior; now a button inside the
   *  inspector so a click first shows the full edit panel.) */
  const handleShowInTable = useCallback(
    (code: string) => {
      setDrawerOpen(true);
      window.setTimeout(() => {
        const row = document.getElementById(`act-row-${code}`);
        if (!row) return;
        row.scrollIntoView({ behavior: "smooth", block: "center" });
        row.classList.add("act-row-flash");
        window.setTimeout(() => row.classList.remove("act-row-flash"), 1500);
      }, drawerOpen ? 0 : 150);
    },
    [drawerOpen]
  );

  /** Graph node click → open the inspector panel. */
  const handleNodeClick = useCallback((code: string) => {
    setInspectorCode(code);
  }, []);

  /** Inspector / edge edits — external changes, same path as refine
   *  applies: canonical state + revision bump so the table remounts
   *  with fresh rows (otherwise its next keystroke reverts the edit). */
  const handleScheduleEdit = useCallback(
    (acts: InstantiatedActivity[], deps: InstantiatedDependency[]) => {
      setActivities(acts);
      setDependencies(deps);
      setRevision((r) => r + 1);
      setBuildResult(null);
    },
    []
  );

  /** Edge popover: patch ALL deps matching the pred→succ pair (the
   *  graph dedupes duplicates visually — patching just one would
   *  leave a hidden duplicate resurfacing as a ghost edge). */
  const handleEdgeUpdate = useCallback(
    (
      pred: string,
      succ: string,
      patch: { type?: InstantiatedDependency["type"]; lagDays?: number }
    ) => {
      if (!activities) return;
      handleScheduleEdit(
        activities,
        (dependencies ?? []).map((d) =>
          d.predecessorCode === pred && d.successorCode === succ
            ? { ...d, ...patch }
            : d
        )
      );
    },
    [activities, dependencies, handleScheduleEdit]
  );

  const handleEdgeDelete = useCallback(
    (pred: string, succ: string) => {
      if (!activities) return;
      handleScheduleEdit(
        activities,
        (dependencies ?? []).filter(
          (d) => !(d.predecessorCode === pred && d.successorCode === succ)
        )
      );
    },
    [activities, dependencies, handleScheduleEdit]
  );

  /** Drag-to-link: reject self-loops/duplicates/cycles with a reason
   *  (toast in the graph); accept as FS+0. */
  const handleCreateDependency = useCallback(
    (pred: string, succ: string): string | null => {
      if (!activities) return "No schedule yet.";
      const deps = dependencies ?? [];
      const err = validateNewDependency(deps, pred, succ);
      if (err) return err;
      handleScheduleEdit(activities, [
        ...deps,
        { predecessorCode: pred, successorCode: succ, type: "fs", lagDays: 0 },
      ]);
      return null;
    },
    [activities, dependencies, handleScheduleEdit]
  );

  return (
    <div style={rootStyle}>
      {/* ── Header strip ── */}
      <div style={headerStyle}>
        <div style={headerLeftStyle}>
          <span style={seedChipStyle}>
            {templateId ? (getTemplate(templateId)?.name ?? templateId) : "No seed"}
          </span>
          {seeded && (
            <span style={metaChipStyle}>
              {activities.length} activities · {(dependencies ?? []).length} links
            </span>
          )}
          {seeded && cpmSource === "engine" && projectFinish && (
            <span style={finishChipStyle}>Finish {projectFinish}</span>
          )}
          {seeded && cpmSource === "fallback" && (
            <span style={offlineChipStyle}>⚠ engine offline</span>
          )}
        </div>
        <div style={headerRightStyle}>
          {seeded && (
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
                style={discardBtnStyle}
                title="Discard this draft and start from an empty canvas"
              >
                Discard draft
              </button>
            </>
          )}
          {quality && cpmPending && (
            <button
              type="button"
              onClick={() => setLeftTab("issues")}
              style={gradingChipStyle}
              title="Waiting for CPM engine — grade refreshes automatically"
            >
              Grading…
            </button>
          )}
          {quality && !cpmPending && (
            <button
              type="button"
              onClick={() => setLeftTab("issues")}
              style={gradeChipStyle(quality.grade)}
              title={`Score ${quality.score}/100 — click for issues`}
            >
              Grade {quality.grade}
            </button>
          )}
          {seeded && (
            <button
              type="button"
              onClick={handleBuild}
              disabled={building || buildResult !== null || activities.length === 0}
              style={buildBtnStyle}
              title={
                activities.length === 0
                  ? "Add at least one activity first"
                  : undefined
              }
            >
              {building
                ? "Building…"
                : buildResult
                  ? "✓ Built"
                  : "Build into Project"}
            </button>
          )}
          {buildResult && (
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
          <button
            type="button"
            onClick={() => setError(null)}
            style={dismissBtnStyle}
          >
            ×
          </button>
        </div>
      )}

      {buildResult && (
        <div style={builtBannerStyle}>
          {buildResult.message} Final grade {buildResult.finalGrade} (
          {buildResult.finalScore}/100)
          {buildResult.autoFixesApplied > 0 &&
            ` after ${buildResult.autoFixesApplied} auto-fix pass(es)`}
          .
        </div>
      )}

      {/* ── Body: left rail + graph ── */}
      <div style={bodyStyle}>
        {!layout.railCollapsed && (
          <>
            <aside style={{ ...railStyle, width: layout.railWidth }}>
          <div style={tabRowStyle}>
            {(["refine", "issues", "setup"] as LeftTab[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setLeftTab(t)}
                style={{
                  ...tabBtnStyle,
                  ...(leftTab === t ? tabActiveStyle : {}),
                }}
              >
                {t === "refine"
                  ? "✨ Refine"
                  : t === "issues"
                    ? `Issues${quality ? ` (${quality.issues.length})` : ""}`
                    : "Setup"}
              </button>
            ))}
          </div>

          {/* Copilot stays MOUNTED (hidden) on other tabs so input
              text and in-flight refines survive tab switches. */}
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
              schedule={genSchedule}
              chat={chat}
              onChatChange={setChat}
              onApply={handleRefineApply}
              context={{
                projectName: projectName || undefined,
                durationMonths,
                startDate,
                notes: notes || undefined,
              }}
              placeholder='e.g. "add a switchyard package with 6 activities"'
              disabledPlaceholder="Seed a schedule first…"
              emptyStateText="Pick a starting point on the right to begin."
            />
          </div>

          {leftTab === "issues" && (
            <IssuesPanel
              quality={quality}
              cpmPending={cpmPending}
              onFixIssue={(issue) => {
                setLeftTab("refine");
                // Hand the model app-computed targets (open-ended codes,
                // worst floats) — deriving them from a 100+ row dependency
                // table is exactly the set arithmetic LLMs get wrong.
                const acts = activities ?? [];
                copilotRef.current?.sendInstruction(
                  buildFixInstruction(issue, {
                    openEnds: computeOpenEnds(
                      dependencies ?? [],
                      acts.map((a) => a.code)
                    ),
                    topFloat: acts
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

          {leftTab === "setup" && (
            <div style={issuesScrollStyle}>
              <label style={fieldLabelStyle}>
                Project label
                <input
                  type="text"
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  style={fieldInputStyle}
                />
              </label>
              <label style={fieldLabelStyle}>
                Start date
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  style={fieldInputStyle}
                />
              </label>
              <p style={{ fontSize: "0.72rem", color: "#64748b", margin: "4px 0" }}>
                CPM dates and constraint anchors resolve against the start
                date.
              </p>
              <label style={fieldLabelStyle}>
                Target duration (months, optional)
                <input
                  type="number"
                  min={1}
                  max={240}
                  value={durationMonths ?? ""}
                  onChange={(e) => {
                    const v = parseInt(e.target.value, 10);
                    setDurationMonths(Number.isNaN(v) ? undefined : Math.max(1, v));
                  }}
                  style={fieldInputStyle}
                />
              </label>
              <label style={fieldLabelStyle}>
                Notes for the copilot (optional)
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Site constraints, monsoon windows, client hold points…"
                  style={{ ...fieldInputStyle, minHeight: 60, resize: "vertical" }}
                />
              </label>
              <p style={{ fontSize: "0.72rem", color: "#64748b", margin: "4px 0" }}>
                Duration and notes are sent with every Refine request so the
                copilot's suggestions respect your constraints.
              </p>
              {seeded && (
                <button
                  type="button"
                  onClick={handleReset}
                  style={resetBtnStyle}
                  title="Clear this draft and go back to the template picker"
                >
                  Start over from a template…
                </button>
              )}
            </div>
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

        <main style={graphPaneStyle}>
          {seeded && (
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
          {seeded ? (
            activities.length > 0 ? (
              <>
                <ActivityFlow
                  activities={activities}
                  dependencies={dependencies ?? []}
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
                    activities={activities}
                    dependencies={dependencies ?? []}
                    cpm={cpmByCode.get(inspectorCode) ?? null}
                    startDate={startDate}
                    onChange={handleScheduleEdit}
                    onClose={() => setInspectorCode(null)}
                    onShowInTable={handleShowInTable}
                  />
                )}
              </>
            ) : (
              <div style={emptyGraphStyle}>
                <h3 style={{ margin: 0 }}>Blank canvas</h3>
                <p style={emptyHintStyle}>
                  Open the table below (▤) and add your first activity, or ask
                  the Refine chat to scaffold a package for you.
                </p>
              </div>
            )
          ) : (
            <SeedOverlay onSeed={handleSeed} startDate={startDate} onStartDateChange={setStartDate} />
          )}
        </main>
      </div>

      {/* ── Table drawer (always mounted so engine CPM keeps running) ── */}
      {seeded && (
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
            ▤ Activity Table ({activities.length}){" "}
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
              initialActivities={activities}
              initialDependencies={dependencies ?? []}
              onApply={handleEditorApply}
              apiClient={apiClient}
              startDate={startDate}
              onCpmUpdate={handleCpmUpdate}
            />
          </div>
        </div>
      )}
    </div>
  );
}

// ── Seed overlay ───────────────────────────────────────────

function SeedOverlay({
  onSeed,
  startDate,
  onStartDateChange,
}: {
  onSeed: (templateId: string) => void;
  startDate: string;
  onStartDateChange: (v: string) => void;
}) {
  return (
    <div style={seedOverlayStyle}>
      <h2 style={{ margin: 0 }}>Build a schedule from scratch</h2>
      <p style={{ color: "#64748b", margin: 0, maxWidth: 520, textAlign: "center" }}>
        Start blank or seed from a contractor-favouring template. Everything
        is editable afterwards — table, graph, or just tell the AI what to
        change.
      </p>
      <label style={{ ...fieldLabelStyle, width: 220 }}>
        Start date
        <input
          type="date"
          value={startDate}
          onChange={(e) => onStartDateChange(e.target.value)}
          style={fieldInputStyle}
        />
      </label>
      <div style={seedGridStyle}>
        {SCHEDULE_TEMPLATES.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onSeed(t.id)}
            style={seedCardStyle}
          >
            <strong>{t.name}</strong>
            <span style={{ fontSize: "0.78rem", color: "#0f172a" }}>{t.tagline}</span>
            <span style={{ fontSize: "0.72rem", color: "#64748b" }}>
              {t.id === "blank"
                ? "0 activities — you build everything"
                : `${t.packages.reduce((s, p) => s + p.activities.length, 0)} activities · ${t.packages.length} packages`}
            </span>
          </button>
        ))}
      </div>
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

const headerStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  padding: "10px 24px",
  borderBottom: "1px solid #e2e8f0",
  background: "#ffffff",
  flexWrap: "wrap",
};

const headerLeftStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  alignItems: "center",
  flexWrap: "wrap",
};

const headerRightStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  alignItems: "center",
};

const seedChipStyle: React.CSSProperties = {
  fontSize: "0.8rem",
  fontWeight: 700,
  color: "#0f172a",
  background: "#f1f5f9",
  padding: "4px 10px",
  borderRadius: 6,
};

const metaChipStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  color: "#475569",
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

/** Header sibling of Undo/Redo — same metrics, danger colouring, since
 *  it throws work away. Matches the destructive-button convention used
 *  for Delete elsewhere in the app. */
const discardBtnStyle: React.CSSProperties = {
  padding: "5px 10px",
  fontSize: "0.75rem",
  fontWeight: 600,
  borderRadius: 6,
  border: "1px solid #fecaca",
  background: "#ffffff",
  color: "#b91c1c",
  cursor: "pointer",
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

const buildBtnStyle: React.CSSProperties = {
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
  ...buildBtnStyle,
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

const builtBannerStyle: React.CSSProperties = {
  padding: "8px 24px",
  background: "#f0fdf4",
  borderBottom: "1px solid #bbf7d0",
  color: "#065f46",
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

const railStyle: React.CSSProperties = {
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
  fontSize: "0.78rem",
  fontWeight: 600,
  color: "#64748b",
  cursor: "pointer",
  borderBottom: "2px solid transparent",
};

const tabActiveStyle: React.CSSProperties = {
  color: "#1d4ed8",
  borderBottom: "2px solid #2563eb",
};

const issuesScrollStyle: React.CSSProperties = {
  overflow: "auto",
  padding: 12,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  minHeight: 0,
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

const resetBtnStyle: React.CSSProperties = {
  marginTop: 8,
  padding: "7px 12px",
  fontSize: "0.75rem",
  borderRadius: 6,
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#991b1b",
  cursor: "pointer",
  fontWeight: 600,
};

const graphPaneStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  display: "flex",
  background: "#f8fafc",
  padding: 12,
  // Anchor for the floating NodeInspector overlay + graph toolbar.
  position: "relative",
};

const emptyGraphStyle: React.CSSProperties = {
  flex: 1,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: 10,
};

const emptyHintStyle: React.CSSProperties = {
  color: "#64748b",
  maxWidth: 380,
  textAlign: "center",
  fontSize: "0.85rem",
};

const seedOverlayStyle: React.CSSProperties = {
  flex: 1,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: 16,
  padding: 24,
};

const seedGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(240px, 280px))",
  gap: 12,
  justifyContent: "center",
};

const seedCardStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  padding: 16,
  borderRadius: 10,
  border: "1px solid #e2e8f0",
  background: "#ffffff",
  cursor: "pointer",
  textAlign: "left",
  boxShadow: "0 1px 3px rgba(15,23,42,0.06)",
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
