"use client";

import { useMemo, useState } from "react";

import {
  computeCpm,
  type CpmActivityInput,
  type CpmDependencyInput,
  type InstantiatedActivity,
  type InstantiatedDependency,
} from "@schedulepro/domain";

/**
 * Spreadsheet-style editor for the Build-from-Scratch wizard.
 *
 *   Left columns (editable): Code · Name · WBS · Duration · Type ·
 *     Predecessors (comma-separated codes)
 *   Right columns (computed): ES · EF · LS · LF · TF · FF · Critical
 *
 * State model:
 *   - Activities + Dependencies are mirrored in component state
 *     so the user can add / delete / edit before commit.
 *   - CPM (forward + backward + floats) is recomputed via
 *     `computeCpm` on every change. The function is fast enough
 *     for 200+ activities; we don't memoise heavily.
 *   - Predecessors are edited as a comma-separated text field of
 *     activity codes (FS+0 default). Advanced users can switch to
 *     structured editing later — for now this matches how most
 *     planners think about predecessors anyway.
 *
 * The editor doesn't push changes back to the parent until the
 * user clicks "Apply edits" — that lifts the current activities +
 * dependencies up so the wizard can pass them to the API on
 * commit. This avoids cascading re-renders of the Mermaid pane on
 * every keystroke.
 */

export interface ActivityEditorProps {
  initialActivities: InstantiatedActivity[];
  initialDependencies: InstantiatedDependency[];
  onApply: (
    activities: InstantiatedActivity[],
    dependencies: InstantiatedDependency[]
  ) => void;
}

interface Row extends InstantiatedActivity {
  // Comma-separated predecessor codes for inline editing. Computed
  // from the dependency list; written back when the user edits.
  predecessorsText: string;
}

function depsToPredText(
  code: string,
  deps: InstantiatedDependency[]
): string {
  return deps
    .filter((d) => d.successorCode === code)
    .map((d) => {
      const lag = d.lagDays === 0 ? "" : `${d.lagDays >= 0 ? "+" : ""}${d.lagDays}`;
      const type = d.type === "fs" ? "" : `(${d.type.toUpperCase()})`;
      return `${d.predecessorCode}${type}${lag}`;
    })
    .join(", ");
}

const PRED_RE = /^([A-Za-z0-9_-]+)(?:\(([A-Z]{2})\))?([+-]\d+)?$/;

function predTextToDeps(
  successorCode: string,
  text: string
): InstantiatedDependency[] {
  if (!text.trim()) return [];
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((token) => {
      const m = token.match(PRED_RE);
      if (!m) return null;
      const [, code, type, lag] = m;
      return {
        predecessorCode: code,
        successorCode,
        type: (type?.toLowerCase() ?? "fs") as "fs" | "ss" | "ff" | "sf",
        lagDays: lag ? parseInt(lag, 10) : 0,
      };
    })
    .filter((d): d is InstantiatedDependency => d !== null);
}

function rowsFromState(
  activities: InstantiatedActivity[],
  dependencies: InstantiatedDependency[]
): Row[] {
  return activities.map((a) => ({
    ...a,
    predecessorsText: depsToPredText(a.code, dependencies),
  }));
}

