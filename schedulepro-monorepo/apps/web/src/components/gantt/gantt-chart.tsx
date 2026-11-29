"use client";

import { useEffect, useRef, useState } from "react";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface GanttActivity {
  id: string;
  code: string;
  name: string;
  duration: number;
  /** Imported metadata; only used as a fallback for never-scheduled rows. */
  plannedStart: string | null;
  earlyStart: string | null;
  earlyFinish: string | null;
  actualStart: string | null;
  actualFinish: string | null;
  status: string;
  isCritical: boolean;
  percentComplete: number;
  wbsId?: string | null;
}

interface GanttDependency {
  id: string;
  predecessorId: string;
  successorId: string;
  type: string; // fs, ss, ff, sf
  lagDays: number;
}

interface GanttChartProps {
  activities: GanttActivity[];
  dependencies: GanttDependency[];
  /**
   * Optional baseline activities (same ids as `activities`).
   * When provided, a thin ghost bar is drawn above each activity bar to
   * show the baseline dates. Use this for baseline-vs-scenario comparison.
   */
  baselineActivities?: GanttActivity[];
  /** Label shown next to the baseline bar in the legend (default "Baseline") */
  baselineLabel?: string;
}

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

const HEADER_HEIGHT = 56;
const LABEL_WIDTH = 420;
const DAY_WIDTH = 4;
const MILESTONE_SIZE = 14;
// Max canvas dimension. Chrome and Safari refuse to render a canvas whose
// width OR height exceeds 16384px (device pixels) — it silently comes back
// blank, which is exactly what happened on 500+ activity schedules: 531
// rows x 36px = ~19k px tall > the cap. The row-height compression and the
// dpr downscale below both key off this value to stay in bounds, so it must
// be the *real* limit, not the 32000 it used to claim was "safe".
const MAX_CANVAS_DIM = 16384;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

// Parse the YYYY-MM-DD part as a LOCAL date so no end shifts by time zone.
function toDate(s: string): Date {
  return new Date(s.slice(0, 10) + "T00:00:00");
}

