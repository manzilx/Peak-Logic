"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import {
  Tldraw,
  createShapeId,
  createBindingId,
  toRichText,
  type Editor,
  type TLShape,
  type TLShapeId,
  type TLShapePartial,
  type TLArrowShape,
  type TLArrowBinding,
} from "tldraw";
import "tldraw/tldraw.css";

import { ActivityShapeUtil } from "../../lib/whiteboard/shapes/activity-shape-util";
import { WbsGroupShapeUtil } from "../../lib/whiteboard/shapes/wbs-group-shape-util";
import { DependencyArrowShapeUtil } from "../../lib/whiteboard/shapes/dependency-arrow-util";
import {
  computeNetworkLayout,
  type LayoutResult,
} from "../../lib/whiteboard/layout/network-layout";
import type { AiScheduleOutput } from "../../lib/whiteboard/ai/schedule-output-schema";
import {
  PROJECT_TYPES,
  type ProjectTypeDefinition,
} from "../../lib/schedule-generator/project-types";
import {
  runCpmOnWhiteboardAction,
  fetchScheduledActivitiesAction,
} from "../../app/(workspace)/projects/[projectId]/whiteboard/actions";
import { PanelSplitter } from "../schedule-editor/panel-splitter";

// ── Custom shape utils ──────────────────────────

const customShapeUtils = [
  ActivityShapeUtil,
  WbsGroupShapeUtil,
  DependencyArrowShapeUtil,
];

// ── Types ──────────────────────────────────────

interface Props {
  projectId: string;
  apiBaseUrl: string;
  engineBaseUrl: string;
  tldrawLicenseKey?: string;
}

type Panel = "closed" | "generate" | "chat";
type WizardStep = "type" | "scope" | "generating";

interface ScopeState {
  included: boolean;
  customerScope: boolean;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

// ── Adjustable panel width (persisted) ─────────

const PANEL_WIDTH_KEY = "pl:whiteboard-panel:v1";
const PANEL_MIN_WIDTH = 300;
const PANEL_MAX_WIDTH = 680;
const DEFAULT_PANEL_WIDTH = 400;

function clampPanelWidth(n: number): number {
  return Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, n));
}

function loadPanelWidth(): number {
  if (typeof window === "undefined") return DEFAULT_PANEL_WIDTH;
  try {
    const raw = window.localStorage.getItem(PANEL_WIDTH_KEY);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? clampPanelWidth(n) : DEFAULT_PANEL_WIDTH;
  } catch {
    return DEFAULT_PANEL_WIDTH;
  }
}

// ── Component ──────────────────────────────────

