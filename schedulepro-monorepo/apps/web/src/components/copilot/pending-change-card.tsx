"use client";

import { useState } from "react";

import type { RepairLogEntry } from "../../lib/schedule-generator/pipeline";
import type {
  ActivityChange,
  DependencyChange,
  ScheduleDiff,
} from "../../lib/schedule-generator/schedule-diff";
import type { GenDependency } from "../../lib/schedule-generator/stage-schemas";

/**
 * PendingChangeCard — the copilot's diff preview. Shows exactly what
 * Apply will produce (the diff is computed from the precomputed
 * apply+repair result, never from the raw ops list) with Apply /
 * Discard as the gate. Nothing touches the schedule until Apply.
 */

interface PendingChangeCardProps {
  summary: string;
  diff: ScheduleDiff;
  skipped: string[];
  warnings: string[];
  repairs: RepairLogEntry[];
  onApply(): void;
  onDiscard(): void;
  busy?: boolean;
}

const MAX_ROWS = 8;

function depLabel(d: GenDependency): string {
  const lag = d.lag !== 0 ? (d.lag > 0 ? `+${d.lag}` : `${d.lag}`) : "";
  return `${d.predecessorCode} → ${d.successorCode} (${d.depType}${lag})`;
}

function fieldDelta(c: ActivityChange): string {
  if (!c.before || !c.after || !c.changedFields) return "";
  return c.changedFields
    .map((f) => {
      const b = f === "duration" ? `${c.before![f]}d` : String(c.before![f]);
      const a = f === "duration" ? `${c.after![f]}d` : String(c.after![f]);
      return `${f} ${b} → ${a}`;
    })
    .join(", ");
}

function ChangeRows<T>({
  items,
  render,
}: {
  items: T[];
  render: (item: T, i: number) => React.ReactNode;
}) {
  const shown = items.slice(0, MAX_ROWS);
  return (
    <>
      {shown.map(render)}
      {items.length > MAX_ROWS && (
        <div style={moreStyle}>…and {items.length - MAX_ROWS} more</div>
      )}
    </>
  );
}

export function PendingChangeCard({
  summary,
  diff,
  skipped,
  warnings,
  repairs,
  onApply,
  onDiscard,
  busy,
}: PendingChangeCardProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  const added = diff.activities.filter((c) => c.kind === "added");
  const modified = diff.activities.filter((c) => c.kind === "modified");
  const removed = diff.activities.filter((c) => c.kind === "removed");
  const depAdded = diff.dependencies.filter((c) => c.kind === "added");
  const depModified = diff.dependencies.filter((c) => c.kind === "modified");
  const depRemoved = diff.dependencies.filter((c) => c.kind === "removed");

  const chips: string[] = [];
  if (diff.counts.actAdded) chips.push(`+${diff.counts.actAdded} activities`);
  if (diff.counts.actModified) chips.push(`~${diff.counts.actModified} modified`);
  if (diff.counts.actRemoved) chips.push(`−${diff.counts.actRemoved} removed`);
  if (diff.counts.depAdded) chips.push(`+${diff.counts.depAdded} links`);
  if (diff.counts.depModified) chips.push(`~${diff.counts.depModified} links`);
  if (diff.counts.depRemoved) chips.push(`−${diff.counts.depRemoved} links`);
  if (diff.wbsAdded.length) chips.push(`+${diff.wbsAdded.length} WBS`);

  const notes = skipped.length + warnings.length + repairs.length;

  return (
    <div style={cardStyle}>
      <div style={summaryStyle}>{summary}</div>

      {diff.isEmpty ? (
        <div style={emptyStyle}>
          No effective changes — everything the model proposed was already
          true or referenced missing codes.
        </div>
      ) : (
        <>
          <div style={chipRowStyle}>
            {chips.map((c) => (
              <span key={c} style={chipStyle}>
                {c}
              </span>
            ))}
          </div>

          <div style={listStyle}>
            <ChangeRows
              items={added}
              render={(c: ActivityChange) => (
                <div key={`a-${c.code}`} style={addedRowStyle}>
                  + {c.code} · {c.after?.name} ({c.after?.duration}d)
                </div>
              )}
            />
            <ChangeRows
              items={modified}
              render={(c: ActivityChange) => (
                <div key={`m-${c.code}`} style={modifiedRowStyle}>
                  ~ {c.code}: {fieldDelta(c)}
                </div>
              )}
            />
            <ChangeRows
              items={removed}
              render={(c: ActivityChange) => (
                <div key={`r-${c.code}`} style={removedRowStyle}>
                  − {c.code} · {c.before?.name}
                </div>
              )}
            />
            <ChangeRows
              items={depAdded}
              render={(c: DependencyChange) => (
                <div key={`da-${c.key}`} style={addedRowStyle}>
                  + link {c.after ? depLabel(c.after) : c.key}
                </div>
              )}
            />
            <ChangeRows
              items={depModified}
              render={(c: DependencyChange) => (
                <div key={`dm-${c.key}`} style={modifiedRowStyle}>
                  ~ link {c.after ? depLabel(c.after) : c.key}
                  {c.before ? ` (was ${c.before.depType}${c.before.lag !== 0 ? (c.before.lag > 0 ? `+${c.before.lag}` : c.before.lag) : ""})` : ""}
                </div>
              )}
            />
            <ChangeRows
              items={depRemoved}
              render={(c: DependencyChange) => (
                <div key={`dr-${c.key}`} style={removedRowStyle}>
                  − link {c.before ? depLabel(c.before) : c.key}
                </div>
              )}
            />
          </div>
        </>
      )}

      {notes > 0 && (
        <button
          type="button"
          onClick={() => setDetailsOpen((o) => !o)}
          style={detailsToggleStyle}
        >
          {detailsOpen ? "▾" : "▸"} {skipped.length} skipped ·{" "}
          {warnings.length} warnings · {repairs.length} auto-repairs
        </button>
      )}
      {detailsOpen && notes > 0 && (
        <div style={detailsStyle}>
          {skipped.map((s, i) => (
            <div key={`s-${i}`}>· skipped: {s}</div>
          ))}
          {warnings.map((w, i) => (
            <div key={`w-${i}`}>· warning: {w}</div>
          ))}
          {repairs.map((r, i) => (
            <div key={`rp-${i}`}>· repair: {r.detail}</div>
          ))}
        </div>
      )}

      <div style={btnRowStyle}>
        <button
          type="button"
          onClick={onApply}
          disabled={busy || diff.isEmpty}
          style={applyBtnStyle}
        >
          Apply
        </button>
        <button
          type="button"
          onClick={onDiscard}
          disabled={busy}
          style={discardBtnStyle}
        >
          Discard
        </button>
      </div>
    </div>
  );
}