export function ActivityEditor({
  initialActivities,
  initialDependencies,
  onApply,
}: ActivityEditorProps) {
  const [rows, setRows] = useState<Row[]>(() =>
    rowsFromState(initialActivities, initialDependencies)
  );
  const [extraDeps, setExtraDeps] = useState<InstantiatedDependency[]>(() =>
    // Cross-package deps that don't belong to any one row's
    // predecessor list — rare, but we keep them around so they
    // aren't lost.
    initialDependencies.filter(
      (d) => !initialActivities.some((a) => a.code === d.successorCode)
    )
  );
  const [filter, setFilter] = useState("");

  const dependencies = useMemo<InstantiatedDependency[]>(() => {
    const out: InstantiatedDependency[] = [];
    for (const r of rows) {
      out.push(...predTextToDeps(r.code, r.predecessorsText));
    }
    out.push(...extraDeps);
    return out;
  }, [rows, extraDeps]);

  const cpm = useMemo(() => {
    const activities: CpmActivityInput[] = rows.map((r) => ({
      code: r.code,
      duration: r.duration,
      constraintType: r.constraintType,
    }));
    const cpmDeps: CpmDependencyInput[] = dependencies.map((d) => ({
      predecessorCode: d.predecessorCode,
      successorCode: d.successorCode,
      type: d.type,
      lagDays: d.lagDays,
    }));
    return computeCpm(activities, cpmDeps);
  }, [rows, dependencies]);

  const filteredRows = useMemo(() => {
    if (!filter.trim()) return rows;
    const q = filter.toLowerCase();
    return rows.filter(
      (r) =>
        r.code.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        r.wbsCode.toLowerCase().includes(q)
    );
  }, [rows, filter]);

  function patchRow(code: string, patch: Partial<Row>) {
    setRows((prev) => prev.map((r) => (r.code === code ? { ...r, ...patch } : r)));
  }

  function deleteRow(code: string) {
    setRows((prev) => prev.filter((r) => r.code !== code));
    // Also strip references to this code from other rows' pred lists.
    setRows((prev) =>
      prev.map((r) => ({
        ...r,
        predecessorsText: depsToPredText(
          r.code,
          predTextToDeps(r.code, r.predecessorsText).filter(
            (d) => d.predecessorCode !== code
          )
        ),
      }))
    );
    setExtraDeps((prev) =>
      prev.filter((d) => d.predecessorCode !== code && d.successorCode !== code)
    );
  }

  function addRow() {
    // Generate a unique code: ACT-NNN starting after the highest
    // existing ACT-* code (or 1).
    let n = 1;
    const taken = new Set(rows.map((r) => r.code));
    while (taken.has(`ACT-${String(n).padStart(3, "0")}`)) n += 1;
    const code = `ACT-${String(n).padStart(3, "0")}`;
    const wbsCode = rows[0]?.wbsCode ?? "ACT";
    setRows((prev) => [
      ...prev,
      {
        code,
        wbsCode,
        name: "New activity",
        duration: 5,
        activityType: "task",
        responsibility: "contractor",
        predecessorsText: "",
      },
    ]);
  }

  function apply() {
    const activitiesOut: InstantiatedActivity[] = rows.map((r) => ({
      code: r.code,
      wbsCode: r.wbsCode,
      name: r.name,
      duration: r.duration,
      activityType: r.activityType,
      responsibility: r.responsibility,
      constraintType: r.constraintType,
      constraintDate: r.constraintDate,
      description: r.description,
    }));
    onApply(activitiesOut, dependencies);
  }

  const projectFinishCell = `${cpm.projectFinish}d`;

  return (
    <div style={editorRoot}>
      <div style={toolbarStyle}>
        <input
          type="search"
          placeholder="Filter by code, name, WBS…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          style={filterInputStyle}
        />
        <span style={metaStyle}>
          {rows.length} activities · {dependencies.length} deps · finish{" "}
          {projectFinishCell}
          {cpm.cyclic && (
            <strong style={{ color: "#dc2626", marginLeft: 8 }}>
              ⚠ Cycle detected
            </strong>
          )}
        </span>
        <button type="button" onClick={addRow} style={addBtnStyle}>
          + Add Activity
        </button>
        <button type="button" onClick={apply} style={applyBtnStyle}>
          Apply edits to preview
        </button>
      </div>

      <div style={tableScrollStyle}>
        <table style={tableStyle}>
          <thead>
            <tr style={theadRowStyle}>
              <th style={thStyle}>Code</th>
              <th style={thStyle}>Name</th>
              <th style={thStyle}>WBS</th>
              <th style={thStyle}>Dur</th>
              <th style={thStyle}>Type</th>
              <th style={thStyle}>Predecessors</th>
              <th style={thNumStyle}>ES</th>
              <th style={thNumStyle}>EF</th>
              <th style={thNumStyle}>LS</th>
              <th style={thNumStyle}>LF</th>
              <th style={thNumStyle}>TF</th>
              <th style={thNumStyle}>FF</th>
              <th style={thStyle}>Crit</th>
              <th style={thStyle}></th>
            </tr>
          </thead>
          <tbody>
            {filteredRows.map((r) => {
              const c = cpm.activities.get(r.code);
              const critical = c?.isCritical ?? false;
              return (
                <tr
                  key={r.code}
                  style={{
                    ...trStyle,
                    background: critical ? "#fef2f2" : undefined,
                  }}
                >
                  <td style={tdCodeStyle}>{r.code}</td>
                  <td style={tdStyle}>
                    <input
                      type="text"
                      value={r.name}
                      onChange={(e) => patchRow(r.code, { name: e.target.value })}
                      style={inputStyle}
                    />
                  </td>
                  <td style={tdStyle}>
                    <input
                      type="text"
                      value={r.wbsCode}
                      onChange={(e) =>
                        patchRow(r.code, { wbsCode: e.target.value })
                      }
                      style={{ ...inputStyle, width: 80 }}
                    />
                  </td>
                  <td style={tdNumStyle}>
                    <input
                      type="number"
                      min={0}
                      value={r.duration}
                      onChange={(e) =>
                        patchRow(r.code, {
                          duration: Math.max(
                            0,
                            parseInt(e.target.value, 10) || 0
                          ),
                        })
                      }
                      style={{ ...inputStyle, width: 60, textAlign: "right" }}
                    />
                  </td>
                  <td style={tdStyle}>
                    <select
                      value={r.activityType}
                      onChange={(e) =>
                        patchRow(r.code, {
                          activityType: e.target
                            .value as Row["activityType"],
                        })
                      }
                      style={{ ...inputStyle, width: 110 }}
                    >
                      <option value="task">Task</option>
                      <option value="milestone">Milestone</option>
                      <option value="loe">LOE</option>
                      <option value="summary">Summary</option>
                    </select>
                  </td>
                  <td style={tdStyle}>
                    <input
                      type="text"
                      value={r.predecessorsText}
                      onChange={(e) =>
                        patchRow(r.code, {
                          predecessorsText: e.target.value,
                        })
                      }
                      placeholder="e.g. ENG-01, PRO-02(SS)+5"
                      style={{ ...inputStyle, width: 220 }}
                      spellCheck={false}
                    />
                  </td>
                  <td style={tdNumStyle}>{c?.earlyStart ?? "—"}</td>
                  <td style={tdNumStyle}>{c?.earlyFinish ?? "—"}</td>
                  <td style={tdNumStyle}>{c?.lateStart ?? "—"}</td>
                  <td style={tdNumStyle}>{c?.lateFinish ?? "—"}</td>
                  <td
                    style={{
                      ...tdNumStyle,
                      color: critical ? "#dc2626" : undefined,
                      fontWeight: critical ? 700 : 400,
                    }}
                  >
                    {c?.totalFloat ?? "—"}
                  </td>
                  <td style={tdNumStyle}>{c?.freeFloat ?? "—"}</td>
                  <td style={tdStyle}>
                    {critical ? (
                      <span style={critPillStyle}>CP</span>
                    ) : (
                      <span style={{ color: "#94a3b8" }}>—</span>
                    )}
                  </td>
                  <td style={tdStyle}>
                    <button
                      type="button"
                      onClick={() => deleteRow(r.code)}
                      style={deleteBtnStyle}
                      title="Delete activity"
                    >
                      ×
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <p style={legendStyle}>
        <strong>Predecessor syntax:</strong> comma-separated codes.{" "}
        <code>ENG-01</code> = FS+0, <code>ENG-01+5</code> = FS+5,{" "}
        <code>ENG-01(SS)</code> = SS+0, <code>ENG-01(FF)+3</code> = FF+3.
        ES/EF/LS/LF are working-day offsets from project start.
      </p>
    </div>
  );
}

// ── Styles ──────────────────────────────────────────────────

const editorRoot: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 12,
  width: "100%",
};

const toolbarStyle: React.CSSProperties = {
  display: "flex",
  gap: 12,
  alignItems: "center",
  flexWrap: "wrap",
};

const filterInputStyle: React.CSSProperties = {
  flex: "1 1 200px",
  padding: "8px 10px",
  borderRadius: 6,
  border: "1px solid #cbd5e1",
  fontSize: "0.85rem",
};

const metaStyle: React.CSSProperties = {
  fontSize: "0.8rem",
  color: "#475569",
};

const addBtnStyle: React.CSSProperties = {
  padding: "8px 14px",
  borderRadius: 6,
  background: "#fff",
  color: "#0f172a",
  border: "1px solid #cbd5e1",
  cursor: "pointer",
  fontWeight: 600,
  fontSize: "0.85rem",
};

const applyBtnStyle: React.CSSProperties = {
  padding: "8px 14px",
  borderRadius: 6,
  background: "#0f766e",
  color: "#fff",
  border: "none",
  cursor: "pointer",
  fontWeight: 600,
  fontSize: "0.85rem",
};

const tableScrollStyle: React.CSSProperties = {
  maxHeight: "calc(100vh - 320px)",
  overflow: "auto",
  borderRadius: 8,
  border: "1px solid #e2e8f0",
  background: "#fff",
};

const tableStyle: React.CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: "0.8rem",
};

const theadRowStyle: React.CSSProperties = {
  position: "sticky",
  top: 0,
  background: "#f8fafc",
  zIndex: 1,
};

const thStyle: React.CSSProperties = {
  padding: "8px 6px",
  textAlign: "left",
  fontWeight: 700,
  color: "#475569",
  borderBottom: "1px solid #e2e8f0",
  fontSize: "0.7rem",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
};

const thNumStyle: React.CSSProperties = {
  ...thStyle,
  textAlign: "right",
};

const trStyle: React.CSSProperties = {
  borderBottom: "1px solid #f1f5f9",
};

const tdStyle: React.CSSProperties = {
  padding: "4px 6px",
  verticalAlign: "middle",
};

const tdCodeStyle: React.CSSProperties = {
  ...tdStyle,
  fontFamily: "ui-monospace, SF Mono, monospace",
  fontWeight: 700,
  color: "#0f172a",
  whiteSpace: "nowrap",
};

const tdNumStyle: React.CSSProperties = {
  ...tdStyle,
  textAlign: "right",
  fontFamily: "ui-monospace, SF Mono, monospace",
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "4px 6px",
  borderRadius: 4,
  border: "1px solid transparent",
  fontSize: "0.8rem",
  background: "transparent",
};

const critPillStyle: React.CSSProperties = {
  display: "inline-block",
  padding: "2px 6px",
  borderRadius: 10,
  background: "#dc2626",
  color: "#fff",
  fontSize: "0.65rem",
  fontWeight: 700,
};

const deleteBtnStyle: React.CSSProperties = {
  background: "transparent",
  border: "none",
  cursor: "pointer",
  fontSize: "1.1rem",
  color: "#94a3b8",
  padding: "0 4px",
};

const legendStyle: React.CSSProperties = {
  fontSize: "0.75rem",
  color: "#64748b",
  margin: 0,
  lineHeight: 1.5,
};
