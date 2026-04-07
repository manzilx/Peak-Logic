import {
  ShapeUtil,
  HTMLContainer,
  Rectangle2d,
  T,
} from "tldraw";

// ── ShapeUtil ──────────────────────────────────

export class DependencyArrowShapeUtil extends ShapeUtil<any> {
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

  getGeometry(shape: any) {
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

  component(shape: any) {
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

  indicator(shape: any) {
    return (
      <rect
        width={shape.props.w}
        height={shape.props.h}
        rx={4}
      />
    );
  }
}