// ── Styles ─────────────────────────────────────────────────

const cardStyle: React.CSSProperties = {
  alignSelf: "stretch",
  background: "#ffffff",
  border: "1px solid #bfdbfe",
  borderRadius: 10,
  padding: 10,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  boxShadow: "0 1px 3px rgba(15,23,42,0.08)",
};

const summaryStyle: React.CSSProperties = {
  fontSize: "0.8rem",
  fontWeight: 600,
  color: "#0f172a",
  lineHeight: 1.4,
};

const emptyStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  color: "#64748b",
  lineHeight: 1.4,
};

const chipRowStyle: React.CSSProperties = {
  display: "flex",
  gap: 6,
  flexWrap: "wrap",
};

const chipStyle: React.CSSProperties = {
  fontSize: "0.68rem",
  fontWeight: 700,
  padding: "2px 8px",
  borderRadius: 10,
  background: "#eff6ff",
  color: "#1d4ed8",
};

const listStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 3,
  maxHeight: 220,
  overflow: "auto",
};

const rowBase: React.CSSProperties = {
  fontSize: "0.72rem",
  fontFamily: "ui-monospace, SF Mono, monospace",
  lineHeight: 1.45,
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

const addedRowStyle: React.CSSProperties = {
  ...rowBase,
  color: "#059669",
};

const modifiedRowStyle: React.CSSProperties = {
  ...rowBase,
  color: "#b45309",
};

const removedRowStyle: React.CSSProperties = {
  ...rowBase,
  color: "#dc2626",
  textDecoration: "line-through",
};

const moreStyle: React.CSSProperties = {
  ...rowBase,
  color: "#64748b",
};

const detailsToggleStyle: React.CSSProperties = {
  alignSelf: "flex-start",
  border: "none",
  background: "transparent",
  fontSize: "0.7rem",
  color: "#64748b",
  cursor: "pointer",
  padding: 0,
};

const detailsStyle: React.CSSProperties = {
  fontSize: "0.7rem",
  color: "#64748b",
  lineHeight: 1.5,
  maxHeight: 120,
  overflow: "auto",
};

const btnRowStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
};

const applyBtnStyle: React.CSSProperties = {
  flex: 1,
  padding: "7px 12px",
  background: "#2563eb",
  color: "#fff",
  border: "none",
  borderRadius: 6,
  fontWeight: 700,
  fontSize: "0.78rem",
  cursor: "pointer",
};

const discardBtnStyle: React.CSSProperties = {
  padding: "7px 12px",
  background: "#f8fafc",
  color: "#475569",
  border: "1px solid #cbd5e1",
  borderRadius: 6,
  fontWeight: 600,
  fontSize: "0.78rem",
  cursor: "pointer",
};