export function WhiteboardCanvas({ projectId, apiBaseUrl, engineBaseUrl, tldrawLicenseKey }: Props) {
  const editorRef = useRef<Editor | null>(null);
  const generateAbortRef = useRef<AbortController | null>(null);

  // Abort in-flight generation on unmount
  useEffect(() => {
    return () => { generateAbortRef.current?.abort(); };
  }, []);

  // Panel state
  const [activePanel, setActivePanel] = useState<Panel>("closed");

  // ── Adjustable screen estate ──
  // Maximize expands the canvas box to the full viewport (kept transient so a
  // reload never leaves the user stuck in a chrome-less fullscreen). Panel
  // width is drag-resizable and persisted globally.
  const [maximized, setMaximized] = useState(false);
  const [panelWidth, setPanelWidth] = useState<number>(() => loadPanelWidth());
  useEffect(() => {
    try {
      window.localStorage.setItem(PANEL_WIDTH_KEY, String(panelWidth));
    } catch {
      // storage unavailable — width just won't persist
    }
  }, [panelWidth]);
  const resizePanel = useCallback((delta: number) => {
    // The handle sits on the panel's LEFT edge and the panel is right-anchored,
    // so dragging left (negative delta) widens it.
    setPanelWidth((w) => clampPanelWidth(w - delta));
  }, []);
  const resetPanel = useCallback(() => setPanelWidth(DEFAULT_PANEL_WIDTH), []);

  // Generated schedule preview (shown below canvas before export)
  const [generatedData, setGeneratedData] = useState<AiScheduleOutput | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [exportDone, setExportDone] = useState(false);

  // AI generation state
  const [wizardStep, setWizardStep] = useState<WizardStep>("type");
  const [selectedType, setSelectedType] =
    useState<ProjectTypeDefinition | null>(null);
  const [projectName, setProjectName] = useState("");
  const [durationMonths, setDurationMonths] = useState(36);
  const [notes, setNotes] = useState("");
  const [scopeStates, setScopeStates] = useState<
    Record<string, ScopeState>
  >({});
  const [error, setError] = useState<string | null>(null);

  // Chat state
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [indexed, setIndexed] = useState(false);
  const [isIndexing, setIsIndexing] = useState(false);
  const [indexError, setIndexError] = useState<string | null>(null);
  // CPM / Calculate Schedule state
  const [isCalculating, setIsCalculating] = useState(false);
  const [calcError, setCalcError] = useState<string | null>(null);
  const [scheduleReady, setScheduleReady] = useState(false);
  // Dependency editor state
  const [editingArrow, setEditingArrow] = useState<{
    id: TLShapeId;
    depType: string;
    lagDays: number;
    predecessorCode: string;
    successorCode: string;
    screenX: number;
    screenY: number;
  } | null>(null);

  // Track if user is interacting with a popup (prevents listener from clearing state)
  const popupOpenRef = useRef(false);
  // Track last selected shape ID so we can reset it when popups close
  const lastSelectedIdRef = useRef<string | null>(null);

  // Activity editor state
  const [editingActivity, setEditingActivity] = useState<{
    id: TLShapeId;
    code: string;
    name: string;
    duration: number;
    activityType: "task" | "milestone";
    status: "not_started" | "in_progress" | "complete";
    percentComplete: number;
    isCritical: boolean;
    wbsCode: string;
    screenX: number;
    screenY: number;
    // relationships found on canvas
    predecessors: { code: string; depType: string; lagDays: number }[];
    successors: { code: string; depType: string; lagDays: number }[];
  } | null>(null);

  // Backup refs so Apply handler always has data even if state clears
  const editingArrowRef = useRef(editingArrow);
  editingArrowRef.current = editingArrow;
  const editingActivityRef = useRef(editingActivity);
  editingActivityRef.current = editingActivity;

  // Helper to close any popup cleanly — deselects shape so poll doesn't reopen
  const closePopup = useCallback(() => {
    popupOpenRef.current = false;
    lastSelectedIdRef.current = null;
    setEditingArrow(null);
    setEditingActivity(null);
    // Deselect everything so the poll doesn't immediately reopen the popup
    editorRef.current?.selectNone();
  }, []);

  const [indexStats, setIndexStats] = useState<{
    total_indexed: number;
    activities: number;
    delay_events: number;
  } | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatMessages]);

  // ── Place generated schedule on canvas ──

  const placeScheduleOnCanvas = useCallback(
    (data: AiScheduleOutput) => {
      const editor = editorRef.current;
      if (!editor) return;

      const wbsMap: Record<string, string> = {};
      for (const w of data.wbs) {
        wbsMap[w.code] = w.name;
      }

      const layout: LayoutResult = computeNetworkLayout(
        data.activities.map((a) => ({
          code: a.code,
          wbsCode: a.wbsCode,
          activityType: a.activityType,
        })),
        data.dependencies.map((d) => ({
          predecessorCode: d.predecessorCode,
          successorCode: d.successorCode,
        })),
        wbsMap
      );

      const groupShapes = layout.groups.map((g) => ({
        id: createShapeId(),
        type: "wbs-group" as const,
        x: g.x,
        y: g.y,
        props: { w: g.w, h: g.h, code: g.code, name: g.name },
      }));

      const activityCodeToId = new Map<string, TLShapeId>();
      const activityShapes = data.activities.map((act) => {
        const pos = layout.activities.find((p) => p.code === act.code);
        const id = createShapeId();
        activityCodeToId.set(act.code, id);

        return {
          id,
          type: "activity" as const,
          x: pos?.x ?? 0,
          y: pos?.y ?? 0,
          props: {
            w: act.activityType === "milestone" ? 60 : 220,
            h: act.activityType === "milestone" ? 60 : 72,
            dbId: null,
            code: act.code,
            name: act.name,
            duration: act.duration,
            activityType: act.activityType,
            status: "not_started" as const,
            percentComplete: 0,
            earlyStart: null,
            earlyFinish: null,
            totalFloat: null,
            isCritical: false,
            wbsCode: act.wbsCode,
          },
        };
      });

      // Build arrow shapes and bindings for dependencies
      const arrowShapes: TLShapePartial<TLArrowShape>[] = [];
      const arrowBindings: Array<Omit<TLArrowBinding, "typeName" | "meta">> = [];

      for (const dep of data.dependencies) {
        const predId = activityCodeToId.get(dep.predecessorCode);
        const succId = activityCodeToId.get(dep.successorCode);
        if (!predId || !succId) continue;

        const predPos = layout.activities.find((p) => p.code === dep.predecessorCode);
        const succPos = layout.activities.find((p) => p.code === dep.successorCode);
        if (!predPos || !succPos) continue;

        const arrowId = createShapeId();

        // Label: FS, SS+5, FF-3, etc.
        const label =
          dep.lag === 0
            ? dep.depType
            : `${dep.depType}${dep.lag > 0 ? "+" : ""}${dep.lag}`;

        // Anchor points based on dependency type
        let startAnchor = { x: 1, y: 0.5 };   // right-center of predecessor
        let endAnchor = { x: 0, y: 0.5 };     // left-center of successor

        if (dep.depType === "SS") {
          startAnchor = { x: 0, y: 0.5 };     // left of pred
          endAnchor = { x: 0, y: 0.5 };       // left of succ
        } else if (dep.depType === "FF") {
          startAnchor = { x: 1, y: 0.5 };     // right of pred
          endAnchor = { x: 1, y: 0.5 };       // right of succ
        } else if (dep.depType === "SF") {
          startAnchor = { x: 0, y: 0.5 };     // left of pred
          endAnchor = { x: 1, y: 0.5 };       // right of succ
        }

        arrowShapes.push({
          id: arrowId,
          type: "arrow",
          x: predPos.x,
          y: predPos.y,
          meta: {
            depType: dep.depType,
            lagDays: dep.lag,
            predecessorCode: dep.predecessorCode,
            successorCode: dep.successorCode,
          },
          props: {
            kind: "elbow",
            start: { x: 0, y: 0 },
            end: { x: succPos.x - predPos.x, y: succPos.y - predPos.y },
            arrowheadStart: "none",
            arrowheadEnd: "arrow",
            color: "grey",
            dash: "solid",
            size: "s",
            fill: "none",
            font: "mono",
            richText: toRichText(label),
            labelPosition: 0.5,
            scale: 1,
            bend: 0,
            elbowMidPoint: 0.5,
          },
        });

        arrowBindings.push(
          {
            id: createBindingId(),
            type: "arrow",
            fromId: arrowId,
            toId: predId,
            props: {
              terminal: "start",
              normalizedAnchor: startAnchor,
              isExact: false,
              isPrecise: true,
              snap: "edge-point" as const,
            },
          },
          {
            id: createBindingId(),
            type: "arrow",
            fromId: arrowId,
            toId: succId,
            props: {
              terminal: "end",
              normalizedAnchor: endAnchor,
              isExact: false,
              isPrecise: true,
              snap: "edge-point" as const,
            },
          }
        );
      }

      editor.createShapes([
        ...groupShapes,
        ...activityShapes,
        ...arrowShapes,
      ] as TLShapePartial[]);

      // Create bindings after shapes exist
      if (arrowBindings.length > 0) {
        editor.createBindings(arrowBindings);
      }

      editor.zoomToFit({ animation: { duration: 400 } });
    },
    []
  );

  // ── AI Generation ──

  const handleSelectType = useCallback(
    (pt: ProjectTypeDefinition) => {
      setSelectedType(pt);
      setDurationMonths(pt.defaultDurationMonths);
      if (!projectName) setProjectName(pt.name + " Project");
      const states: Record<string, ScopeState> = {};
      for (const sp of pt.scopePackages) {
        states[sp.id] = {
          included: sp.defaultIncluded,
          customerScope: false,
        };
      }
      setScopeStates(states);
      setWizardStep("scope");
    },
    [projectName]
  );

  // ── Calculate Schedule (CPM) ──

  const handleCalculateSchedule = useCallback(async () => {
    setIsCalculating(true);
    setCalcError(null);

    try {
      // 1. Run CPM engine
      await runCpmOnWhiteboardAction(projectId);

      // 2. Fetch updated activities with calculated dates/float
      const activities = await fetchScheduledActivitiesAction(projectId);

      // 3. Update all activity shapes on canvas with CPM results
      const editor = editorRef.current;
      if (editor) {
        const allShapes = editor.getCurrentPageShapes();
        const updates: TLShapePartial[] = [];

        for (const shape of allShapes) {
          if (shape.type !== "activity") continue;
          const activityShape = shape as Extract<TLShape, { type: "activity" }>;
          const p = activityShape.props;
          const match = activities.find((a) => a.code === p.code);
          if (!match) continue;

          const hasScheduleDates = !!match.earlyStart;
          updates.push({
            id: shape.id,
            type: "activity",
            props: {
              dbId: match.id,
              earlyStart: match.earlyStart,
              earlyFinish: match.earlyFinish,
              lateStart: match.lateStart,
              lateFinish: match.lateFinish,
              totalFloat: match.totalFloat,
              isCritical: match.isCritical,
              status: match.status ?? p.status,
              percentComplete: match.percentComplete ?? p.percentComplete,
              h: p.activityType === "milestone" ? 60 : hasScheduleDates ? 100 : 72,
            },
          });
        }

        if (updates.length > 0) {
          editor.updateShapes(updates);
        }

        // 4. Recolor arrows on critical path
        for (const shape of allShapes) {
          if (shape.type !== "arrow" || !shape.meta?.predecessorCode) continue;
          const predCode = shape.meta.predecessorCode as string;
          const succCode = shape.meta.successorCode as string;
          const pred = activities.find((a) => a.code === predCode);
          const succ = activities.find((a) => a.code === succCode);
          const onCritical = pred?.isCritical && succ?.isCritical;
          editor.updateShape({
            id: shape.id,
            type: "arrow",
            props: {
              color: onCritical ? "red" : "grey",
            },
          });
        }
      }

      setScheduleReady(true);
    } catch (e) {
      setCalcError(e instanceof Error ? e.message : "Schedule calculation failed");
    } finally {
      setIsCalculating(false);
    }
  }, [projectId]);

  // ── AI Generation ──

  const handleGenerate = useCallback(async () => {
    if (!selectedType) return;
    setWizardStep("generating");
    setError(null);

    // Abort any previous in-flight generation
    generateAbortRef.current?.abort();
    const controller = new AbortController();
    generateAbortRef.current = controller;

    try {
      const res = await fetch("/api/generate-schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectType: selectedType.id,
          projectName,
          scopePackages: selectedType.scopePackages.map((sp) => ({
            name: sp.name,
            included: scopeStates[sp.id]?.included ?? sp.defaultIncluded,
            customerScope: scopeStates[sp.id]?.customerScope ?? false,
          })),
          durationMonths,
          notes,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `Generation failed (${res.status})`);
      }

      const result = await res.json();
      placeScheduleOnCanvas(result);
      setGeneratedData(result);
      setExportDone(false);
      setActivePanel("closed");
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      setError(
        e instanceof Error ? e.message : "Generation failed"
      );
      setWizardStep("scope");
    }
  }, [
    selectedType,
    projectName,
    scopeStates,
    durationMonths,
    notes,
    placeScheduleOnCanvas,
  ]);

  // ── Export to Project (bulk-import + CPM) ──

  const handleExportToProject = useCallback(async () => {
    if (!generatedData) return;
    setIsExporting(true);
    try {
      await fetch(`${apiBaseUrl}/activities/bulk-import`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-User-Id": "demo-user",
          "X-Org-Id": "demo-org",
          "X-Role": "owner",
        },
        body: JSON.stringify({
          projectId,
          wbs: generatedData.wbs.map((w) => ({
            code: w.code,
            name: w.name,
            parentCode: w.parentCode,
          })),
          activities: generatedData.activities.map((a) => ({
            code: a.code,
            name: a.name,
            wbsCode: a.wbsCode,
            duration: a.duration,
            activityType: a.activityType,
          })),
          dependencies: generatedData.dependencies.map((d) => ({
            predecessorCode: d.predecessorCode,
            successorCode: d.successorCode,
            type: d.depType,
            lag: d.lag,
          })),
        }),
      });

      // Run CPM to calculate dates
      await handleCalculateSchedule();
      setExportDone(true);
    } catch (e) {
      console.error("Export failed:", e);
    } finally {
      setIsExporting(false);
    }
  }, [generatedData, apiBaseUrl, projectId, handleCalculateSchedule]);

  // ── Chat ──

  const handleIndex = useCallback(async () => {
    setIsIndexing(true);
    setIndexError(null);
    try {
      const res = await fetch(`${engineBaseUrl}/ai/index`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_id: projectId }),
      });
      if (!res.ok) throw new Error(`Indexing failed: ${res.status}`);
      const data = await res.json();
      setIndexStats(data);
      setIndexed(true);
    } catch (e) {
      setIndexError(e instanceof Error ? e.message : "Indexing failed");
    } finally {
      setIsIndexing(false);
    }
  }, [engineBaseUrl, projectId]);

  const sendMessage = useCallback(
    async (text: string) => {
      if (!text.trim() || chatLoading) return;

      const userMsg: ChatMessage = {
        id: `user-${Date.now()}`,
        role: "user",
        content: text.trim(),
      };

      const newMessages = [...chatMessages, userMsg];
      setChatMessages(newMessages);
      setChatInput("");
      setChatLoading(true);
      setChatError(null);

      const assistantId = `assistant-${Date.now()}`;
      setChatMessages((prev) => [
        ...prev,
        { id: assistantId, role: "assistant", content: "" },
      ]);

      try {
        const res = await fetch(`${engineBaseUrl}/ai/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            project_id: projectId,
            messages: newMessages.map((m) => ({
              role: m.role,
              content: m.content,
            })),
            stream: true,
          }),
        });

        if (!res.ok) throw new Error(`Chat failed: ${res.status}`);

        const reader = res.body?.getReader();
        if (!reader) throw new Error("No response stream");

        const decoder = new TextDecoder();
        let fullContent = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          const lines = chunk.split("\n");

          for (const line of lines) {
            if (line.startsWith("data: ")) {
              const data = line.slice(6);
              if (data === "[DONE]") continue;
              fullContent += data;
              setChatMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, content: fullContent } : m
                )
              );
            }
          }
        }
      } catch (e) {
        setChatError(e instanceof Error ? e.message : "Chat failed");
        setChatMessages((prev) => prev.filter((m) => m.id !== assistantId));
      } finally {
        setChatLoading(false);
      }
    },
    [chatMessages, chatLoading, engineBaseUrl, projectId]
  );

  const handleChatSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage(chatInput);
  };

  const suggestedQuestions = [
    "What activities are on the critical path?",
    "Which activities have zero or negative float?",
    "Summarize the delay events and their EOT impact",
    "What is the project completion date?",
  ];

  // ── Render ───────────────────────────────────

  return (
    <>
    <div
      style={
        maximized
          ? {
              position: "fixed",
              inset: 0,
              zIndex: 2000,
              width: "100vw",
              height: "100vh",
              borderRadius: 0,
              overflow: "hidden",
              border: "none",
              background: "#fff",
            }
          : {
              position: "relative",
              width: "100%",
              height: "calc(100vh - 120px)",
              borderRadius: 8,
              overflow: "hidden",
              border: "1px solid #e2e8f0",
            }
      }
    >
      {/* Spinner animation */}
      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      {/* Toolbar */}
      <div
        style={{
          position: "absolute",
          top: 12,
          right: 12,
          zIndex: 1000,
          display: "flex",
          gap: 8,
        }}
      >
        <button
          onClick={() => setMaximized((m) => !m)}
          type="button"
          title={maximized ? "Restore panels and app chrome" : "Expand the canvas to fill the screen"}
          style={{
            padding: "8px 16px",
            background: maximized ? "#334155" : "#475569",
            color: "#fff",
            border: "none",
            borderRadius: 6,
            fontSize: 12,
            fontWeight: 700,
            cursor: "pointer",
            boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
          }}
        >
          {maximized ? "⤡ Restore" : "⤢ Maximize"}
        </button>
        <button
          onClick={() =>
            setActivePanel(activePanel === "generate" ? "closed" : "generate")
          }
          type="button"
          style={{
            padding: "8px 16px",
            background: activePanel === "generate" ? "#0e4a45" : "#0f766e",
            color: "#fff",
            border: "none",
            borderRadius: 6,
            fontSize: 12,
            fontWeight: 700,
            cursor: "pointer",
            boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
          }}
        >
          {activePanel === "generate" ? "Close" : "Generate with AI"}
        </button>
        <button
          onClick={() =>
            setActivePanel(activePanel === "chat" ? "closed" : "chat")
          }
          type="button"
          style={{
            padding: "8px 16px",
            background: activePanel === "chat" ? "#1e3a5f" : "#3b82f6",
            color: "#fff",
            border: "none",
            borderRadius: 6,
            fontSize: 12,
            fontWeight: 700,
            cursor: "pointer",
            boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
          }}
        >
          {activePanel === "chat" ? "Close" : "AI Chat"}
        </button>
        <button
          onClick={handleCalculateSchedule}
          disabled={isCalculating}
          type="button"
          style={{
            padding: "8px 16px",
            background: isCalculating
              ? "#94a3b8"
              : scheduleReady
                ? "#16a34a"
                : "#f59e0b",
            color: "#fff",
            border: "none",
            borderRadius: 6,
            fontSize: 12,
            fontWeight: 700,
            cursor: isCalculating ? "wait" : "pointer",
            boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          {isCalculating ? (
            <>
              <span style={{ display: "inline-block", animation: "spin 1s linear infinite", width: 12, height: 12, border: "2px solid #fff4", borderTopColor: "#fff", borderRadius: "50%" }} />
              Calculating...
            </>
          ) : scheduleReady ? (
            "✓ Recalculate CPM"
          ) : (
            "⚡ Calculate Schedule"
          )}
        </button>
        {calcError && (
          <span style={{ fontSize: 11, color: "#dc2626", fontWeight: 600, alignSelf: "center" }}>
            {calcError}
          </span>
        )}
      </div>

      {/* Generate Panel */}
      {activePanel === "generate" && (
        <div
          style={{
            position: "absolute",
            top: 52,
            right: 12,
            zIndex: 1000,
            display: "flex",
            alignItems: "stretch",
            maxHeight: "calc(100vh - 200px)",
          }}
        >
          <PanelSplitter
            orientation="vertical"
            onDrag={resizePanel}
            onReset={resetPanel}
            ariaLabel="Resize the Generate panel width"
          />
          <div
            style={{
              width: panelWidth,
              overflow: "auto",
              background: "#fff",
              borderRadius: 10,
              boxShadow: "0 8px 30px rgba(0,0,0,0.12)",
              border: "1px solid #e2e8f0",
              padding: 16,
              fontFamily: "'IBM Plex Sans', sans-serif",
            }}
          >
          {error && (
            <div
              style={{
                background: "#fef2f2",
                border: "1px solid #fecaca",
                padding: 10,
                borderRadius: 6,
                marginBottom: 12,
                fontSize: 12,
                color: "#dc2626",
              }}
            >
              {error}
            </div>
          )}

          {/* Step: Type selection */}
          {wizardStep === "type" && (
            <div>
              <h3
                style={{
                  margin: "0 0 12px",
                  fontSize: 14,
                  color: "#0f172a",
                }}
              >
                Select Project Type
              </h3>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                {PROJECT_TYPES.map((pt) => (
                  <button
                    key={pt.id}
                    onClick={() => handleSelectType(pt)}
                    type="button"
                    style={{
                      textAlign: "left",
                      padding: "10px 12px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                      borderRadius: 6,
                      cursor: "pointer",
                    }}
                  >
                    <div
                      style={{
                        fontWeight: 600,
                        fontSize: 13,
                        color: "#0f172a",
                      }}
                    >
                      {pt.name}
                    </div>
                    <div
                      style={{
                        fontSize: 11,
                        color: "#64748b",
                        marginTop: 2,
                      }}
                    >
                      {pt.scopePackages.length} packages · ~
                      {pt.defaultDurationMonths}mo
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Step: Scope config */}
          {wizardStep === "scope" && selectedType && (
            <div>
              <h3
                style={{
                  margin: "0 0 10px",
                  fontSize: 14,
                  color: "#0f172a",
                }}
              >
                Configure Scope
              </h3>
              <input
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="Project name"
                style={{
                  width: "100%",
                  padding: "7px 10px",
                  border: "1px solid #e2e8f0",
                  borderRadius: 6,
                  fontSize: 13,
                  marginBottom: 8,
                }}
              />
              <div
                style={{
                  display: "flex",
                  gap: 8,
                  marginBottom: 10,
                }}
              >
                <input
                  type="number"
                  value={durationMonths}
                  onChange={(e) =>
                    setDurationMonths(Number(e.target.value) || 12)
                  }
                  min={3}
                  max={120}
                  style={{
                    width: 80,
                    padding: "7px 10px",
                    border: "1px solid #e2e8f0",
                    borderRadius: 6,
                    fontSize: 13,
                  }}
                />
                <span
                  style={{
                    fontSize: 12,
                    color: "#64748b",
                    alignSelf: "center",
                  }}
                >
                  months
                </span>
              </div>

              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: "#334155",
                  marginBottom: 6,
                }}
              >
                Scope Packages
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 3,
                  marginBottom: 12,
                }}
              >
                {selectedType.scopePackages.map((sp) => {
                  const st = scopeStates[sp.id];
                  return (
                    <div
                      key={sp.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        fontSize: 12,
                        padding: "4px 0",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={st?.included ?? true}
                        onChange={() =>
                          setScopeStates((prev) => ({
                            ...prev,
                            [sp.id]: {
                              ...prev[sp.id],
                              included: !prev[sp.id].included,
                              customerScope: false,
                            },
                          }))
                        }
                        style={{ accentColor: "#0f766e" }}
                      />
                      <span
                        style={{
                          flex: 1,
                          color: st?.included
                            ? "#0f172a"
                            : "#94a3b8",
                        }}
                      >
                        {sp.name}
                      </span>
                      {sp.canBeCustomerScope && (
                        <label
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 3,
                            fontSize: 10,
                            color: st?.customerScope
                              ? "#d97706"
                              : "#cbd5e1",
                            cursor: "pointer",
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={
                              st?.customerScope ?? false
                            }
                            onChange={() =>
                              setScopeStates((prev) => ({
                                ...prev,
                                [sp.id]: {
                                  ...prev[sp.id],
                                  customerScope:
                                    !prev[sp.id].customerScope,
                                },
                              }))
                            }
                            style={{
                              accentColor: "#d97706",
                            }}
                          />
                          Customer
                        </label>
                      )}
                    </div>
                  );
                })}
              </div>

              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Additional notes (optional)..."
                rows={2}
                style={{
                  width: "100%",
                  padding: "7px 10px",
                  border: "1px solid #e2e8f0",
                  borderRadius: 6,
                  fontSize: 12,
                  resize: "vertical",
                  marginBottom: 12,
                }}
              />

              <div style={{ display: "flex", gap: 8 }}>
                <button
                  onClick={() => setWizardStep("type")}
                  type="button"
                  style={{
                    padding: "8px 16px",
                    background: "#fff",
                    border: "1px solid #e2e8f0",
                    borderRadius: 6,
                    cursor: "pointer",
                    fontSize: 12,
                  }}
                >
                  Back
                </button>
                <button
                  onClick={handleGenerate}
                  type="button"
                  style={{
                    padding: "8px 20px",
                    background: "#0f766e",
                    color: "#fff",
                    border: "none",
                    borderRadius: 6,
                    fontWeight: 700,
                    cursor: "pointer",
                    fontSize: 12,
                    flex: 1,
                  }}
                >
                  Generate Schedule
                </button>
              </div>
            </div>
          )}

          {/* Step: Generating */}
          {wizardStep === "generating" && (
            <div style={{ textAlign: "center", padding: 20 }}>
              <div
                style={{
                  width: 32,
                  height: 32,
                  border: "3px solid #e2e8f0",
                  borderTopColor: "#0f766e",
                  borderRadius: "50%",
                  animation: "spin 0.8s linear infinite",
                  margin: "0 auto 12px",
                }}
              />
              <p
                style={{
                  color: "#64748b",
                  fontSize: 13,
                  margin: 0,
                }}
              >
                DeepSeek is generating your schedule...
              </p>
              <p
                style={{
                  color: "#94a3b8",
                  fontSize: 11,
                  margin: "6px 0 0",
                }}
              >
                This may take 15-30 seconds
              </p>
              <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
            </div>
          )}
          </div>
        </div>
      )}

      {/* Chat Panel */}
      {activePanel === "chat" && (
        <div
          style={{
            position: "absolute",
            top: 52,
            right: 12,
            zIndex: 1000,
            height: "calc(100vh - 200px)",
            display: "flex",
            alignItems: "stretch",
          }}
        >
          <PanelSplitter
            orientation="vertical"
            onDrag={resizePanel}
            onReset={resetPanel}
            ariaLabel="Resize the AI Chat panel width"
          />
          <div
            style={{
              width: panelWidth,
              height: "100%",
              display: "flex",
              flexDirection: "column",
              background: "#fff",
              borderRadius: 10,
              boxShadow: "0 8px 30px rgba(0,0,0,0.12)",
              border: "1px solid #e2e8f0",
              fontFamily: "'IBM Plex Sans', sans-serif",
              overflow: "hidden",
            }}
          >
          {/* Chat Header */}
          <div
            style={{
              padding: "12px 16px",
              borderBottom: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexShrink: 0,
            }}
          >
            <div>
              <div style={{ fontWeight: 700, fontSize: 13, color: "#0f172a" }}>
                Schedule AI Chat
              </div>
              <div style={{ fontSize: 11, color: "#64748b" }}>
                Ask about critical path, delays, EOT
              </div>
            </div>
            {!indexed && (
              <button
                onClick={() => void handleIndex()}
                disabled={isIndexing}
                type="button"
                style={{
                  padding: "5px 10px",
                  background: isIndexing ? "#94a3b8" : "#3b82f6",
                  color: "#fff",
                  border: "none",
                  borderRadius: 5,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: isIndexing ? "not-allowed" : "pointer",
                }}
              >
                {isIndexing ? "Indexing..." : "Index Project"}
              </button>
            )}
            {indexed && indexStats && (
              <div
                style={{
                  fontSize: 10,
                  color: "#16a34a",
                  fontWeight: 600,
                  background: "#f0fdf4",
                  padding: "3px 8px",
                  borderRadius: 4,
                }}
              >
                {indexStats.total_indexed} docs indexed
              </div>
            )}
          </div>

          {indexError && (
            <div
              style={{
                padding: "8px 16px",
                background: "#fef2f2",
                color: "#dc2626",
                fontSize: 11,
                flexShrink: 0,
              }}
            >
              {indexError}
            </div>
          )}

          {/* Messages */}
          <div
            style={{
              flex: 1,
              overflowY: "auto",
              padding: 12,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            {chatMessages.length === 0 && (
              <div style={{ padding: "16px 8px", textAlign: "center" }}>
                <p
                  style={{
                    color: "#94a3b8",
                    fontSize: 12,
                    marginBottom: 12,
                  }}
                >
                  Ask questions about your schedule data.
                  {!indexed && " Index your project first."}
                </p>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  {suggestedQuestions.map((q, i) => (
                    <button
                      key={i}
                      onClick={() => void sendMessage(q)}
                      type="button"
                      style={{
                        padding: "8px 10px",
                        border: "1px solid #e2e8f0",
                        borderRadius: 6,
                        background: "#f8fafc",
                        cursor: "pointer",
                        fontSize: 11,
                        textAlign: "left",
                        color: "#334155",
                        lineHeight: 1.4,
                      }}
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {chatMessages.map((msg) => (
              <div
                key={msg.id}
                style={{
                  display: "flex",
                  justifyContent:
                    msg.role === "user" ? "flex-end" : "flex-start",
                }}
              >
                <div
                  style={{
                    maxWidth: "85%",
                    padding: "8px 12px",
                    borderRadius:
                      msg.role === "user"
                        ? "10px 10px 2px 10px"
                        : "10px 10px 10px 2px",
                    background:
                      msg.role === "user" ? "#0f172a" : "#f1f5f9",
                    color: msg.role === "user" ? "#fff" : "#0f172a",
                    fontSize: 12,
                    lineHeight: 1.5,
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {msg.role === "assistant" && (
                    <div
                      style={{
                        fontSize: 10,
                        fontWeight: 700,
                        color: "#3b82f6",
                        marginBottom: 3,
                      }}
                    >
                      Peak Logic AI
                    </div>
                  )}
                  {msg.content ||
                    (chatLoading ? "Analyzing schedule..." : "")}
                </div>
              </div>
            ))}

            {chatError && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: 6,
                  background: "#fef2f2",
                  color: "#dc2626",
                  fontSize: 11,
                }}
              >
                {chatError}
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* Chat Input */}
          <form
            onSubmit={handleChatSubmit}
            style={{
              display: "flex",
              gap: 6,
              padding: "10px 12px",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              flexShrink: 0,
            }}
          >
            <input
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              placeholder="Ask about your schedule..."
              style={{
                flex: 1,
                padding: "8px 10px",
                borderRadius: 6,
                border: "1px solid #cbd5e1",
                fontSize: 12,
                outline: "none",
                background: "#fff",
              }}
              disabled={chatLoading}
            />
            <button
              type="submit"
              disabled={chatLoading || !chatInput.trim()}
              style={{
                padding: "8px 14px",
                background:
                  chatLoading || !chatInput.trim()
                    ? "#94a3b8"
                    : "#3b82f6",
                color: "#fff",
                border: "none",
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 600,
                cursor:
                  chatLoading || !chatInput.trim()
                    ? "not-allowed"
                    : "pointer",
              }}
            >
              {chatLoading ? "..." : "Send"}
            </button>
          </form>
          </div>
        </div>
      )}

      {/* Dependency editor popup */}
      {editingArrow && (
        <div
          onMouseEnter={() => { popupOpenRef.current = true; }}
          onMouseLeave={() => { popupOpenRef.current = false; }}
          onPointerDown={(e) => { e.stopPropagation(); }}
          style={{
            position: "absolute",
            left: Math.max(8, Math.min(editingArrow.screenX - 140, window.innerWidth - 300)),
            top: Math.max(8, editingArrow.screenY - 180),
            zIndex: 9999,
            background: "#fff",
            border: "1px solid #e2e8f0",
            borderRadius: 12,
            boxShadow: "0 8px 32px rgba(0,0,0,0.15)",
            padding: "14px 16px",
            width: 280,
            fontFamily: "'IBM Plex Sans', sans-serif",
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <div style={{ fontWeight: 700, fontSize: 13, color: "#0f172a" }}>
              Edit Dependency
            </div>
            <button
              onClick={() => closePopup()}
              style={{ background: "none", border: "none", cursor: "pointer", color: "#94a3b8", fontSize: 16 }}
            >
              x
            </button>
          </div>

          <div style={{ fontSize: 11, color: "#64748b", marginBottom: 10 }}>
            <strong>{editingArrow.predecessorCode}</strong>
            {" \u2192 "}
            <strong>{editingArrow.successorCode}</strong>
          </div>

          {/* Dep Type */}
          <div style={{ marginBottom: 10 }}>
            <label style={{ fontSize: 11, fontWeight: 600, color: "#475569", display: "block", marginBottom: 4 }}>
              Dependency Type
            </label>
            <div style={{ display: "flex", gap: 4 }}>
              {(["FS", "SS", "FF", "SF"] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setEditingArrow((prev) => prev ? { ...prev, depType: t } : null)}
                  style={{
                    flex: 1,
                    padding: "6px 0",
                    borderRadius: 6,
                    border: editingArrow.depType === t ? "2px solid #3b82f6" : "1px solid #cbd5e1",
                    background: editingArrow.depType === t ? "#eff6ff" : "#fff",
                    color: editingArrow.depType === t ? "#1d4ed8" : "#475569",
                    fontWeight: 700,
                    fontSize: 12,
                    fontFamily: "monospace",
                    cursor: "pointer",
                  }}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>

          {/* Lag / Lead */}
          <div style={{ marginBottom: 14 }}>
            <label style={{ fontSize: 11, fontWeight: 600, color: "#475569", display: "block", marginBottom: 4 }}>
              Lag / Lead (days)
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                onClick={() => setEditingArrow((prev) => prev ? { ...prev, lagDays: prev.lagDays - 1 } : null)}
                style={{ width: 28, height: 28, borderRadius: 6, border: "1px solid #cbd5e1", background: "#f8fafc", cursor: "pointer", fontWeight: 700, fontSize: 14 }}
              >
                -
              </button>
              <input
                type="number"
                value={editingArrow.lagDays}
                onChange={(e) => setEditingArrow((prev) => prev ? { ...prev, lagDays: Number(e.target.value) } : null)}
                style={{
                  width: 60,
                  textAlign: "center",
                  padding: "5px 4px",
                  border: "1px solid #cbd5e1",
                  borderRadius: 6,
                  fontSize: 13,
                  fontWeight: 700,
                  fontFamily: "monospace",
                }}
              />
              <button
                onClick={() => setEditingArrow((prev) => prev ? { ...prev, lagDays: prev.lagDays + 1 } : null)}
                style={{ width: 28, height: 28, borderRadius: 6, border: "1px solid #cbd5e1", background: "#f8fafc", cursor: "pointer", fontWeight: 700, fontSize: 14 }}
              >
                +
              </button>
              <span style={{ fontSize: 11, color: "#94a3b8" }}>
                {editingArrow.lagDays > 0 ? "lag" : editingArrow.lagDays < 0 ? "lead" : "no lag"}
              </span>
            </div>
          </div>

          {/* Save / Delete */}
          <div style={{ display: "flex", gap: 6 }}>
            <button
              onClick={() => {
                const editor = editorRef.current;
                const data = editingArrow ?? editingArrowRef.current;
                if (!editor || !data) return;

                const label =
                  data.lagDays === 0
                    ? data.depType
                    : `${data.depType}${data.lagDays > 0 ? "+" : ""}${data.lagDays}`;

                editor.updateShape({
                  id: data.id,
                  type: "arrow",
                  meta: {
                    depType: data.depType,
                    lagDays: data.lagDays,
                    predecessorCode: data.predecessorCode,
                    successorCode: data.successorCode,
                  },
                  props: {
                    richText: toRichText(label),
                  },
                });

                closePopup();
              }}
              style={{
                flex: 1,
                padding: "8px 0",
                borderRadius: 8,
                border: "none",
                background: "#0f172a",
                color: "#fff",
                fontWeight: 700,
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              Apply
            </button>
            <button
              onClick={() => {
                const editor = editorRef.current;
                if (!editor || !editingArrow) return;
                editor.deleteShape(editingArrow.id);
                closePopup();
              }}
              style={{
                padding: "8px 14px",
                borderRadius: 8,
                border: "1px solid #fca5a5",
                background: "#fef2f2",
                color: "#dc2626",
                fontWeight: 700,
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              Delete
            </button>
          </div>
        </div>
      )}

      {/* Activity editor popup */}
      {editingActivity && (
        <div
          onMouseEnter={() => { popupOpenRef.current = true; }}
          onMouseLeave={() => { popupOpenRef.current = false; }}
          onPointerDown={(e) => { e.stopPropagation(); }}
          style={{
            position: "absolute",
            left: Math.max(8, Math.min(editingActivity.screenX + 10, window.innerWidth - 340)),
            top: Math.max(8, editingActivity.screenY - 10),
            zIndex: 9999,
            background: "#fff",
            border: "1px solid #e2e8f0",
            borderRadius: 12,
            boxShadow: "0 8px 32px rgba(0,0,0,0.15)",
            padding: "14px 16px",
            width: 320,
            fontFamily: "'IBM Plex Sans', sans-serif",
            maxHeight: "80vh",
            overflowY: "auto",
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
            <code style={{ fontSize: 12, fontWeight: 700, background: "#f1f5f9", padding: "2px 6px", borderRadius: 4 }}>
              {editingActivity.code}
            </code>
            <button
              onClick={() => closePopup()}
              style={{ background: "none", border: "none", cursor: "pointer", color: "#94a3b8", fontSize: 16 }}
            >
              x
            </button>
          </div>

          {editingActivity.isCritical && (
            <div style={{ background: "#fef2f2", border: "1px solid #fca5a5", borderRadius: 6, padding: "4px 8px", marginBottom: 10, fontSize: 10, color: "#991b1b", fontWeight: 700 }}>
              CRITICAL PATH
            </div>
          )}

          {/* Name */}
          <div style={{ marginBottom: 8 }}>
            <label style={{ fontSize: 11, fontWeight: 600, color: "#475569", display: "block", marginBottom: 3 }}>Name</label>
            <input
              type="text"
              value={editingActivity.name}
              onChange={(e) => setEditingActivity((prev) => prev ? { ...prev, name: e.target.value } : null)}
              style={{ width: "100%", padding: "6px 8px", border: "1px solid #cbd5e1", borderRadius: 6, fontSize: 13 }}
            />
          </div>

          {/* Duration + Type row */}
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <div style={{ flex: 1 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: "#475569", display: "block", marginBottom: 3 }}>Duration (days)</label>
              <input
                type="number"
                min={0}
                value={editingActivity.duration}
                onChange={(e) => setEditingActivity((prev) => prev ? { ...prev, duration: Math.max(0, Number(e.target.value)) } : null)}
                style={{ width: "100%", padding: "6px 8px", border: "1px solid #cbd5e1", borderRadius: 6, fontSize: 13, fontFamily: "monospace" }}
              />
            </div>
            <div style={{ flex: 1 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: "#475569", display: "block", marginBottom: 3 }}>Type</label>
              <select
                value={editingActivity.activityType}
                onChange={(e) => setEditingActivity((prev) => prev ? { ...prev, activityType: e.target.value as "task" | "milestone" } : null)}
                style={{ width: "100%", padding: "6px 8px", border: "1px solid #cbd5e1", borderRadius: 6, fontSize: 13 }}
              >
                <option value="task">Task</option>
                <option value="milestone">Milestone</option>
              </select>
            </div>
          </div>

          {/* Status */}
          <div style={{ marginBottom: 8 }}>
            <label style={{ fontSize: 11, fontWeight: 600, color: "#475569", display: "block", marginBottom: 3 }}>Status</label>
            <div style={{ display: "flex", gap: 4 }}>
              {([
                { v: "not_started", l: "Not Started" },
                { v: "in_progress", l: "In Progress" },
                { v: "complete", l: "Complete" },
              ] as const).map(({ v, l }) => (
                <button
                  key={v}
                  onClick={() => setEditingActivity((prev) => prev ? { ...prev, status: v, percentComplete: v === "complete" ? 100 : v === "not_started" ? 0 : prev.percentComplete } : null)}
                  style={{
                    flex: 1,
                    padding: "5px 0",
                    borderRadius: 6,
                    border: editingActivity.status === v ? "2px solid #3b82f6" : "1px solid #cbd5e1",
                    background: editingActivity.status === v ? "#eff6ff" : "#fff",
                    color: editingActivity.status === v ? "#1d4ed8" : "#475569",
                    fontWeight: 600,
                    fontSize: 10,
                    cursor: "pointer",
                  }}
                >
                  {l}
                </button>
              ))}
            </div>
          </div>

          {/* WBS Code */}
          <div style={{ marginBottom: 10 }}>
            <label style={{ fontSize: 11, fontWeight: 600, color: "#475569", display: "block", marginBottom: 3 }}>WBS Code</label>
            <input
              type="text"
              value={editingActivity.wbsCode}
              onChange={(e) => setEditingActivity((prev) => prev ? { ...prev, wbsCode: e.target.value } : null)}
              style={{ width: "100%", padding: "6px 8px", border: "1px solid #cbd5e1", borderRadius: 6, fontSize: 13, fontFamily: "monospace" }}
            />
          </div>

          {/* Relationships */}
          <div style={{ borderTop: "1px solid #f1f5f9", paddingTop: 8, marginBottom: 10 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 6 }}>
              Relationships
            </div>
            {editingActivity.predecessors.length === 0 && editingActivity.successors.length === 0 && (
              <div style={{ fontSize: 11, color: "#94a3b8", fontStyle: "italic" }}>No relationships. Use the Arrow tool to connect activities.</div>
            )}
            {editingActivity.predecessors.length > 0 && (
              <div style={{ marginBottom: 6 }}>
                <div style={{ fontSize: 10, color: "#94a3b8", fontWeight: 600, marginBottom: 3 }}>Predecessors</div>
                {editingActivity.predecessors.map((p, i) => (
                  <div key={i} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, padding: "2px 0" }}>
                    <code style={{ fontSize: 11, background: "#f1f5f9", padding: "1px 4px", borderRadius: 3 }}>{p.code}</code>
                    <span style={{ fontFamily: "monospace", fontWeight: 700, color: "#3b82f6", fontSize: 11 }}>
                      {p.depType}{p.lagDays !== 0 ? (p.lagDays > 0 ? `+${p.lagDays}` : p.lagDays) : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {editingActivity.successors.length > 0 && (
              <div>
                <div style={{ fontSize: 10, color: "#94a3b8", fontWeight: 600, marginBottom: 3 }}>Successors</div>
                {editingActivity.successors.map((s, i) => (
                  <div key={i} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, padding: "2px 0" }}>
                    <code style={{ fontSize: 11, background: "#f1f5f9", padding: "1px 4px", borderRadius: 3 }}>{s.code}</code>
                    <span style={{ fontFamily: "monospace", fontWeight: 700, color: "#3b82f6", fontSize: 11 }}>
                      {s.depType}{s.lagDays !== 0 ? (s.lagDays > 0 ? `+${s.lagDays}` : s.lagDays) : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Save / Delete */}
          <div style={{ display: "flex", gap: 6 }}>
            <button
              onClick={() => {
                const editor = editorRef.current;
                const data = editingActivity ?? editingActivityRef.current;
                if (!editor || !data) return;

                editor.updateShape({
                  id: data.id,
                  type: "activity",
                  props: {
                    name: data.name,
                    duration: data.duration,
                    activityType: data.activityType,
                    status: data.status,
                    percentComplete: data.percentComplete,
                    wbsCode: data.wbsCode,
                    w: data.activityType === "milestone" ? 60 : 220,
                    h: data.activityType === "milestone" ? 60 : 72,
                  },
                } as TLShapePartial);

                closePopup();
              }}
              style={{
                flex: 1,
                padding: "8px 0",
                borderRadius: 8,
                border: "none",
                background: "#0f172a",
                color: "#fff",
                fontWeight: 700,
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              Apply
            </button>
            <button
              onClick={() => {
                const editor = editorRef.current;
                if (!editor || !editingActivity) return;
                editor.deleteShape(editingActivity.id);
                closePopup();
              }}
              style={{
                padding: "8px 14px",
                borderRadius: 8,
                border: "1px solid #fca5a5",
                background: "#fef2f2",
                color: "#dc2626",
                fontWeight: 700,
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              Delete
            </button>
          </div>
        </div>
      )}

      {/* tldraw Canvas */}
      <div style={{ position: "absolute", inset: 0 }}>
        <Tldraw
          licenseKey={tldrawLicenseKey}
          shapeUtils={customShapeUtils}
          onMount={(editor) => {
            editorRef.current = editor;

            // Poll selection state on a short interval — avoids all event-propagation issues
            const pollInterval = setInterval(() => {
              if (popupOpenRef.current) return;

              const selectedIds = editor.getSelectedShapeIds();
              const currentId = selectedIds.length === 1 ? selectedIds[0] : null;

              // Only react when selection actually changes
              if (currentId === lastSelectedIdRef.current) return;
              lastSelectedIdRef.current = currentId;

              if (!currentId) {
                setEditingArrow(null);
                setEditingActivity(null);
                return;
              }

              const shape = editor.getShape(currentId);
              if (!shape) { setEditingArrow(null); setEditingActivity(null); return; }

              // Arrow selected
              if (shape.type === "arrow" && shape.meta?.depType) {
                setEditingActivity(null);
                const bounds = editor.getShapePageBounds(shape.id);
                if (bounds) {
                  const vp = editor.pageToViewport({ x: bounds.midX, y: bounds.minY });
                  setEditingArrow({
                    id: shape.id,
                    depType: (shape.meta.depType as string) ?? "FS",
                    lagDays: (shape.meta.lagDays as number) ?? 0,
                    predecessorCode: (shape.meta.predecessorCode as string) ?? "",
                    successorCode: (shape.meta.successorCode as string) ?? "",
                    screenX: vp.x,
                    screenY: vp.y,
                  });
                }
                return;
              }

              // Activity selected
              if ((shape.type as string) === "activity") {
                setEditingArrow(null);
                const p = shape.props as unknown as {
                  code: string;
                  name: string;
                  duration: number;
                  activityType: "task" | "milestone";
                  status: "not_started" | "in_progress" | "complete";
                  percentComplete: number;
                  isCritical: boolean;
                  wbsCode: string;
                };
                const bounds = editor.getShapePageBounds(shape.id);
                if (!bounds) return;
                const vp = editor.pageToViewport({ x: bounds.maxX, y: bounds.minY });

                // Find relationships by scanning arrows
                const predecessors: { code: string; depType: string; lagDays: number }[] = [];
                const successors: { code: string; depType: string; lagDays: number }[] = [];
                const allShapes = editor.getCurrentPageShapes();
                for (const s of allShapes) {
                  if (s.type === "arrow" && s.meta?.predecessorCode) {
                    if (s.meta.successorCode === p.code) {
                      predecessors.push({
                        code: s.meta.predecessorCode as string,
                        depType: s.meta.depType as string,
                        lagDays: s.meta.lagDays as number,
                      });
                    }
                    if (s.meta.predecessorCode === p.code) {
                      successors.push({
                        code: s.meta.successorCode as string,
                        depType: s.meta.depType as string,
                        lagDays: s.meta.lagDays as number,
                      });
                    }
                  }
                }

                setEditingActivity({
                  id: shape.id,
                  code: p.code,
                  name: p.name,
                  duration: p.duration,
                  activityType: p.activityType,
                  status: p.status,
                  percentComplete: p.percentComplete,
                  isCritical: p.isCritical,
                  wbsCode: p.wbsCode,
                  screenX: vp.x,
                  screenY: vp.y,
                  predecessors,
                  successors,
                });
                return;
              }

              // Neither arrow nor activity
              setEditingArrow(null);
              setEditingActivity(null);
            }, 150); // Poll every 150ms

            return () => clearInterval(pollInterval);
          }}
        />
      </div>
    </div>

    {/* ── Schedule Preview Panel (shown after AI generation) ── */}
    {generatedData && (
      <div
        style={{
          marginTop: 16,
          background: "#fff",
          border: "1px solid #e2e8f0",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 16px",
            background: "#f8fafc",
            borderBottom: "1px solid #e2e8f0",
          }}
        >
          <div>
            <span style={{ fontWeight: 700, fontSize: 14, color: "#0f172a" }}>
              Generated Schedule Preview
            </span>
            <span style={{ marginLeft: 12, fontSize: 12, color: "#64748b" }}>
              {generatedData.activities.length} activities · {generatedData.wbs.length} WBS · {generatedData.dependencies.length} links
            </span>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            {!exportDone ? (
              <button
                onClick={handleExportToProject}
                disabled={isExporting}
                style={{
                  padding: "8px 20px",
                  background: isExporting ? "#94a3b8" : "#0f766e",
                  color: "#fff",
                  border: "none",
                  borderRadius: 6,
                  fontSize: 12,
                  fontWeight: 700,
                  cursor: isExporting ? "wait" : "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                {isExporting ? "Exporting..." : "Export to Project"}
              </button>
            ) : (
              <span style={{ color: "#16a34a", fontWeight: 700, fontSize: 12, display: "flex", alignItems: "center", gap: 4 }}>
                ✓ Exported — view in Activities, Gantt, WBS tabs
              </span>
            )}
            <button
              onClick={() => setGeneratedData(null)}
              style={{
                padding: "8px 12px",
                background: "transparent",
                color: "#94a3b8",
                border: "1px solid #e2e8f0",
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Dismiss
            </button>
          </div>
        </div>

        {/* WBS Summary */}
        <div style={{ padding: "8px 16px", borderBottom: "1px solid #f1f5f9" }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 6 }}>
            Work Breakdown Structure
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {generatedData.wbs.map((w) => (
              <span
                key={w.code}
                style={{
                  fontSize: 11,
                  background: "#f1f5f9",
                  padding: "3px 8px",
                  borderRadius: 4,
                  color: "#334155",
                  fontWeight: 500,
                }}
              >
                <strong style={{ fontFamily: "monospace", color: "#64748b" }}>{w.code}</strong>{" "}
                {w.name}
              </span>
            ))}
          </div>
        </div>

        {/* Activities Table */}
        <div style={{ maxHeight: 400, overflowY: "auto" }}>
          <table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              fontSize: 12,
              fontFamily: "'IBM Plex Sans', sans-serif",
            }}
          >
            <thead>
              <tr style={{ background: "#f8fafc", position: "sticky", top: 0, zIndex: 1 }}>
                {["Code", "WBS", "Activity Name", "Type", "Dur", "Predecessors", "Successors"].map((h) => (
                  <th
                    key={h}
                    style={{
                      padding: "8px 10px",
                      textAlign: "left",
                      fontSize: 10,
                      fontWeight: 700,
                      color: "#64748b",
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      borderBottom: "1px solid #e2e8f0",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {generatedData.activities.map((act) => {
                const preds = generatedData.dependencies
                  .filter((d) => d.successorCode === act.code)
                  .map((d) => `${d.predecessorCode} (${d.depType}${d.lag ? (d.lag > 0 ? "+" : "") + d.lag : ""})`)
                  .join(", ");
                const succs = generatedData.dependencies
                  .filter((d) => d.predecessorCode === act.code)
                  .map((d) => `${d.successorCode} (${d.depType}${d.lag ? (d.lag > 0 ? "+" : "") + d.lag : ""})`)
                  .join(", ");

                return (
                  <tr
                    key={act.code}
                    style={{ borderBottom: "1px solid #f1f5f9" }}
                  >
                    <td style={{ padding: "6px 10px", fontFamily: "monospace", fontWeight: 600, fontSize: 11, color: "#475569", whiteSpace: "nowrap" }}>
                      {act.code}
                    </td>
                    <td style={{ padding: "6px 10px", fontFamily: "monospace", fontSize: 10, color: "#94a3b8" }}>
                      {act.wbsCode}
                    </td>
                    <td style={{ padding: "6px 10px", fontWeight: 500, color: "#0f172a", maxWidth: 300, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {act.name}
                    </td>
                    <td style={{ padding: "6px 10px" }}>
                      <span
                        style={{
                          fontSize: 10,
                          padding: "2px 6px",
                          borderRadius: 4,
                          fontWeight: 600,
                          background: act.activityType === "milestone" ? "#dbeafe" : "#f1f5f9",
                          color: act.activityType === "milestone" ? "#1d4ed8" : "#475569",
                        }}
                      >
                        {act.activityType === "milestone" ? "MS" : "Task"}
                      </span>
                    </td>
                    <td style={{ padding: "6px 10px", fontFamily: "monospace", fontWeight: 600, textAlign: "right" }}>
                      {act.duration}d
                    </td>
                    <td style={{ padding: "6px 10px", fontSize: 10, color: "#64748b", maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {preds || "–"}
                    </td>
                    <td style={{ padding: "6px 10px", fontSize: 10, color: "#64748b", maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {succs || "–"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    )}
    </>
  );
}
