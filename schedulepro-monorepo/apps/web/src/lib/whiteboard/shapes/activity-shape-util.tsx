import {
  ShapeUtil,
  HTMLContainer,
  Rectangle2d,
  T,
} from "tldraw";
import type { TLShape } from "@tldraw/tlschema";

import "./shape-types"; // augments TLGlobalShapePropsMap

// ── Shape props interface ──────────────────────

export interface ActivityShapeProps {
  w: number;
  h: number;
  dbId: string | null;
  code: string;
  name: string;
  duration: number;
  activityType: "task" | "milestone";
  status: "not_started" | "in_progress" | "complete";
  percentComplete: number;
  earlyStart: string | null;
  earlyFinish: string | null;
  lateStart: string | null;
  lateFinish: string | null;
  totalFloat: number | null;
  isCritical: boolean;
  wbsCode: string;
}

export type ActivityShape = Extract<TLShape, { type: "activity" }>;

// ── ShapeUtil ──────────────────────────────────

export class ActivityShapeUtil extends ShapeUtil<ActivityShape> {
  static override type = "activity" as const;

  static override props = {
    w: T.number,
    h: T.number,
    dbId: T.string.nullable(),
    code: T.string,
    name: T.string,
    duration: T.number,
    activityType: T.literalEnum("task", "milestone"),
    status: T.literalEnum("not_started", "in_progress", "complete"),
    percentComplete: T.number,
    earlyStart: T.string.nullable(),
    earlyFinish: T.string.nullable(),
    lateStart: T.string.nullable(),
    lateFinish: T.string.nullable(),
    totalFloat: T.number.nullable(),
    isCritical: T.boolean,
    wbsCode: T.string,
  };

  getGeometry(shape: ActivityShape) {
    return new Rectangle2d({
      width: shape.props.w,
      height: shape.props.h,
      isFilled: true,
    });
  }

  getDefaultProps(): ActivityShapeProps {
    return {
      w: 220,
      h: 72,
      dbId: null,
      code: "A0010",
      name: "New Activity",
      duration: 10,
      activityType: "task",
      status: "not_started",
      percentComplete: 0,
      earlyStart: null,
      earlyFinish: null,
      lateStart: null,
      lateFinish: null,
      totalFloat: null,
      isCritical: false,
      wbsCode: "",
    };
  }

  override canEdit() {
    return false;
  }

  override canResize() {
    return false;
  }

  override canBind() {
    return true;
  }

  component(shape: ActivityShape) {
    const { props } = shape;
    const isMilestone = props.activityType === "milestone";

    if (isMilestone) {
      return (
        <HTMLContainer
          style={{
            width: "100%",
            height: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "all",
          }}
        >
          <div
            style={{
              width: 32,
              height: 32,
              background: props.isCritical ? "#dc2626" : "#0f766e",
              transform: "rotate(45deg)",
              borderRadius: 3,
              border: "2px solid rgba(0,0,0,0.15)",
              position: "relative",
            }}
          />
          <div
            style={{
              position: "absolute",
              bottom: -18,
              left: "50%",
              transform: "translateX(-50%)",
              fontSize: 10,
              fontWeight: 600,
              color: "#0f172a",
              whiteSpace: "nowrap",
              textAlign: "center",
              lineHeight: 1.2,
              maxWidth: 150,
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {props.name}
          </div>
        </HTMLContainer>
      );
    }

    // Task rendering
    const statusColor =
      props.status === "complete"
        ? "#16a34a"
        : props.status === "in_progress"
          ? "#2563eb"
          : "#94a3b8";

    const borderLeft = props.isCritical
      ? "4px solid #dc2626"
      : "4px solid #0f766e";

    const floatBg =
      props.totalFloat === null
        ? "#e2e8f0"
        : props.totalFloat <= 0
          ? "#fecaca"
          : props.totalFloat <= 5
            ? "#fef3c7"
            : "#dcfce7";

    const floatColor =
      props.totalFloat === null
        ? "#94a3b8"
        : props.totalFloat <= 0
          ? "#dc2626"
          : props.totalFloat <= 5
            ? "#d97706"
            : "#16a34a";

    const hasSchedule = !!props.earlyStart;
    const fmtD = (d: string | null) => {
      if (!d) return "–";
      try { const dt = new Date(d); return dt.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "2-digit" }); }
      catch { return d; }
    };

    return (
      <HTMLContainer
        style={{
          width: "100%",
          height: "100%",
          pointerEvents: "all",
        }}
      >
        <div
          style={{
            width: "100%",
            height: "100%",
            background: "#fff",
            borderRadius: 8,
            borderLeft,
            border: `1px solid ${props.isCritical ? "#fecaca" : "#e2e8f0"}`,
            boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
            display: "flex",
            flexDirection: "column",
            padding: "5px 8px",
            gap: 1,
            overflow: "hidden",
            fontFamily:
              "'IBM Plex Sans', -apple-system, sans-serif",
          }}
        >
          {/* Header: code + status dot */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 4,
            }}
          >
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                color: "#64748b",
                fontFamily: "monospace",
                letterSpacing: 0.3,
              }}
            >
              {props.code}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              {props.isCritical && (
                <span
                  style={{
                    fontSize: 8,
                    fontWeight: 700,
                    color: "#dc2626",
                    textTransform: "uppercase",
                    letterSpacing: 0.5,
                  }}
                >
                  CRIT
                </span>
              )}
              <div
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  background: statusColor,
                  flexShrink: 0,
                }}
              />
            </div>
          </div>

          {/* Name */}
          <div
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: "#0f172a",
              lineHeight: 1.2,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {props.name}
          </div>

          {/* Duration + Float row */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 4,
              fontSize: 9,
              color: "#94a3b8",
            }}
          >
            <span style={{ fontWeight: 600 }}>{props.duration}d</span>
            {props.percentComplete > 0 && props.percentComplete < 100 && (
              <span style={{ color: "#2563eb", fontWeight: 600 }}>{props.percentComplete}%</span>
            )}
            <span
              style={{
                background: floatBg,
                color: floatColor,
                padding: "1px 5px",
                borderRadius: 4,
                fontWeight: 600,
                fontSize: 9,
              }}
            >
              TF: {props.totalFloat ?? "–"}
            </span>
          </div>

          {/* Schedule dates (shown when CPM has been run) */}
          {hasSchedule && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: "1px 8px",
                fontSize: 8,
                color: "#64748b",
                borderTop: "1px solid #f1f5f9",
                paddingTop: 2,
                marginTop: 1,
              }}
            >
              <span>ES: {fmtD(props.earlyStart)}</span>
              <span>EF: {fmtD(props.earlyFinish)}</span>
              <span>LS: {fmtD(props.lateStart)}</span>
              <span>LF: {fmtD(props.lateFinish)}</span>
            </div>
          )}
        </div>
      </HTMLContainer>
    );
  }

  indicator(shape: ActivityShape) {
    const isMilestone = shape.props.activityType === "milestone";
    if (isMilestone) {
      return (
        <rect
          x={shape.props.w / 2 - 16}
          y={shape.props.h / 2 - 16}
          width={32}
          height={32}
          rx={3}
          transform={`rotate(45 ${shape.props.w / 2} ${shape.props.h / 2})`}
        />
      );
    }
    return (
      <rect
        width={shape.props.w}
        height={shape.props.h}
        rx={8}
      />
    );
  }
}
