"use client";

import type { InstantiatedDependency } from "@schedulepro/domain";

/**
 * EdgePopover — small type/lag/delete editor shown next to a clicked
 * dependency edge in the graph. Dumb component: the graph owns the
 * position and open/close state; the studio owns the mutation.
 */

export interface EdgePopoverProps {
  predecessorCode: string;
  successorCode: string;
  type: InstantiatedDependency["type"];
  lagDays: number;
  /** Position relative to the graph container. */
  x: number;
  y: number;
  onChange: (patch: { type?: InstantiatedDependency["type"]; lagDays?: number }) => void;
  onDelete: () => void;
  onClose: () => void;
}

const DEP_TYPES = ["fs", "ss", "ff", "sf"] as const;

export function EdgePopover({
  predecessorCode,
  successorCode,
  type,
  lagDays,
  x,
  y,
  onChange,
  onDelete,
  onClose,
}: EdgePopoverProps) {
  return (
    <div
      style={{ ...popoverStyle, left: x, top: y }}
      // Keep pane-click close handlers from firing for clicks inside.
      onClick={(e) => e.stopPropagation()}
    >
      <div style={titleStyle}>
        <span style={codesStyle}>
          {predecessorCode} → {successorCode}
        </span>
        <button type="button" onClick={onClose} style={closeBtnStyle}>
          ×
        </button>
      </div>
      <div style={rowStyle}>
        <select
          value={type}
          onChange={(e) =>
            onChange({ type: e.target.value as InstantiatedDependency["type"] })
          }
          style={inputStyle}
        >
          {DEP_TYPES.map((t) => (
            <option key={t} value={t}>
              {t.toUpperCase()}
            </option>
          ))}
        </select>
        <input
          type="number"
          value={lagDays}
          onChange={(e) => onChange({ lagDays: parseInt(e.target.value, 10) || 0 })}
          style={{ ...inputStyle, width: 64 }}
          title="Lag (working days)"
        />
        <button
          type="button"
          onClick={onDelete}
          style={deleteBtnStyle}
          title="Delete this dependency"
        >
          Delete
        </button>
      </div>
    </div>
  );
}

const popoverStyle: React.CSSProperties = {
  position: "absolute",
  zIndex: 30,
  background: "#ffffff",
  border: "1px solid #e2e8f0",
  borderRadius: 8,
  boxShadow: "0 6px 20px rgba(15, 23, 42, 0.16)",
  padding: 8,
  display: "flex",
  flexDirection: "column",
  gap: 6,
  minWidth: 200,
};

const titleStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
};

const codesStyle: React.CSSProperties = {
  fontFamily: "ui-monospace, monospace",
  fontSize: "0.7rem",
  fontWeight: 700,
  color: "#0f172a",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const closeBtnStyle: React.CSSProperties = {
  marginLeft: "auto",
  border: "none",
  background: "none",
  fontSize: "0.95rem",
  color: "#64748b",
  cursor: "pointer",
  lineHeight: 1,
};

const rowStyle: React.CSSProperties = {
  display: "flex",
  gap: 6,
  alignItems: "center",
};

const inputStyle: React.CSSProperties = {
  padding: "4px 6px",
  fontSize: "0.74rem",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  color: "#0f172a",
};

const deleteBtnStyle: React.CSSProperties = {
  marginLeft: "auto",
  padding: "4px 10px",
  fontSize: "0.7rem",
  fontWeight: 600,
  borderRadius: 6,
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#dc2626",
  cursor: "pointer",
};
