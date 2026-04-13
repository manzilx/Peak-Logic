import {
  ShapeUtil,
  HTMLContainer,
  Rectangle2d,
  T,
} from "tldraw";
import type { TLShape } from "@tldraw/tlschema";

import "./shape-types"; // augments TLGlobalShapePropsMap

// ── Shape props interface ──────────────────────

export interface WbsGroupShapeProps {
  w: number;
  h: number;
  code: string;
  name: string;
}

export type WbsGroupShape = Extract<TLShape, { type: "wbs-group" }>;

// ── ShapeUtil ──────────────────────────────────

export class WbsGroupShapeUtil extends ShapeUtil<WbsGroupShape> {
  static override type = "wbs-group" as const;

  static override props = {
    w: T.number,
    h: T.number,
    code: T.string,
    name: T.string,
  };

  getDefaultProps() {
    return {
      w: 500,
      h: 300,
      code: "WBS",
      name: "Work Package",
    };
  }

  getGeometry(shape: WbsGroupShape) {
    return new Rectangle2d({
      width: shape.props.w,
      height: shape.props.h,
      isFilled: false,
    });
  }

  override canEdit() {
    return false;
  }

  override canResize() {
    return true;
  }

  component(shape: WbsGroupShape) {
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
            border: "1.5px dashed #cbd5e1",
            borderRadius: 12,
            background: "rgba(241,245,249,0.5)",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            fontFamily: "'IBM Plex Sans', -apple-system, sans-serif",
          }}
        >
          <div
            style={{
              background: "rgba(15,118,110,0.08)",
              borderBottom: "1px solid rgba(15,118,110,0.15)",
              padding: "6px 12px",
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                color: "#0f766e",
                fontFamily: "monospace",
              }}
            >
              {shape.props.code}
            </span>
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: "#334155",
              }}
            >
              {shape.props.name}
            </span>
          </div>
        </div>
      </HTMLContainer>
    );
  }

  indicator(shape: WbsGroupShape) {
    return (
      <rect
        width={shape.props.w}
        height={shape.props.h}
        rx={12}
        strokeDasharray="6 3"
      />
    );
  }
}