function daysBetween(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

interface BarSpan {
  start: Date;
  /** Exclusive end: the day AFTER the inclusive finish date. */
  endExclusive: Date;
  /** False when the engine never scheduled the row (plannedStart fallback). */
  scheduled: boolean;
}

/**
 * The bar draws what the engine computed: actual ?? early on both ends,
 * finish inclusive. Only never-scheduled rows (no earlyStart) fall back to
 * plannedStart + duration calendar days. Returns null when there is no date.
 */
function barSpan(a: GanttActivity): BarSpan | null {
  if (a.earlyStart) {
    const start = toDate(a.actualStart ?? a.earlyStart);
    const finishStr = a.actualFinish ?? a.earlyFinish;
    const finish = finishStr ? toDate(finishStr) : start;
    const endExclusive = addDays(finish < start ? start : finish, 1);
    return { start, endExclusive, scheduled: true };
  }
  if (a.plannedStart) {
    const start = toDate(a.plannedStart);
    return { start, endExclusive: addDays(start, Math.max(a.duration, 1)), scheduled: false };
  }
  return null;
}

function formatDay(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

function formatMonth(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", year: "2-digit" });
}

function statusColor(status: string, isCritical: boolean): string {
  if (isCritical) return "#dc2626";
  switch (status) {
    case "complete":
      return "#16a34a";
    case "in_progress":
      return "#2563eb";
    default:
      return "#64748b";
  }
}

function statusBg(status: string, isCritical: boolean): string {
  if (isCritical) return "#fecaca";
  switch (status) {
    case "complete":
      return "#bbf7d0";
    case "in_progress":
      return "#bfdbfe";
    default:
      return "#e2e8f0";
  }
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

export function GanttChart({
  activities,
  dependencies,
  baselineActivities,
  baselineLabel = "Baseline",
}: GanttChartProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [tooltip, setTooltip] = useState<{
    x: number;
    y: number;
    activity: GanttActivity;
  } | null>(null);

  // Bar spans (the single source for sort, timeline, bars, arrows, hover)
  const spans = new Map<string, BarSpan>();
  activities.forEach((a) => {
    const span = barSpan(a);
    if (span) spans.set(a.id, span);
  });

  // Sort activities by bar start
  const sorted = activities
    .filter((a) => spans.has(a.id))
    .sort(
      (a, b) =>
        spans.get(a.id)!.start.getTime() - spans.get(b.id)!.start.getTime()
    );

  const isEmpty = sorted.length === 0;

  // Dynamic row height: compute to stay within canvas limits
  const maxChartHeight = MAX_CANVAS_DIM - HEADER_HEIGHT;
  const idealRowHeight = 36;
  const ROW_HEIGHT = isEmpty ? idealRowHeight : Math.max(16, Math.min(idealRowHeight, Math.floor(maxChartHeight / sorted.length)));
  const BAR_HEIGHT = Math.max(10, ROW_HEIGHT - 8);
  const BAR_Y_OFFSET = (ROW_HEIGHT - BAR_HEIGHT) / 2;

  // Build baseline lookup by id (for baseline overlay rendering)
  const baselineMap = new Map<string, GanttActivity>();
  (baselineActivities ?? []).forEach((b) => baselineMap.set(b.id, b));
  const hasBaseline = baselineMap.size > 0;

  // Timeline bounds (use defaults when empty to keep hooks stable).
  // When baseline is present, ensure timeline spans BOTH sets so slipped
  // bars remain visible.
  const defaultDate = new Date();
  let projectStart = isEmpty ? defaultDate : spans.get(sorted[0].id)!.start;
  let projectEnd = isEmpty
    ? addDays(defaultDate, 30)
    : sorted.reduce((latest, a) => {
        const end = spans.get(a.id)!.endExclusive;
        return end > latest ? end : latest;
      }, projectStart);

  if (hasBaseline) {
    baselineMap.forEach((b) => {
      if (!b.plannedStart) return;
      const s = toDate(b.plannedStart);
      const e = addDays(s, Math.max(b.duration, 1));
      if (s < projectStart) projectStart = s;
      if (e > projectEnd) projectEnd = e;
    });
  }

  // Pad timeline by 14 days on each side
  const timelineStart = addDays(projectStart, -14);
  const timelineEnd = addDays(projectEnd, 14);
  const totalDays = daysBetween(timelineStart, timelineEnd);

  const chartWidth = totalDays * DAY_WIDTH;
  const chartHeight = isEmpty ? 0 : sorted.length * ROW_HEIGHT;
  const totalWidth = LABEL_WIDTH + chartWidth;
  const totalHeight = HEADER_HEIGHT + chartHeight;

  // Build index for dependency drawing
  const activityIndex = new Map<string, number>();
  sorted.forEach((a, i) => activityIndex.set(a.id, i));

  // Generate month markers
  const months: { label: string; x: number }[] = [];
  const cursor = new Date(timelineStart);
  cursor.setDate(1);
  if (cursor < timelineStart) cursor.setMonth(cursor.getMonth() + 1);
  while (cursor <= timelineEnd) {
    months.push({
      label: formatMonth(cursor),
      x: daysBetween(timelineStart, cursor) * DAY_WIDTH,
    });
    cursor.setMonth(cursor.getMonth() + 1);
  }

  // Today line
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayX =
    today >= timelineStart && today <= timelineEnd
      ? daysBetween(timelineStart, today) * DAY_WIDTH
      : null;

  /* ---- Canvas rendering ---- */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || isEmpty) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Cap canvas dimensions to browser limits
    const rawDpr = window.devicePixelRatio || 1;
    const dpr = (totalHeight * rawDpr > MAX_CANVAS_DIM || totalWidth * rawDpr > MAX_CANVAS_DIM)
      ? Math.min(rawDpr, MAX_CANVAS_DIM / Math.max(totalHeight, totalWidth))
      : rawDpr;
    canvas.width = Math.floor(totalWidth * dpr);
    canvas.height = Math.floor(totalHeight * dpr);
    canvas.style.width = `${totalWidth}px`;
    canvas.style.height = `${totalHeight}px`;
    ctx.scale(dpr, dpr);

    // Clear
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(0, 0, totalWidth, totalHeight);

    // ── Header background ──
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, totalWidth, HEADER_HEIGHT);

    // ── Month labels ──
    ctx.font = "11px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillStyle = "#94a3b8";
    months.forEach((m) => {
      ctx.fillText(m.label, LABEL_WIDTH + m.x + 4, 20);
      // Month line
      ctx.strokeStyle = "#334155";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(LABEL_WIDTH + m.x, HEADER_HEIGHT - 20);
      ctx.lineTo(LABEL_WIDTH + m.x, HEADER_HEIGHT);
      ctx.stroke();
    });

    // ── Week ticks in header ──
    ctx.strokeStyle = "#1e293b";
    ctx.lineWidth = 0.5;
    for (let d = 0; d < totalDays; d += 7) {
      const x = LABEL_WIDTH + d * DAY_WIDTH;
      ctx.beginPath();
      ctx.moveTo(x, HEADER_HEIGHT - 8);
      ctx.lineTo(x, HEADER_HEIGHT);
      ctx.stroke();
    }

    // ── Column header labels ──
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "bold 11px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillText("CODE", 12, 38);
    ctx.fillText("ACTIVITY NAME", 120, 38);
    ctx.fillText("DUR", 355, 38);
    ctx.fillText("STATUS", 385, 38);

    // Header bottom line
    ctx.strokeStyle = "#334155";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, HEADER_HEIGHT);
    ctx.lineTo(totalWidth, HEADER_HEIGHT);
    ctx.stroke();

    // ── Adaptive font sizes ──
    const isCompact = ROW_HEIGHT < 28;
    const codeFontSize = isCompact ? 9 : 11;
    const nameFontSize = isCompact ? 10 : 12;
    const durFontSize = isCompact ? 9 : 11;
    const badgeFontSize = isCompact ? 7 : 9;
    const textY = (y: number) => y + ROW_HEIGHT / 2 + (isCompact ? 3 : 4);

    // ── Row backgrounds + labels ──
    sorted.forEach((activity, i) => {
      const y = HEADER_HEIGHT + i * ROW_HEIGHT;

      // Alternating row bg
      ctx.fillStyle = i % 2 === 0 ? "#f8fafc" : "#f1f5f9";
      ctx.fillRect(0, y, totalWidth, ROW_HEIGHT);

      // Row separator
      ctx.strokeStyle = "#e2e8f0";
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y + ROW_HEIGHT);
      ctx.lineTo(totalWidth, y + ROW_HEIGHT);
      ctx.stroke();

      // Code
      ctx.font = `bold ${codeFontSize}px monospace`;
      ctx.fillStyle = "#334155";
      let code = activity.code;
      while (ctx.measureText(code).width > 100 && code.length > 3) {
        code = code.slice(0, -4) + "...";
      }
      ctx.fillText(code, 12, textY(y));

      // Name (truncate)
      ctx.font = `${nameFontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillStyle = "#1e293b";
      const maxNameWidth = 225;
      let name = activity.name;
      while (ctx.measureText(name).width > maxNameWidth && name.length > 3) {
        name = name.slice(0, -4) + "...";
      }
      ctx.fillText(name, 120, textY(y));

      // Duration
      ctx.font = `${durFontSize}px monospace`;
      ctx.fillStyle = "#64748b";
      ctx.fillText(String(activity.duration), 358, textY(y));

      // Status badge
      const badgeColor = statusColor(activity.status, activity.isCritical);
      ctx.fillStyle = badgeColor;
      ctx.font = `bold ${badgeFontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
      const statusLabel =
        activity.status === "in_progress"
          ? "IP"
          : activity.status === "complete"
          ? "DONE"
          : activity.status === "not_started"
          ? "NS"
          : activity.status.toUpperCase().slice(0, 4);
      const badgeW = ctx.measureText(statusLabel).width + 8;
      const badgeX = 385;
      const badgeH = isCompact ? 10 : 14;
      const badgeY = y + ROW_HEIGHT / 2 - badgeH / 2;
      ctx.globalAlpha = 0.15;
      ctx.fillStyle = badgeColor;
      roundRect(ctx, badgeX, badgeY, badgeW, badgeH, 3);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = badgeColor;
      ctx.fillText(statusLabel, badgeX + 4, textY(y));
    });

    // ── Label / chart separator ──
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(LABEL_WIDTH, 0);
    ctx.lineTo(LABEL_WIDTH, totalHeight);
    ctx.stroke();

    // ── Grid lines (weekly) ──
    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 0.5;
    for (let d = 0; d < totalDays; d += 7) {
      const x = LABEL_WIDTH + d * DAY_WIDTH;
      ctx.beginPath();
      ctx.moveTo(x, HEADER_HEIGHT);
      ctx.lineTo(x, totalHeight);
      ctx.stroke();
    }

    // ── Month grid lines ──
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 1;
    months.forEach((m) => {
      const x = LABEL_WIDTH + m.x;
      ctx.beginPath();
      ctx.moveTo(x, HEADER_HEIGHT);
      ctx.lineTo(x, totalHeight);
      ctx.stroke();
    });

    // ── Today line ──
    if (todayX != null) {
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 3]);
      ctx.beginPath();
      ctx.moveTo(LABEL_WIDTH + todayX, HEADER_HEIGHT);
      ctx.lineTo(LABEL_WIDTH + todayX, totalHeight);
      ctx.stroke();
      ctx.setLineDash([]);

      // Today label
      ctx.fillStyle = "#f59e0b";
      ctx.font = "bold 10px -apple-system, BlinkMacSystemFont, sans-serif";
      ctx.fillText("TODAY", LABEL_WIDTH + todayX + 4, HEADER_HEIGHT + 14);
    }

    // ── Baseline ghost bars (drawn BEFORE scenario bars so they sit underneath) ──
    if (hasBaseline) {
      sorted.forEach((activity, i) => {
        const base = baselineMap.get(activity.id);
        if (!base || !base.plannedStart) return;
        const baseStartDay = daysBetween(
          timelineStart,
          toDate(base.plannedStart)
        );
        const bx = LABEL_WIDTH + baseStartDay * DAY_WIDTH;
        const bBarWidth = Math.max(base.duration * DAY_WIDTH, 4);
        const bY = HEADER_HEIGHT + i * ROW_HEIGHT + BAR_Y_OFFSET - 2;
        const bH = 5;
        // Solid charcoal fill for baseline so it's clearly visible
        ctx.fillStyle = "#0f172a";
        ctx.globalAlpha = 0.85;
        roundRect(ctx, bx, bY, bBarWidth, bH, 2);
        ctx.fill();
        // Dashed border for visual distinction
        ctx.strokeStyle = "#0f172a";
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 2]);
        ctx.globalAlpha = 1;
        roundRect(ctx, bx, bY, bBarWidth, bH, 2);
        ctx.stroke();
        ctx.setLineDash([]);
      });
    }

    // ── Activity bars ──
    sorted.forEach((activity, i) => {
      // When baseline is shown, push the main bar down so the baseline ghost
      // bar above it remains visible.
      const y =
        HEADER_HEIGHT +
        i * ROW_HEIGHT +
        BAR_Y_OFFSET +
        (hasBaseline ? 4 : 0);
      const span = spans.get(activity.id)!;
      const startDay = daysBetween(timelineStart, span.start);
      const x = LABEL_WIDTH + startDay * DAY_WIDTH;
      // Never-scheduled rows (plannedStart fallback) draw muted and dashed
      const rowAlpha = span.scheduled ? 1 : 0.5;
      ctx.globalAlpha = rowAlpha;
      if (!span.scheduled) ctx.setLineDash([4, 3]);

      if (activity.duration === 0) {
        // Milestone diamond
        const cx = x;
        const cy = y + BAR_HEIGHT / 2;
        ctx.fillStyle = statusColor(activity.status, activity.isCritical);
        ctx.beginPath();
        ctx.moveTo(cx, cy - MILESTONE_SIZE / 2);
        ctx.lineTo(cx + MILESTONE_SIZE / 2, cy);
        ctx.lineTo(cx, cy + MILESTONE_SIZE / 2);
        ctx.lineTo(cx - MILESTONE_SIZE / 2, cy);
        ctx.closePath();
        ctx.fill();
      } else {
        const barWidth = Math.max(
          daysBetween(span.start, span.endExclusive) * DAY_WIDTH,
          4
        );

        // Bar background
        ctx.fillStyle = statusBg(activity.status, activity.isCritical);
        roundRect(ctx, x, y, barWidth, BAR_HEIGHT, 4);
        ctx.fill();

        // Bar border
        ctx.strokeStyle = statusColor(activity.status, activity.isCritical);
        ctx.lineWidth = 1.5;
        roundRect(ctx, x, y, barWidth, BAR_HEIGHT, 4);
        ctx.stroke();

        // Progress fill
        if (activity.percentComplete > 0) {
          const progressWidth = barWidth * (activity.percentComplete / 100);
          ctx.fillStyle = statusColor(activity.status, activity.isCritical);
          ctx.globalAlpha = 0.3 * rowAlpha;
          roundRect(
            ctx,
            x,
            y,
            Math.min(progressWidth, barWidth),
            BAR_HEIGHT,
            4
          );
          ctx.fill();
          ctx.globalAlpha = rowAlpha;
        }

        // Percentage text (if bar is wide enough)
        if (barWidth > 40) {
          ctx.fillStyle = statusColor(activity.status, activity.isCritical);
          ctx.font = `bold ${isCompact ? 7 : 9}px -apple-system, BlinkMacSystemFont, sans-serif`;
          ctx.fillText(`${activity.percentComplete}%`, x + 3, y + BAR_HEIGHT / 2 + 3);
        }
      }
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
    });

    // ── Dependency arrows ──
    ctx.strokeStyle = "#94a3b8";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#94a3b8";

    // Anchor on the drawn bar: start edge, and the right edge of the
    // inclusive finish day (a milestone diamond sits at its start)
    const startX = (a: GanttActivity) =>
      LABEL_WIDTH + daysBetween(timelineStart, spans.get(a.id)!.start) * DAY_WIDTH;
    const endX = (a: GanttActivity) =>
      a.duration === 0
        ? startX(a)
        : LABEL_WIDTH +
          daysBetween(timelineStart, spans.get(a.id)!.endExclusive) * DAY_WIDTH;

    dependencies.forEach((dep) => {
      const predIdx = activityIndex.get(dep.predecessorId);
      const succIdx = activityIndex.get(dep.successorId);
      if (predIdx == null || succIdx == null) return;

      const pred = sorted[predIdx];
      const succ = sorted[succIdx];
      const fromY = HEADER_HEIGHT + predIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
      const toY = HEADER_HEIGHT + succIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
      let fromX: number;
      let toX: number;

      // For FS (most common): end of predecessor → start of successor
      if (dep.type === "fs") {
        fromX = endX(pred);
        toX = startX(succ);
      } else if (dep.type === "ss") {
        fromX = startX(pred);
        toX = startX(succ);
      } else if (dep.type === "ff") {
        fromX = endX(pred);
        toX = endX(succ);
      } else {
        // SF
        fromX = startX(pred);
        toX = endX(succ);
      }

      // Draw L-shaped connector
      const midX = fromX + 8;
      ctx.beginPath();
      ctx.moveTo(fromX, fromY);
      ctx.lineTo(midX, fromY);
      ctx.lineTo(midX, toY);
      ctx.lineTo(toX, toY);
      ctx.stroke();

      // Arrowhead
      const arrowSize = 4;
      ctx.beginPath();
      ctx.moveTo(toX, toY);
      ctx.lineTo(toX - arrowSize, toY - arrowSize);
      ctx.lineTo(toX - arrowSize, toY + arrowSize);
      ctx.closePath();
      ctx.fill();
    });
  }, [sorted, spans, dependencies, totalWidth, totalHeight, isEmpty, hasBaseline, baselineMap]);

  // Empty state — rendered after all hooks to satisfy Rules of Hooks
  if (isEmpty) {
    return (
      <div className="empty-state">
        <h3>No activities with dates</h3>
        <p>Run a CPM calculation to compute activity dates.</p>
      </div>
    );
  }

  /* ---- Mouse hover for tooltip ---- */
  function handleMouseMove(e: React.MouseEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    // Check if hovering over a bar
    for (let i = 0; i < sorted.length; i++) {
      const activity = sorted[i];
      const span = spans.get(activity.id)!;
      const startDay = daysBetween(timelineStart, span.start);
      const x = LABEL_WIDTH + startDay * DAY_WIDTH;
      const y = HEADER_HEIGHT + i * ROW_HEIGHT + BAR_Y_OFFSET;
      const barWidth = Math.max(
        daysBetween(span.start, span.endExclusive) * DAY_WIDTH,
        8
      );

      if (mx >= x && mx <= x + barWidth && my >= y && my <= y + BAR_HEIGHT) {
        setTooltip({ x: e.clientX, y: e.clientY, activity });
        return;
      }
    }
    setTooltip(null);
  }

  const tipSpan = tooltip ? spans.get(tooltip.activity.id) : undefined;

  return (
    <div
      ref={containerRef}
      style={{
        position: "relative",
        overflow: "auto",
        borderRadius: "12px",
        border: "1px solid #e2e8f0",
        background: "#f8fafc",
      }}
    >
      <canvas
        ref={canvasRef}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setTooltip(null)}
        style={{ display: "block", cursor: "default" }}
      />

      {/* Tooltip */}
      {tooltip && tipSpan && (
        <div
          style={{
            position: "fixed",
            left: tooltip.x + 12,
            top: tooltip.y - 10,
            background: "#0f172a",
            color: "#f1f5f9",
            padding: "8px 12px",
            borderRadius: "8px",
            fontSize: "12px",
            lineHeight: "1.5",
            pointerEvents: "none",
            zIndex: 100,
            boxShadow: "0 4px 12px rgba(0,0,0,0.3)",
            maxWidth: "280px",
          }}
        >
          <div style={{ fontWeight: 700 }}>
            {tooltip.activity.code} — {tooltip.activity.name}
          </div>
          <div style={{ color: "#94a3b8", marginTop: 2 }}>
            Start: {formatDay(tipSpan.start)} &middot; Finish:{" "}
            {formatDay(addDays(tipSpan.endExclusive, -1))} &middot; Duration:{" "}
            {tooltip.activity.duration}d &middot;{" "}
            {tooltip.activity.percentComplete}% complete
          </div>
          {!tipSpan.scheduled && (
            <div style={{ color: "#f59e0b", marginTop: 2, fontWeight: 700 }}>
              Unscheduled: planned start shown, run CPM to compute dates
            </div>
          )}
        </div>
      )}

      {/* Legend */}
      <div
        style={{
          display: "flex",
          gap: "16px",
          padding: "10px 16px",
          borderTop: "1px solid #e2e8f0",
          background: "#fff",
          fontSize: "11px",
          color: "#64748b",
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 8,
              background: "#16a34a",
              borderRadius: 2,
              display: "inline-block",
            }}
          />{" "}
          Complete
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 8,
              background: "#2563eb",
              borderRadius: 2,
              display: "inline-block",
            }}
          />{" "}
          In Progress
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 8,
              background: "#64748b",
              borderRadius: 2,
              display: "inline-block",
            }}
          />{" "}
          Not Started
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 8,
              background: "#dc2626",
              borderRadius: 2,
              display: "inline-block",
            }}
          />{" "}
          Critical
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <span
            style={{
              width: 8,
              height: 8,
              background: "#f59e0b",
              transform: "rotate(45deg)",
              display: "inline-block",
            }}
          />{" "}
          Milestone
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 0,
              borderTop: "2px dashed #f59e0b",
              display: "inline-block",
            }}
          />{" "}
          Today
        </span>
        {hasBaseline && (
          <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <span
              style={{
                width: 14,
                height: 5,
                background: "#0f172a",
                borderRadius: 2,
                display: "inline-block",
              }}
            />{" "}
            {baselineLabel}
          </span>
        )}
      </div>
    </div>
  );
}

/* ── Rounded rect helper ── */
function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}
