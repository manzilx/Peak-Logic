"use client";

import { useEffect, useMemo, useState } from "react";

import type {
  InstantiatedActivity,
  InstantiatedDependency,
} from "@schedulepro/domain";

import type { FlowActivityCpm } from "../build-from-template/activity-flow";
import { validateNewDependency } from "../../lib/schedule-editor/graph-mutations";

/**
 * NodeInspector — shared per-activity edit panel for Build Studio and
 * Generator Studio. Opens when a graph node is clicked; floats over
 * the right edge of the graph pane.
 *
 * Design rules (reliability-first):
 *   - FULLY CONTROLLED: every render derives its fields from the
 *     activities/dependencies props, so concurrent copilot applies and
 *     table edits are always reflected — no staleness by construction.
 *     Only the focused text field keeps a local draft (committed on
 *     blur/Enter).
 *   - Edits flow UP through onChange(activities, dependencies) — the
 *     studio treats them as external changes (revision bump) exactly
 *     like refine applies, so the table remount + CPM debounce +
 *     quality recompute + draft save all fire on the same path.
 *   - Dependency adds are validated with validateNewDependency and
 *     REJECTED inline (message under the row) — never silently
 *     repaired.
 */

export interface NodeInspectorProps {
  code: string;
  activities: InstantiatedActivity[];
  dependencies: InstantiatedDependency[];
  cpm?: FlowActivityCpm | null;
  /** Default date for a newly-selected date-anchored constraint. */
  startDate: string;
  activityTypeOptions?: InstantiatedActivity["activityType"][];
  onChange: (
    activities: InstantiatedActivity[],
    dependencies: InstantiatedDependency[]
  ) => void;
  onClose: () => void;
  /** Generator Studio: drop the code into the refine chat. */
  onInsertIntoChat?: (code: string) => void;
  /** Build Studio: open the table drawer and flash this row. */
  onShowInTable?: (code: string) => void;
}

const DATE_ANCHORED = new Set(["snet", "snlt", "fnet", "fnlt", "mso", "mfo"]);
const DEP_TYPES = ["fs", "ss", "ff", "sf"] as const;
const DEFAULT_TYPES: InstantiatedActivity["activityType"][] = [
  "task",
  "milestone",
  "loe",
  "summary",
];

