"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  ReactFlowProvider,
  EdgeLabelRenderer,
  BaseEdge,
  getSmoothStepPath,
  useReactFlow,
  useNodesState,
  useEdgesState,
} from "@xyflow/react";
import dagre from "@dagrejs/dagre";

import "@xyflow/react/dist/style.css";

import type {
  InstantiatedActivity,
  InstantiatedDependency,
} from "@schedulepro/domain";

import { EdgePopover } from "../schedule-editor/edge-popover";

/**
 * Rich, interactive activity-network view used on step 5 of the
 * Build-from-Scratch wizard.
 *
 *   - Pan, zoom, drag nodes
 *   - Custom activity cards with code, name, duration, ES/EF dates,
 *     critical badge, WBS-package colour stripe
 *   - Milestone activities render as a diamond
 *   - Edges labelled with dependency type (only when ≠ FS+0) + lag
 *   - MiniMap (so 100+ activity schedules stay navigable)
 *   - Controls (zoom / fit / lock)
 *   - dagre auto-layout (left → right) re-runs whenever activities
 *     or dependencies change
 *
 * This replaces the Mermaid dependency network on step 5 only; the
 * WBS tree and the simpler step-4 preview stay with Mermaid.
 */

export interface FlowActivityCpm {
  earlyStart: string | null;
  earlyFinish: string | null;
  lateStart: string | null;
  lateFinish: string | null;
  totalFloat: number;
  freeFloat: number;
  isCritical: boolean;
}

interface ActivityFlowProps {
  activities: InstantiatedActivity[];
  dependencies: InstantiatedDependency[];
  cpmByCode?: Map<string, FlowActivityCpm>;
  /** Click handler that fires with the activity code. */
  onNodeClick?: (code: string) => void;
  /** When true the canvas grows to fill its parent (used by the
   *  fullscreen overlay). Default false renders at 480px tall. */
  fullscreen?: boolean;
  /**
   * Edge editing (all optional — undefined keeps the graph read-only,
   * exactly today's behavior). The graph never mutates its own edges;
   * the studio updates canonical state and the edge re-renders via the
   * normal data round-trip.
   *
   * NOTE for implementers: the visual edge is deduped by pred→succ
   * pair, so onEdgeUpdate/onEdgeDelete must patch/remove ALL matching
   * pairs in the dependency array or a hidden duplicate resurfaces as
   * a ghost edge.
   */
  onEdgeUpdate?: (
    predecessorCode: string,
    successorCode: string,
    patch: { type?: InstantiatedDependency["type"]; lagDays?: number }
  ) => void;
  onEdgeDelete?: (predecessorCode: string, successorCode: string) => void;
  /** Drag-to-link. Return an error string to REJECT the connection
   *  (shown as a transient toast), or null to accept — in which case
   *  the studio appends the FS+0 dependency to its state. */
  onCreateDependency?: (
    predecessorCode: string,
    successorCode: string
  ) => string | null;
}

// ── Custom node data ───────────────────────────────────────

interface ActivityNodeData {
  code: string;
  name: string;
  duration: number;
  packageCode: string;
  activityType: InstantiatedActivity["activityType"];
  responsibility: InstantiatedActivity["responsibility"];
  cpm?: FlowActivityCpm;
  packageColor: string;
  [key: string]: unknown;
}

type ActivityNode = Node<ActivityNodeData, "activity">;

interface DependencyEdgeData {
  type: InstantiatedDependency["type"];
  lagDays: number;
  isCritical: boolean;
  [key: string]: unknown;
}

type DependencyEdge = Edge<DependencyEdgeData, "dependency">;

// ── Package colour palette (deterministic by code hash) ────

const PALETTE = [
  "#0ea5e9", // sky
  "#10b981", // emerald
  "#f59e0b", // amber
  "#8b5cf6", // violet
  "#ec4899", // pink
  "#06b6d4", // cyan
  "#84cc16", // lime
  "#f97316", // orange
  "#14b8a6", // teal
  "#a855f7", // purple
  "#22c55e", // green
  "#eab308", // yellow
];

