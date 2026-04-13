import {
  ShapeUtil,
  HTMLContainer,
  Rectangle2d,
  T,
} from "tldraw";
import type { TLShape } from "@tldraw/tlschema";

import "./shape-types"; // augments TLGlobalShapePropsMap

// ── Shape props interface ──────────────────────

export interface DependencyArrowShapeProps {
  w: number;
  h: number;
  dbId: string | null;
  depType: "FS" | "SS" | "FF" | "SF";
  lagDays: number;
  predecessorCode: string;
  successorCode: string;
}

export type DependencyArrowShape = Extract<TLShape, { type: "dependency-arrow" }>;

// ── ShapeUtil ──────────────────────────────────

export class DependencyArrowShapeUtil extends ShapeUtil<DependencyArrowShape> {
  static override type = "dependency-arrow" as const;

  static override props = {
    w: T.number,
    h: T.number,
    dbId: T.string.nullable(),
    depType: T.literalEnum("FS", "SS", "FF", "SF"),
    lagDays: T.number,
    predecessorCode: T.string,
    successorCode: T.string,
  };

  getDefaultProps() {
    return {
      w: 52,
      h: 22,
      dbId: null,
      depType: "FS" as const,
      lagDays: 0,
      predecessorCode: "",
      successorCode: "",
    };
  }

  getGeometry(shape: DependencyArrowShape) {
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
    return false;
  }

  override canBind() {
    return false;
  }

  override hideSelectionBoundsFg() {
    return true;
  }

  component(shape: DependencyArrowShape) {
    const label =
      shape.props.lagDays === 0
        ? shape.props.depType
        : `${shape.props.depType}${shape.props.lagDays > 0 ? "+" : ""}${shape.props.lagDays}`;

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
            background: "#f8fafc",
            border: "1px solid #cbd5e1",
            borderRadius: 4,
            padding: "2px 6px",
            fontSize: 9,
            fontWeight: 600,
            color: "#64748b",
            fontFamily: "monospace",
            whiteSpace: "nowrap",
          }}
        >
          {label}
        </div>
      </HTMLContainer>
    );
  }

  indicator(shape: DependencyArrowShape) {
    return (
      <rect
        width={shape.props.w}
        height={shape.props.h}
        rx={4}
      />
    );
  }
}