export function NodeInspector({
  code,
  activities,
  dependencies,
  cpm,
  startDate,
  activityTypeOptions,
  onChange,
  onClose,
  onInsertIntoChat,
  onShowInTable,
}: NodeInspectorProps) {
  const activity = useMemo(
    () => activities.find((a) => a.code === code) ?? null,
    [activities, code]
  );

  // Dedupe by pred→succ pair before rendering — the underlying data
  // can legitimately contain a literal duplicate (e.g. a template's
  // explicit chain link coinciding with another rule), same as
  // ActivityFlow's graph edges. Without this, two rows would render
  // with an identical key and one edit/remove action would ambiguously
  // affect an indistinguishable pair.
  const predecessors = useMemo(() => {
    const seen = new Set<string>();
    return dependencies.filter((d) => {
      if (d.successorCode !== code) return false;
      const key = `${d.predecessorCode}->${d.successorCode}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [dependencies, code]);
  const successors = useMemo(() => {
    const seen = new Set<string>();
    return dependencies.filter((d) => {
      if (d.predecessorCode !== code) return false;
      const key = `${d.predecessorCode}->${d.successorCode}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [dependencies, code]);
  const otherCodes = useMemo(
    () => activities.map((a) => a.code).filter((c) => c !== code).sort(),
    [activities, code]
  );

  const [depError, setDepError] = useState<string | null>(null);
  // Clear a stale rejection whenever the selection or schedule moves on.
  useEffect(() => setDepError(null), [code, dependencies]);

  if (!activity) {
    return (
      <div style={panelStyle}>
        <div style={headerStyle}>
          <strong>{code}</strong>
          <button type="button" onClick={onClose} style={closeBtnStyle}>
            ×
          </button>
        </div>
        <p style={{ color: "#64748b", fontSize: "0.78rem" }}>
          This activity no longer exists (removed by an edit or the
          copilot).
        </p>
      </div>
    );
  }

  /** Patch this activity and lift the whole schedule up. */
  const patchActivity = (patch: Partial<InstantiatedActivity>) => {
    onChange(
      activities.map((a) => (a.code === code ? { ...a, ...patch } : a)),
      dependencies
    );
  };

  const patchDependency = (
    dep: InstantiatedDependency,
    patch: Partial<InstantiatedDependency>
  ) => {
    onChange(
      activities,
      dependencies.map((d) =>
        d.predecessorCode === dep.predecessorCode &&
        d.successorCode === dep.successorCode
          ? { ...d, ...patch }
          : d
      )
    );
  };

  const removeDependency = (dep: InstantiatedDependency) => {
    onChange(
      activities,
      dependencies.filter(
        (d) =>
          !(
            d.predecessorCode === dep.predecessorCode &&
            d.successorCode === dep.successorCode
          )
      )
    );
  };

  const addDependency = (predecessorCode: string, successorCode: string) => {
    const err = validateNewDependency(
      dependencies,
      predecessorCode,
      successorCode
    );
    if (err) {
      setDepError(err);
      return;
    }
    setDepError(null);
    onChange(activities, [
      ...dependencies,
      { predecessorCode, successorCode, type: "fs", lagDays: 0 },
    ]);
  };

  const isDateAnchored = DATE_ANCHORED.has(activity.constraintType ?? "");
  const constraintInvalid = isDateAnchored && !activity.constraintDate;

  return (
    <div style={panelStyle}>
      <div style={headerStyle}>
        <strong style={{ fontFamily: "ui-monospace, monospace" }}>
          {activity.code}
        </strong>
        {cpm?.isCritical && <span style={critPillStyle}>CP</span>}
        <button type="button" onClick={onClose} style={closeBtnStyle}>
          ×
        </button>
      </div>

      <div style={bodyStyle}>
        {/* ── Editable fields ── */}
        <label style={fieldStyle}>
          Name
          <DraftInput
            value={activity.name}
            onCommit={(v) => v.trim() && patchActivity({ name: v.trim() })}
          />
        </label>

        <div style={rowStyle}>
          <label style={{ ...fieldStyle, flex: 1 }}>
            Duration (d)
            <DraftInput
              value={String(activity.duration)}
              type="number"
              onCommit={(v) =>
                patchActivity({
                  duration: Math.max(0, parseInt(v, 10) || 0),
                })
              }
            />
          </label>
          <label style={{ ...fieldStyle, flex: 1 }}>
            Type
            <select
              value={activity.activityType}
              onChange={(e) =>
                patchActivity({
                  activityType: e.target
                    .value as InstantiatedActivity["activityType"],
                })
              }
              style={inputStyle}
            >
              {(activityTypeOptions ?? DEFAULT_TYPES).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div style={rowStyle}>
          <label style={{ ...fieldStyle, flex: 1 }}>
            WBS
            <DraftInput
              value={activity.wbsCode}
              onCommit={(v) => v.trim() && patchActivity({ wbsCode: v.trim() })}
            />
          </label>
          <label style={{ ...fieldStyle, flex: 1 }}>
            Responsibility
            <select
              value={activity.responsibility}
              onChange={(e) =>
                patchActivity({
                  responsibility: e.target
                    .value as InstantiatedActivity["responsibility"],
                })
              }
              style={inputStyle}
            >
              <option value="contractor">Contractor</option>
              <option value="employer">Employer</option>
              <option value="neutral">Neutral</option>
              <option value="by_others">By others</option>
            </select>
          </label>
        </div>

        <div style={rowStyle}>
          <label style={{ ...fieldStyle, flex: 1 }}>
            Constraint
            <select
              value={activity.constraintType ?? ""}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "") {
                  patchActivity({
                    constraintType: undefined,
                    constraintDate: undefined,
                  });
                } else {
                  patchActivity({
                    constraintType:
                      v as InstantiatedActivity["constraintType"],
                    constraintDate:
                      DATE_ANCHORED.has(v) && !activity.constraintDate
                        ? startDate
                        : activity.constraintDate,
                  });
                }
              }}
              style={inputStyle}
              title="Hard date constraints block TIA propagation — prefer logic links"
            >
              <option value="">—</option>
              {["asap", "alap", "snet", "snlt", "fnet", "fnlt", "mso", "mfo"].map(
                (t) => (
                  <option key={t} value={t}>
                    {t.toUpperCase()}
                  </option>
                )
              )}
            </select>
          </label>
          <label style={{ ...fieldStyle, flex: 1 }}>
            Date
            <input
              type="date"
              value={activity.constraintDate ?? ""}
              disabled={!isDateAnchored}
              onChange={(e) =>
                patchActivity({ constraintDate: e.target.value || undefined })
              }
              style={{
                ...inputStyle,
                opacity: isDateAnchored ? 1 : 0.4,
                ...(constraintInvalid ? invalidStyle : {}),
              }}
            />
          </label>
        </div>

        <label style={fieldStyle}>
          Description
          <DraftInput
            value={activity.description ?? ""}
            onCommit={(v) => patchActivity({ description: v || undefined })}
          />
        </label>

        {/* ── Computed CPM ── */}
        <div style={cpmBoxStyle}>
          <div style={cpmGridStyle}>
            <CpmCell label="ES" value={cpm?.earlyStart} />
            <CpmCell label="EF" value={cpm?.earlyFinish} />
            <CpmCell label="LS" value={cpm?.lateStart} />
            <CpmCell label="LF" value={cpm?.lateFinish} />
            <CpmCell
              label="TF"
              value={cpm != null ? String(cpm.totalFloat) : null}
              critical={cpm?.isCritical}
            />
            <CpmCell
              label="FF"
              value={cpm != null ? String(cpm.freeFloat) : null}
            />
          </div>
          <p style={cpmNoteStyle}>
            Float is computed by the CPM engine — change logic or durations
            to affect it.
          </p>
        </div>

        {/* ── Dependencies ── */}
        <DependencyList
          title={`Predecessors (${predecessors.length})`}
          deps={predecessors}
          counterpart={(d) => d.predecessorCode}
          onPatch={patchDependency}
          onRemove={removeDependency}
          addLabel="+ predecessor"
          addOptions={otherCodes}
          onAdd={(other) => addDependency(other, code)}
        />
        <DependencyList
          title={`Successors (${successors.length})`}
          deps={successors}
          counterpart={(d) => d.successorCode}
          onPatch={patchDependency}
          onRemove={removeDependency}
          addLabel="+ successor"
          addOptions={otherCodes}
          onAdd={(other) => addDependency(code, other)}
        />
        {depError && <p style={depErrorStyle}>{depError}</p>}

        {/* ── Studio-specific actions ── */}
        <div style={actionsRowStyle}>
          {onShowInTable && (
            <button
              type="button"
              onClick={() => onShowInTable(code)}
              style={actionBtnStyle}
            >
              ▤ Show in table
            </button>
          )}
          {onInsertIntoChat && (
            <button
              type="button"
              onClick={() => onInsertIntoChat(code)}
              style={actionBtnStyle}
            >
              ✨ Insert into chat
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Text input with a local draft committed on blur/Enter — the panel
 *  is otherwise fully controlled, so committing per keystroke would
 *  remount the table (revision bump) on every character. */
function DraftInput({
  value,
  onCommit,
  type = "text",
}: {
  value: string;
  onCommit: (v: string) => void;
  type?: "text" | "number";
}) {
  const [draft, setDraft] = useState(value);
  // External change (copilot/table) — adopt the new value.
  useEffect(() => setDraft(value), [value]);
  return (
    <input
      type={type}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onCommit(draft)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          (e.target as HTMLInputElement).blur();
        } else if (e.key === "Escape") {
          setDraft(value);
        }
      }}
      style={inputStyle}
    />
  );
}

function DependencyList({
  title,
  deps,
  counterpart,
  onPatch,
  onRemove,
  addLabel,
  addOptions,
  onAdd,
}: {
  title: string;
  deps: InstantiatedDependency[];
  counterpart: (d: InstantiatedDependency) => string;
  onPatch: (
    dep: InstantiatedDependency,
    patch: Partial<InstantiatedDependency>
  ) => void;
  onRemove: (dep: InstantiatedDependency) => void;
  addLabel: string;
  addOptions: string[];
  onAdd: (otherCode: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <div style={depSectionStyle}>
      <div style={depHeaderStyle}>
        <span>{title}</span>
        <button
          type="button"
          onClick={() => setAdding((v) => !v)}
          style={depAddBtnStyle}
        >
          {adding ? "cancel" : addLabel}
        </button>
      </div>
      {adding && (
        <select
          autoFocus
          defaultValue=""
          onChange={(e) => {
            if (e.target.value) {
              onAdd(e.target.value);
              setAdding(false);
            }
          }}
          style={inputStyle}
        >
          <option value="" disabled>
            Pick an activity…
          </option>
          {addOptions.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      )}
      {deps.length === 0 && !adding && (
        <p style={{ ...cpmNoteStyle, margin: 0 }}>None</p>
      )}
      {deps.map((d) => (
        <div key={`${d.predecessorCode}->${d.successorCode}`} style={depRowStyle}>
          <span style={depCodeStyle}>{counterpart(d)}</span>
          <select
            value={d.type}
            onChange={(e) =>
              onPatch(d, { type: e.target.value as InstantiatedDependency["type"] })
            }
            style={{ ...inputStyle, width: 54, padding: "2px 4px" }}
          >
            {DEP_TYPES.map((t) => (
              <option key={t} value={t}>
                {t.toUpperCase()}
              </option>
            ))}
          </select>
          <input
            type="number"
            value={d.lagDays}
            onChange={(e) =>
              onPatch(d, { lagDays: parseInt(e.target.value, 10) || 0 })
            }
            style={{ ...inputStyle, width: 52, padding: "2px 4px" }}
            title="Lag (working days)"
          />
          <button
            type="button"
            onClick={() => onRemove(d)}
            style={depRemoveBtnStyle}
            title="Remove link"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

function CpmCell({
  label,
  value,
  critical,
}: {
  label: string;
  value: string | null | undefined;
  critical?: boolean;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column" }}>
      <span style={{ fontSize: "0.62rem", color: "#94a3b8" }}>{label}</span>
      <span
        style={{
          fontSize: "0.72rem",
          fontWeight: critical ? 700 : 500,
          color: critical ? "#dc2626" : "#0f172a",
        }}
      >
        {value ?? "—"}
      </span>
    </div>
  );
}

// ── Styles ──────────────────────────────────────────────────

const panelStyle: React.CSSProperties = {
  position: "absolute",
  top: 12,
  right: 12,
  bottom: 12,
  width: 300,
  background: "#ffffff",
  border: "1px solid #e2e8f0",
  borderRadius: 10,
  boxShadow: "0 8px 30px rgba(15, 23, 42, 0.12)",
  display: "flex",
  flexDirection: "column",
  zIndex: 20,
  overflow: "hidden",
};

const headerStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "10px 12px",
  borderBottom: "1px solid #e2e8f0",
  background: "#f8fafc",
};

const closeBtnStyle: React.CSSProperties = {
  marginLeft: "auto",
  border: "none",
  background: "none",
  fontSize: "1rem",
  color: "#64748b",
  cursor: "pointer",
  lineHeight: 1,
};

const bodyStyle: React.CSSProperties = {
  padding: 12,
  overflowY: "auto",
  display: "flex",
  flexDirection: "column",
  gap: 10,
};

const fieldStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 3,
  fontSize: "0.68rem",
  fontWeight: 600,
  color: "#475569",
};

const rowStyle: React.CSSProperties = { display: "flex", gap: 8 };

const inputStyle: React.CSSProperties = {
  padding: "5px 8px",
  fontSize: "0.76rem",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  fontWeight: 400,
  color: "#0f172a",
  width: "100%",
  boxSizing: "border-box",
};

const invalidStyle: React.CSSProperties = {
  borderColor: "#dc2626",
  background: "#fef2f2",
};

const critPillStyle: React.CSSProperties = {
  fontSize: "0.6rem",
  fontWeight: 800,
  padding: "2px 6px",
  borderRadius: 5,
  background: "#dc2626",
  color: "#ffffff",
};

const cpmBoxStyle: React.CSSProperties = {
  padding: 8,
  borderRadius: 8,
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
};

const cpmGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(3, 1fr)",
  gap: 6,
};

const cpmNoteStyle: React.CSSProperties = {
  margin: "6px 0 0",
  fontSize: "0.64rem",
  color: "#94a3b8",
};

const depSectionStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
};

const depHeaderStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  fontSize: "0.68rem",
  fontWeight: 700,
  color: "#475569",
};

const depAddBtnStyle: React.CSSProperties = {
  border: "none",
  background: "none",
  color: "#1d4ed8",
  fontSize: "0.68rem",
  fontWeight: 600,
  cursor: "pointer",
};

const depRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 5,
};

const depCodeStyle: React.CSSProperties = {
  flex: 1,
  fontFamily: "ui-monospace, monospace",
  fontSize: "0.72rem",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const depRemoveBtnStyle: React.CSSProperties = {
  border: "none",
  background: "none",
  color: "#dc2626",
  fontSize: "0.85rem",
  cursor: "pointer",
  lineHeight: 1,
};

const depErrorStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "0.7rem",
  color: "#dc2626",
  background: "#fef2f2",
  border: "1px solid #fecaca",
  borderRadius: 6,
  padding: "5px 8px",
};

const actionsRowStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  marginTop: 2,
};

const actionBtnStyle: React.CSSProperties = {
  padding: "5px 10px",
  fontSize: "0.7rem",
  fontWeight: 600,
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#334155",
  cursor: "pointer",
};