function colourFor(pkg: string): string {
  let hash = 0;
  for (let i = 0; i < pkg.length; i++) {
    hash = (hash * 31 + pkg.charCodeAt(i)) & 0x7fffffff;
  }
  return PALETTE[hash % PALETTE.length];
}

// ── Custom activity card node ──────────────────────────────

const NODE_WIDTH = 220;
const NODE_HEIGHT = 92;

function ActivityCardNode({ data, selected }: NodeProps<ActivityNode>) {
  const cpm = data.cpm;
  const critical = cpm?.isCritical ?? false;
  const milestone = data.activityType === "milestone";
  // Full inspection details on hover — the card only has room for the
  // code, name and ES/EF, but every CPM field is available. A native
  // title tooltip keeps this dependency-free (no overlay/positioning)
  // and works in the fullscreen overlay too.
  const tooltip = [
    `${data.code} — ${data.name}`,
    `Package: ${data.packageCode}`,
    `${milestone ? "Milestone" : "Task"} · Duration: ${data.duration}d`,
    cpm
      ? `Early:  ES ${cpm.earlyStart ?? "—"}   EF ${cpm.earlyFinish ?? "—"}`
      : "CPM: pending…",
    cpm ? `Late:   LS ${cpm.lateStart ?? "—"}   LF ${cpm.lateFinish ?? "—"}` : "",
    cpm
      ? `Total float ${cpm.totalFloat}d · Free float ${cpm.freeFloat}d`
      : "",
    critical ? "● On the critical path" : "",
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <div
      title={tooltip}
      style={{
        position: "relative",
        width: NODE_WIDTH,
        minHeight: milestone ? 64 : NODE_HEIGHT,
        background: critical ? "#fef2f2" : "#ffffff",
        border: `2px solid ${critical ? "#dc2626" : data.packageColor}`,
        borderRadius: milestone ? 4 : 10,
        boxShadow: selected
          ? "0 0 0 3px #2563eb, 0 4px 12px rgba(15,23,42,0.15)"
          : "0 1px 3px rgba(15,23,42,0.1)",
        padding: "8px 10px",
        fontSize: 12,
        color: "#0f172a",
        transform: milestone ? "rotate(45deg)" : undefined,
      }}
    >
      <div style={{ transform: milestone ? "rotate(-45deg)" : undefined }}>
        {/* Package colour stripe on the left edge */}
        <div
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: 4,
            height: "100%",
            background: data.packageColor,
            borderRadius: "10px 0 0 10px",
            display: milestone ? "none" : "block",
          }}
        />
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            gap: 6,
          }}
        >
          <strong
            style={{
              fontFamily: "ui-monospace, SF Mono, monospace",
              fontSize: 11,
              color: critical ? "#991b1b" : "#0f172a",
            }}
          >
            {data.code}
          </strong>
          {critical && (
            <span
              style={{
                background: "#dc2626",
                color: "#fff",
                fontSize: 9,
                padding: "1px 5px",
                borderRadius: 8,
                fontWeight: 700,
                letterSpacing: "0.05em",
              }}
            >
              CP
            </span>
          )}
        </div>
        <div
          style={{
            fontSize: 11,
            color: "#334155",
            marginTop: 2,
            lineHeight: 1.25,
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
            overflow: "hidden",
          }}
        >
          {data.name}
        </div>
        {!milestone && (
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              marginTop: 4,
              fontSize: 10,
              color: "#64748b",
            }}
          >
            <span>{data.duration}d</span>
            {cpm?.earlyStart && cpm?.earlyFinish && (
              <span
                style={{
                  fontFamily: "ui-monospace, SF Mono, monospace",
                }}
              >
                {cpm.earlyStart.slice(5)} → {cpm.earlyFinish.slice(5)}
              </span>
            )}
          </div>
        )}
      </div>

      <Handle
        type="target"
        position={Position.Left}
        style={{ background: data.packageColor, width: 8, height: 8 }}
      />
      <Handle
        type="source"
        position={Position.Right}
        style={{ background: data.packageColor, width: 8, height: 8 }}
      />
    </div>
  );
}

// ── Custom edge with optional label (lag / type if not FS+0) ──

function DependencyEdgeRenderer({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  markerEnd,
}: EdgeProps<DependencyEdge>) {
  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    borderRadius: 12,
  });

  const isFsZero = !data || (data.type === "fs" && data.lagDays === 0);
  const critical = data?.isCritical ?? false;
  const label = isFsZero
    ? null
    : `${data.type.toUpperCase()}${
        data.lagDays === 0
          ? ""
          : data.lagDays > 0
            ? `+${data.lagDays}`
            : `${data.lagDays}`
      }`;

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        style={{
          stroke: critical ? "#dc2626" : "#94a3b8",
          strokeWidth: critical ? 2.5 : 1.5,
        }}
      />
      {label && (
        <EdgeLabelRenderer>
          <div
            style={{
              position: "absolute",
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              background: "#ffffff",
              padding: "1px 6px",
              borderRadius: 4,
              fontSize: 10,
              fontWeight: 600,
              color: critical ? "#991b1b" : "#475569",
              border: `1px solid ${critical ? "#fecaca" : "#e2e8f0"}`,
              pointerEvents: "all",
              fontFamily: "ui-monospace, SF Mono, monospace",
            }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const nodeTypes = { activity: ActivityCardNode };
const edgeTypes = { dependency: DependencyEdgeRenderer };

// ── Layout helpers ─────────────────────────────────────────

interface LaidOutGraph {
  nodes: ActivityNode[];
  edges: DependencyEdge[];
}

/**
 * Build the React Flow nodes + edges (data, styling, handles) WITHOUT
 * computing positions. This is the cheap part of the graph and depends
 * on every label/CPM field, so it re-runs on any data change. Positions
 * are assigned separately by {@link layoutGraph} (dagre) only when the
 * graph *topology* changes — see {@link topologyKey}. Keeping the two
 * apart lets a CPM recompute refresh dates/criticality in place without
 * a relayout that would discard the user's manual drags.
 */
function buildGraphData(
  activities: InstantiatedActivity[],
  dependencies: InstantiatedDependency[],
  cpmByCode: Map<string, FlowActivityCpm>
): LaidOutGraph {
  const codes = new Set(activities.map((a) => a.code));

  const nodes: ActivityNode[] = activities.map((a) => {
    const height = a.activityType === "milestone" ? 64 : NODE_HEIGHT;
    return {
      id: a.code,
      type: "activity",
      // Placeholder; layoutGraph overwrites this with the dagre position.
      // On a data-only refresh the caller preserves the live position
      // (including drags) instead of using this.
      position: { x: 0, y: 0 },
      // Declare dimensions AND handle positions statically so React
      // Flow can render edges on first paint without waiting for DOM
      // measurement (ResizeObserver) — the same contract the v12 SSR
      // guide uses. The cards are fixed-size, so this is exact.
      width: NODE_WIDTH,
      height,
      handles: [
        {
          type: "target" as const,
          position: Position.Left,
          x: 0,
          y: height / 2,
          width: 8,
          height: 8,
        },
        {
          type: "source" as const,
          position: Position.Right,
          x: NODE_WIDTH,
          y: height / 2,
          width: 8,
          height: 8,
        },
      ],
      data: {
        code: a.code,
        name: a.name,
        duration: a.duration,
        packageCode: a.wbsCode,
        activityType: a.activityType,
        responsibility: a.responsibility,
        cpm: cpmByCode.get(a.code),
        packageColor: colourFor(a.wbsCode),
      },
      draggable: true,
    };
  });

  // Edges — mark critical when both endpoints are on the critical
  // path AND the predecessor is the immediate driver of the
  // successor (best-effort: it's critical if both are critical).
  const criticalCodes = new Set<string>();
  for (const [code, cpm] of cpmByCode) {
    if (cpm.isCritical) criticalCodes.add(code);
  }

  // Dedupe by pred→succ pair: duplicate dependencies are legal in
  // the data (template chain + explicit link can overlap) but
  // meaningless visually, and duplicate React keys corrupt the
  // edge layer.
  const seenPairs = new Set<string>();
  const edges: DependencyEdge[] = dependencies
    .filter((d) => {
      if (!codes.has(d.predecessorCode) || !codes.has(d.successorCode)) {
        return false;
      }
      const key = `${d.predecessorCode}->${d.successorCode}`;
      if (seenPairs.has(key)) return false;
      seenPairs.add(key);
      return true;
    })
    .map((d) => ({
      id: `${d.predecessorCode}->${d.successorCode}`,
      source: d.predecessorCode,
      target: d.successorCode,
      type: "dependency",
      data: {
        type: d.type,
        lagDays: d.lagDays,
        isCritical:
          criticalCodes.has(d.predecessorCode) &&
          criticalCodes.has(d.successorCode),
      },
      markerEnd: {
        type: "arrowclosed" as const,
        color:
          criticalCodes.has(d.predecessorCode) &&
          criticalCodes.has(d.successorCode)
            ? "#dc2626"
            : "#94a3b8",
        width: 16,
        height: 16,
      },
      animated:
        criticalCodes.has(d.predecessorCode) &&
        criticalCodes.has(d.successorCode),
    }));

  return { nodes, edges };
}

/**
 * Build the graph data and assign dagre positions. Run only when the
 * graph topology changes (new/removed activities or dependencies, or a
 * task↔milestone toggle) — a full relayout resets node positions, which
 * is correct on a structural change but would clobber manual drags if it
 * ran on every CPM recompute.
 */
function layoutGraph(
  activities: InstantiatedActivity[],
  dependencies: InstantiatedDependency[],
  cpmByCode: Map<string, FlowActivityCpm>
): LaidOutGraph {
  const { nodes, edges } = buildGraphData(activities, dependencies, cpmByCode);

  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  // ranksep / nodesep give breathing room; rankdir LR matches the
  // P6 convention of time flowing left-to-right.
  g.setGraph({ rankdir: "LR", ranksep: 80, nodesep: 30, edgesep: 10 });

  for (const n of nodes) {
    g.setNode(n.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  // Use the already-deduped edge list; dagre.setEdge is idempotent for a
  // repeated (source, target) pair, so this matches the prior layout.
  for (const e of edges) {
    g.setEdge(e.source, e.target);
  }

  dagre.layout(g);

  for (const n of nodes) {
    const dagreNode = g.node(n.id);
    n.position = {
      x: (dagreNode?.x ?? 0) - NODE_WIDTH / 2,
      y: (dagreNode?.y ?? 0) - NODE_HEIGHT / 2,
    };
  }

  return { nodes, edges };
}

/**
 * A stable string identifying everything dagre uses to place nodes: the
 * ordered set of activity codes (with their task/milestone flag, which
 * drives node height) and the deduped predecessor→successor pairs. When
 * this is unchanged, positions cannot have changed, so we skip the
 * relayout and refresh node data in place — preserving drags and the
 * expensive dagre pass. Value-based (not identity-based), so it is immune
 * to parents that hand us fresh array/Map references each render.
 */
function topologyKey(
  activities: InstantiatedActivity[],
  dependencies: InstantiatedDependency[]
): string {
  const codes = new Set(activities.map((a) => a.code));
  const nodePart = activities
    .map((a) => `${a.code}:${a.activityType === "milestone" ? 1 : 0}`)
    .join(",");
  const seen = new Set<string>();
  const edgeParts: string[] = [];
  for (const d of dependencies) {
    if (!codes.has(d.predecessorCode) || !codes.has(d.successorCode)) continue;
    const key = `${d.predecessorCode}>${d.successorCode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edgeParts.push(key);
  }
  return `${nodePart}||${edgeParts.join(",")}`;
}

// ── Outer component ───────────────────────────────────────

export function ActivityFlow(props: ActivityFlowProps) {
  return (
    <ReactFlowProvider>
      <ActivityFlowInner {...props} />
    </ReactFlowProvider>
  );
}

/** Edge-popover state: which pred→succ pair is being edited and where
 *  (container-relative coordinates from the click event). */
interface EdgeEditState {
  predecessorCode: string;
  successorCode: string;
  x: number;
  y: number;
}

function ActivityFlowInner({
  activities,
  dependencies,
  cpmByCode,
  onNodeClick,
  fullscreen,
  onEdgeUpdate,
  onEdgeDelete,
  onCreateDependency,
}: ActivityFlowProps) {
  const cpmMap = useMemo(
    () => cpmByCode ?? new Map<string, FlowActivityCpm>(),
    [cpmByCode]
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const [edgeEdit, setEdgeEdit] = useState<EdgeEditState | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    },
    []
  );

  // Close the popover with Escape.
  useEffect(() => {
    if (!edgeEdit) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEdgeEdit(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [edgeEdit]);

  /** The edited pair's CURRENT values, derived fresh from props each
   *  render so concurrent edits (copilot/table) are always reflected. */
  const editedDep = useMemo(() => {
    if (!edgeEdit) return null;
    return (
      dependencies.find(
        (d) =>
          d.predecessorCode === edgeEdit.predecessorCode &&
          d.successorCode === edgeEdit.successorCode
      ) ?? null
    );
  }, [edgeEdit, dependencies]);

  // Nodes/edges live in React Flow state so user drags actually
  // move cards; the dagre layout is re-applied whenever the
  // schedule or CPM data changes shape.
  const [nodes, setNodes, onNodesChange] = useNodesState<ActivityNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<DependencyEdge>([]);

  // Recompute a value-based topology fingerprint. It changes only when
  // the graph's shape changes — not when CPM dates, criticality, labels,
  // or array/Map identities churn.
  const topoKey = useMemo(
    () => topologyKey(activities, dependencies),
    [activities, dependencies]
  );
  const prevTopoKey = useRef<string | null>(null);

  useEffect(() => {
    if (prevTopoKey.current !== topoKey) {
      // Topology changed → full dagre relayout (positions reset, which is
      // the correct moment to do so).
      prevTopoKey.current = topoKey;
      const laidOut = layoutGraph(activities, dependencies, cpmMap);
      setNodes(laidOut.nodes);
      setEdges(laidOut.edges);
    } else {
      // Only data changed (CPM dates/criticality, labels). Refresh node
      // data and edge styling in place, keeping each node's live position
      // so manual drags survive, and skipping the expensive dagre pass.
      const { nodes: fresh, edges: freshEdges } = buildGraphData(
        activities,
        dependencies,
        cpmMap
      );
      const dataByCode = new Map(fresh.map((n) => [n.id, n.data] as const));
      setNodes((prev) =>
        prev.map((n) => {
          const data = dataByCode.get(n.id);
          return data ? { ...n, data } : n;
        })
      );
      setEdges(freshEdges);
    }
  }, [activities, dependencies, cpmMap, topoKey, setNodes, setEdges]);

  const flow = useReactFlow();

  // Fit the view to whatever's currently rendered whenever the
  // graph changes shape. Without this, adding activities pushes
  // them off-screen until the user hits "fit".
  useEffect(() => {
    if (nodes.length === 0) return;
    const handle = window.setTimeout(() => {
      flow.fitView({ duration: 250, padding: 0.15 });
    }, 50);
    return () => window.clearTimeout(handle);
  }, [nodes.length, edges.length, flow]);

  // Re-fit when the CONTAINER resizes — collapsing the side panel,
  // dragging the table drawer, or maximizing the diagram all change
  // the pane size, and without this the graph stays pinned to its
  // first layout (a thin strip surrounded by new empty space).
  // Debounced so a live drag re-fits smoothly instead of thrashing.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let handle: number | undefined;
    const ro = new ResizeObserver(() => {
      if (handle) window.clearTimeout(handle);
      handle = window.setTimeout(() => {
        if (containerRef.current) {
          flow.fitView({ duration: 200, padding: 0.15 });
        }
      }, 120);
    });
    ro.observe(el);
    return () => {
      if (handle) window.clearTimeout(handle);
      ro.disconnect();
    };
  }, [flow]);

  const handleNodeClick = useCallback(
    (_: React.MouseEvent, node: ActivityNode) => {
      onNodeClick?.(node.id);
    },
    [onNodeClick]
  );

  /** Edge click → open the type/lag popover at the click position
   *  (container-relative — robust across pan/zoom, unlike tracking
   *  the flow transform). */
  const handleEdgeClick = useCallback(
    (event: React.MouseEvent, edge: DependencyEdge) => {
      if (!onEdgeUpdate && !onEdgeDelete) return;
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setEdgeEdit({
        predecessorCode: edge.source,
        successorCode: edge.target,
        x: Math.min(event.clientX - rect.left, rect.width - 220),
        y: Math.min(event.clientY - rect.top, rect.height - 90),
      });
    },
    [onEdgeUpdate, onEdgeDelete]
  );

  /** Drag-to-link: validate via the studio callback; reject with a
   *  toast, never silently repair. The studio appends the dep to its
   *  canonical state — the edge appears via the normal round-trip
   *  (never addEdge locally: one source of truth). */
  const handleConnect = useCallback(
    (conn: Connection) => {
      if (!onCreateDependency || !conn.source || !conn.target) return;
      const err = onCreateDependency(conn.source, conn.target);
      if (err) showToast(err);
    },
    [onCreateDependency, showToast]
  );

  if (activities.length === 0) {
    return (
      <div style={emptyStyle}>
        Add activities in the table below to populate the network diagram.
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      style={{
        ...containerStyle,
        position: "relative",
        // In fullscreen/fill mode size via flex so the canvas always
        // has a concrete height even mid-layout (React Flow error
        // #004 fires if the parent is momentarily 0-height).
        ...(fullscreen
          ? { flex: 1, minHeight: 320, height: "auto" }
          : { height: 480 }),
      }}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodeClick={handleNodeClick}
        onEdgeClick={handleEdgeClick}
        onConnect={onCreateDependency ? handleConnect : undefined}
        nodesConnectable={!!onCreateDependency}
        onPaneClick={() => setEdgeEdit(null)}
        onMove={() => setEdgeEdit(null)}
        fitView
        fitViewOptions={{ padding: 0.15 }}
        proOptions={{ hideAttribution: true }}
        minZoom={0.1}
        maxZoom={2.5}
      >
        <Background variant={BackgroundVariant.Dots} gap={16} size={1} />
        <Controls showInteractive={false} />
        <MiniMap
          nodeColor={(n) =>
            (n.data as ActivityNodeData).cpm?.isCritical
              ? "#dc2626"
              : (n.data as ActivityNodeData).packageColor
          }
          maskColor="rgba(241, 245, 249, 0.7)"
          pannable
          zoomable
          style={{ background: "#fff" }}
        />
      </ReactFlow>

      {edgeEdit && editedDep && (
        <EdgePopover
          predecessorCode={edgeEdit.predecessorCode}
          successorCode={edgeEdit.successorCode}
          type={editedDep.type}
          lagDays={editedDep.lagDays}
          x={edgeEdit.x}
          y={edgeEdit.y}
          onChange={(patch) =>
            onEdgeUpdate?.(
              edgeEdit.predecessorCode,
              edgeEdit.successorCode,
              patch
            )
          }
          onDelete={() => {
            onEdgeDelete?.(edgeEdit.predecessorCode, edgeEdit.successorCode);
            setEdgeEdit(null);
          }}
          onClose={() => setEdgeEdit(null)}
        />
      )}

      {toast && <div style={toastStyle}>{toast}</div>}
    </div>
  );
}

// ── Styles ─────────────────────────────────────────────────

const containerStyle: React.CSSProperties = {
  width: "100%",
  borderRadius: 8,
  border: "1px solid #e2e8f0",
  background: "#f8fafc",
  overflow: "hidden",
};

const emptyStyle: React.CSSProperties = {
  ...containerStyle,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  minHeight: 240,
  color: "#64748b",
  fontSize: "0.875rem",
  padding: 12,
};

const toastStyle: React.CSSProperties = {
  position: "absolute",
  bottom: 16,
  left: "50%",
  transform: "translateX(-50%)",
  zIndex: 30,
  background: "#7f1d1d",
  color: "#ffffff",
  padding: "8px 16px",
  borderRadius: 8,
  fontSize: "0.78rem",
  fontWeight: 600,
  boxShadow: "0 6px 20px rgba(15, 23, 42, 0.25)",
  maxWidth: "80%",
};
