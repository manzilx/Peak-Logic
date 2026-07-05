"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import type { ApiClient } from "@schedulepro/sdk";
import type { RunInlineCpmRequest } from "@schedulepro/contracts";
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
 * Engine integration:
 *   - On every edit (debounced 300ms) we POST the current
 *     activities + dependencies to the Python engine's stateless
 *     `/cpm/run-inline` endpoint and render its result. This is
 *     the SAME engine that runs at commit time, so what the user
 *     sees is exactly what gets persisted.
 *   - Stale requests are aborted via AbortController so out-of-
 *     order responses can't overwrite newer ones.
 *   - If the engine is unreachable (offline / cold start) we fall
 *     back to a local JS pass and show a "engine offline" badge.
 *
 * State model:
 *   - Activities + Dependencies live in component state so the
 *     user can add / delete / edit before commit.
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
  /** Live CPM goes through the API → Python engine. */
  apiClient: ApiClient;
  /** Project start date — used as the engine's anchor for ES/EF. */
  startDate: string;
  /**
   * Fired after every successful engine CPM call. The wizard uses
   * this to render rich activity cards in the right-pane network
   * diagram (React Flow) — ES/EF dates, critical-path styling,
   * float — all driven from the same engine result the editor
   * displays.
   */
  onCpmUpdate?: (
    criticalCodes: Set<string>,
    cpmByCode: Map<string, DisplayCpm>,
    source: "engine" | "fallback",
    /** Project finish date (ISO) from the engine; null when offline
     *  or empty, since the JS fallback has no calendar date. */
    projectFinish: string | null
  ) => void;
  /**
   * When set, the editor becomes a pure CPM CONSUMER: it skips its
   * own /cpm/run-inline effect entirely and renders these values.
   * Generator Studio uses this — it has its own inline-CPM effect,
   * and mounting the editor unmodified would double every engine
   * call. The local JS fallback still runs for instant "+Nd" values
   * and cycle detection while the parent's debounce is in flight.
   */
  externalCpm?: ExternalCpm;
  /**
   * Restrict the Type select. Generator Studio passes
   * ["task","milestone"] because its Gen schema round-trip silently
   * coerces LOE/summary to task — better to make them unpickable.
   */
  activityTypeOptions?: InstantiatedActivity["activityType"][];
}

export interface ExternalCpm {
  byCode: Map<string, DisplayCpm>;
  source: CpmSource;
  projectFinish: string | null;
}

export interface DisplayCpm {
  earlyStart: string | null;
  earlyFinish: string | null;
  lateStart: string | null;
  lateFinish: string | null;
  totalFloat: number;
  freeFloat: number;
  isCritical: boolean;
}

export type CpmSource = "engine" | "fallback" | "computing" | "idle";

/** Constraint types that require a constraintDate to be meaningful. */
const DATE_ANCHORED_CONSTRAINTS = new Set([
  "snet",
  "snlt",
  "fnet",
  "fnlt",
  "mso",
  "mfo",
]);

const isDateAnchored = (t: string | undefined | null): boolean =>
  !!t && DATE_ANCHORED_CONSTRAINTS.has(t);

const DEFAULT_TYPE_OPTIONS: InstantiatedActivity["activityType"][] = [
  "task",
  "milestone",
  "loe",
  "summary",
];

const TYPE_LABELS: Record<string, string> = {
  task: "Task",
  milestone: "Milestone",
  loe: "LOE",
  summary: "Summary",
};

const CONSTRAINT_OPTIONS: {
  value: "" | NonNullable<InstantiatedActivity["constraintType"]>;
  label: string;
}[] = [
  { value: "", label: "—" },
  { value: "asap", label: "ASAP" },
  { value: "alap", label: "ALAP" },
  { value: "snet", label: "SNET" },
  { value: "snlt", label: "SNLT" },
  { value: "fnet", label: "FNET" },
  { value: "fnlt", label: "FNLT" },
  { value: "mso", label: "MSO" },
  { value: "mfo", label: "MFO" },
];

const RESPONSIBILITY_OPTIONS: {
  value: NonNullable<InstantiatedActivity["responsibility"]>;
  label: string;
}[] = [
  { value: "contractor", label: "Contractor" },
  { value: "employer", label: "Employer" },
  { value: "neutral", label: "Neutral" },
  { value: "by_others", label: "By others" },
];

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

interface ParsedPredecessors {
  deps: InstantiatedDependency[];
  /** Tokens that failed regex parsing OR referenced a non-existent code. */
  invalidTokens: string[];
}

function predTextToDeps(
  successorCode: string,
  text: string,
  knownCodes?: Set<string>
): ParsedPredecessors {
  const result: ParsedPredecessors = { deps: [], invalidTokens: [] };
  if (!text.trim()) return result;
  for (const raw of text.split(",")) {
    const token = raw.trim();
    if (!token) continue;
    const m = token.match(PRED_RE);
    if (!m) {
      result.invalidTokens.push(token);
      continue;
    }
    const [, code, type, lag] = m;
    if (knownCodes && !knownCodes.has(code)) {
      result.invalidTokens.push(token);
      continue;
    }
    result.deps.push({
      predecessorCode: code,
      successorCode,
      type: (type?.toLowerCase() ?? "fs") as "fs" | "ss" | "ff" | "sf",
      lagDays: lag ? parseInt(lag, 10) : 0,
    });
  }
  return result;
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
  apiClient,
  startDate,
  onCpmUpdate,
  externalCpm,
  activityTypeOptions,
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
  const [engineCpm, setEngineCpm] = useState<Map<string, DisplayCpm>>(
    () => new Map()
  );
  const [engineProjectFinish, setEngineProjectFinish] = useState<string | null>(
    null
  );
  const [cpmSource, setCpmSource] = useState<CpmSource>("idle");
  const [cyclic, setCyclic] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  /** Set of valid activity codes for predecessor validation. */
  const codeSet = useMemo(() => new Set(rows.map((r) => r.code)), [rows]);

  const typeOptions = activityTypeOptions ?? DEFAULT_TYPE_OPTIONS;

  /** Per-row invalid-predecessor map for red-border feedback in the UI. */
  const invalidByRow = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const r of rows) {
      const parsed = predTextToDeps(r.code, r.predecessorsText, codeSet);
      if (parsed.invalidTokens.length > 0) {
        map.set(r.code, parsed.invalidTokens);
      }
    }
    return map;
  }, [rows, codeSet]);

  const dependencies = useMemo<InstantiatedDependency[]>(() => {
    const out: InstantiatedDependency[] = [];
    for (const r of rows) {
      const parsed = predTextToDeps(r.code, r.predecessorsText, codeSet);
      out.push(...parsed.deps);
    }
    out.push(...extraDeps);
    return out;
  }, [rows, extraDeps, codeSet]);

  // Local fallback CPM — recomputed on every change. Cheap; used to
  // populate the columns immediately while the engine call is in
  // flight, and as the source of truth if the engine is unreachable.
  const localCpm = useMemo(() => {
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

  /** Rows with a date-anchored constraint but no date — red-bordered
   *  in the UI and sent to the engine as unconstrained (never invent
   *  dates, never send half-valid constraints — same rule as the
   *  copilot's set_constraint op). */
  const constraintInvalidByRow = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) {
      if (isDateAnchored(r.constraintType) && !r.constraintDate) {
        set.add(r.code);
      }
    }
    return set;
  }, [rows]);

  // Engine-driven CPM via debounced /cpm/run-inline call. We POST
  // through the API which proxies to the Python engine — same
  // path the post-commit run takes — so the user's preview is
  // pixel-identical to what gets persisted.
  useEffect(() => {
    // Parent owns CPM (externalCpm mode) — never call the engine from
    // here or every edit would trigger two identical engine calls.
    if (externalCpm) return;

    // Cancel any in-flight call before scheduling a new one.
    abortRef.current?.abort();

    if (rows.length === 0) {
      setEngineCpm(new Map());
      setEngineProjectFinish(null);
      setCpmSource("idle");
      onCpmUpdate?.(new Set(), new Map(), "engine", null);
      return;
    }

    setCpmSource("computing");
    const controller = new AbortController();
    abortRef.current = controller;
    const handle = setTimeout(async () => {
      const payload: RunInlineCpmRequest = {
        activities: rows.map((r) => {
          // Half-valid constraints (date-anchored type, no date) go to
          // the engine as unconstrained until the user picks a date.
          const constraintValid = !constraintInvalidByRow.has(r.code);
          return {
            id: r.code,
            duration: r.duration,
            calendarId: null,
            actualStart: null,
            actualFinish: null,
            plannedStart: null,
            constraintType: constraintValid ? (r.constraintType ?? null) : null,
            constraintDate: constraintValid ? (r.constraintDate ?? null) : null,
            status: "not_started",
            percentComplete: null,
          };
        }),
        dependencies: dependencies.map((d) => ({
          predecessorId: d.predecessorCode,
          successorId: d.successorCode,
          // Engine schema expects upper-case dependency types.
          type: d.type.toUpperCase() as "FS" | "SS" | "FF" | "SF",
          lagDays: d.lagDays,
        })),
        calendars: [],
        projectStart: startDate,
        dataDate: null,
      };
      // Retry the engine up to 2 times on transient network failure
      // (cold-start, brief 5xx). 250ms + 750ms backoff. AbortError
      // breaks out of the loop immediately.
      async function fetchWithRetry() {
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            return await apiClient.runInlineCpm(payload, controller.signal);
          } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") {
              throw err;
            }
            lastErr = err;
            if (attempt < 2) {
              await new Promise((resolve) =>
                setTimeout(resolve, attempt === 0 ? 250 : 750)
              );
            }
          }
        }
        throw lastErr;
      }

      try {
        const result = await fetchWithRetry();
        if (controller.signal.aborted) return;
        if (result.status === "failed") {
          setCpmSource("fallback");
          setCyclic(true);
          return;
        }
        const next = new Map<string, DisplayCpm>();
        for (const a of result.activities) {
          next.set(a.id, {
            earlyStart: a.earlyStart,
            earlyFinish: a.earlyFinish,
            lateStart: a.lateStart,
            lateFinish: a.lateFinish,
            totalFloat: a.totalFloat,
            freeFloat: a.freeFloat,
            isCritical: a.isCritical,
          });
        }
        setEngineCpm(next);
        setEngineProjectFinish(result.projectFinish);
        setCpmSource("engine");
        setCyclic(false);
        if (onCpmUpdate) {
          const critical = new Set<string>();
          for (const a of result.activities) if (a.isCritical) critical.add(a.id);
          onCpmUpdate(critical, next, "engine", result.projectFinish);
        }
      } catch (err) {
        // AbortError is expected — silent.
        if (err instanceof DOMException && err.name === "AbortError") return;
        setCpmSource("fallback");
        setCyclic(localCpm.cyclic);
        // Fall back to local CPM's critical-path map. We synthesise
        // a DisplayCpm-shaped map (with working-day offset strings)
        // so the right-pane diagram still gets float info even when
        // the engine is unreachable.
        if (onCpmUpdate) {
          const critical = new Set<string>();
          const cpm = new Map<string, DisplayCpm>();
          for (const [code, r] of localCpm.activities) {
            if (r.isCritical) critical.add(code);
            cpm.set(code, {
              earlyStart: `+${r.earlyStart}d`,
              earlyFinish: `+${r.earlyFinish}d`,
              lateStart: `+${r.lateStart}d`,
              lateFinish: `+${r.lateFinish}d`,
              totalFloat: r.totalFloat,
              freeFloat: r.freeFloat,
              isCritical: r.isCritical,
            });
          }
          onCpmUpdate(critical, cpm, "fallback", null);
        }
      }
    }, 300);

    return () => {
      clearTimeout(handle);
      controller.abort();
    };
  }, [rows, dependencies, startDate, apiClient, localCpm, onCpmUpdate, externalCpm, constraintInvalidByRow]);

  // Effective CPM source: the parent's when it owns CPM, ours otherwise.
  const effectiveSource: CpmSource = externalCpm
    ? externalCpm.source
    : cpmSource;

  // Pick the displayed CPM per row: parent-provided (externalCpm mode)
  // or our own engine result if we have one, otherwise the local
  // fallback (with ES/EF/LS/LF rendered as "+Nd" working-day offsets
  // since we can't compute real dates without the engine).
  function lookupCpm(code: string): DisplayCpm | null {
    if (externalCpm) {
      const fromParent = externalCpm.byCode.get(code);
      if (fromParent && externalCpm.source === "engine") return fromParent;
    } else {
      const fromEngine = engineCpm.get(code);
      if (fromEngine && cpmSource === "engine") return fromEngine;
    }
    const fromLocal = localCpm.activities.get(code);
    if (!fromLocal) return null;
    return {
      earlyStart: `+${fromLocal.earlyStart}d`,
      earlyFinish: `+${fromLocal.earlyFinish}d`,
      lateStart: `+${fromLocal.lateStart}d`,
      lateFinish: `+${fromLocal.lateFinish}d`,
      totalFloat: fromLocal.totalFloat,
      freeFloat: fromLocal.freeFloat,
      isCritical: fromLocal.isCritical,
    };
  }

  const projectFinishDisplay =
    effectiveSource === "engine"
      ? (externalCpm ? externalCpm.projectFinish : engineProjectFinish) ?? "—"
      : localCpm.projectFinish > 0
        ? `+${localCpm.projectFinish}d`
        : "—";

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
          predTextToDeps(r.code, r.predecessorsText).deps.filter(
            (d) => d.predecessorCode !== code
          )
        ),
      }))
    );
    setExtraDeps((prev) =>
      prev.filter((d) => d.predecessorCode !== code && d.successorCode !== code)
    );
  }

  function nextAutoCode(taken: Set<string>): string {
    let n = 1;
    while (taken.has(`ACT-${String(n).padStart(3, "0")}`)) n += 1;
    return `ACT-${String(n).padStart(3, "0")}`;
  }

  function addRow() {
    const code = nextAutoCode(new Set(rows.map((r) => r.code)));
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

  /**
   * Bulk-add rows from clipboard text. Accepts TSV (Excel paste) or
   * CSV with columns: code, name, duration, [wbs], [predecessors].
   * The first row is treated as a header if any column looks like
   * one ('code', 'name', 'duration', etc.) — otherwise every line
   * is a data row.
   *
   * - Missing columns are filled with sensible defaults.
   * - Missing or duplicate codes are auto-generated as ACT-NNN.
   * - Predecessor codes that don't resolve get the same red-border
   *   treatment as typed ones, so the user can fix them after paste.
   */
  function bulkAddFromClipboardText(text: string) {
    if (!text.trim()) return 0;
    const lines = text
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length === 0) return 0;
    // Detect tab vs comma based on the first line.
    const delim = lines[0].includes("\t") ? "\t" : ",";
    const split = (line: string) =>
      line.split(delim).map((cell) => cell.trim());
    const header = split(lines[0]).map((s) => s.toLowerCase());
    const headerLike =
      header.some((h) => ["code", "name", "duration", "wbs", "pred", "predecessors"].includes(h));
    const dataLines = headerLike ? lines.slice(1) : lines;
    // Column index map (defaults assume order: code, name, duration, wbs, preds).
    const colIdx = headerLike
      ? {
          code: header.indexOf("code"),
          name: header.indexOf("name"),
          duration: header.indexOf("duration"),
          wbs: ["wbs", "wbscode"].map((h) => header.indexOf(h)).find((i) => i >= 0) ?? -1,
          preds:
            ["preds", "predecessors", "pred"]
              .map((h) => header.indexOf(h))
              .find((i) => i >= 0) ?? -1,
        }
      : { code: 0, name: 1, duration: 2, wbs: 3, preds: 4 };

    const taken = new Set(rows.map((r) => r.code));
    const newRows: Row[] = [];
    for (const line of dataLines) {
      const cells = split(line);
      let code = colIdx.code >= 0 ? cells[colIdx.code]?.trim() : "";
      if (!code || taken.has(code)) {
        code = nextAutoCode(taken);
      }
      taken.add(code);
      const name =
        (colIdx.name >= 0 ? cells[colIdx.name]?.trim() : "") || "New activity";
      const durRaw = colIdx.duration >= 0 ? cells[colIdx.duration]?.trim() : "";
      const duration = Math.max(0, parseInt(durRaw, 10) || 0);
      const wbsCode =
        (colIdx.wbs >= 0 ? cells[colIdx.wbs]?.trim() : "") ||
        rows[0]?.wbsCode ||
        "ACT";
      const predecessorsText =
        (colIdx.preds >= 0 ? cells[colIdx.preds]?.trim() : "") || "";
      newRows.push({
        code,
        wbsCode,
        name,
        duration,
        activityType: "task",
        responsibility: "contractor",
        predecessorsText,
      });
    }
    if (newRows.length > 0) {
      setRows((prev) => [...prev, ...newRows]);
    }
    return newRows.length;
  }

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      const added = bulkAddFromClipboardText(text);
      if (added === 0) {
        window.alert(
          "Nothing to paste — copy activity rows from Excel or a CSV first."
        );
      }
    } catch {
      window.alert(
        "Clipboard read failed. Paste your activities directly into the dialog instead."
      );
      const text = window.prompt(
        "Paste your rows here (TSV or CSV). Columns: code, name, duration, wbs, predecessors. First line can be a header."
      );
      if (text) bulkAddFromClipboardText(text);
    }
  }

  /**
   * Chain the currently-selected rows FS+0 in the order they were
   * selected. Each row after the first picks up the previous as a
   * predecessor (appended to the existing predecessors text, never
   * overwritten). No-op for fewer than 2 selections.
   */
  function autoLinkSelected() {
    if (selectedCodes.length < 2) return;
    setRows((prev) =>
      prev.map((r) => {
        const idx = selectedCodes.indexOf(r.code);
        if (idx <= 0) return r;
        const predCode = selectedCodes[idx - 1];
        // Skip if this predecessor is already in the field.
        const current = r.predecessorsText.trim();
        if (current.split(/\s*,\s*/).includes(predCode)) return r;
        const next = current ? `${current}, ${predCode}` : predCode;
        return { ...r, predecessorsText: next };
      })
    );
  }

  /** Selection tracking for auto-link. Click row checkbox to add. */
  const [selectedCodes, setSelectedCodes] = useState<string[]>([]);
  function toggleSelect(code: string) {
    setSelectedCodes((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    );
  }
  function clearSelection() {
    setSelectedCodes([]);
  }

  /**
   * Auto-lift edits to the wizard on a 250ms debounce. There's no
   * "Apply" button anymore — every change you make flows through to
   * the commit step and the Mermaid preview. The debounce stops a
   * rapid-typing session from re-rendering the wizard on every key.
   */
  useEffect(() => {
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
    const handle = window.setTimeout(() => {
      onApply(activitiesOut, dependencies);
    }, 250);
    return () => window.clearTimeout(handle);
  }, [rows, dependencies, onApply]);

  const invalidCount = invalidByRow.size;

  return (
    <div style={editorRoot}>
      {invalidCount > 0 && (
        <div style={invalidBannerStyle}>
          <strong>{invalidCount}</strong>{" "}
          {invalidCount === 1 ? "activity has" : "activities have"} an
          invalid predecessor reference. Fix the red-bordered cells —
          the predecessor code must match an existing activity code in
          this table.
        </div>
      )}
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
          {projectFinishDisplay}
          {(externalCpm ? localCpm.cyclic : cyclic) && (
            <strong style={{ color: "#dc2626", marginLeft: 8 }}>
              ⚠ Cycle detected
            </strong>
          )}
        </span>
        <span style={cpmBadgeStyle(effectiveSource)}>
          {effectiveSource === "engine"
            ? "✓ Engine CPM"
            : effectiveSource === "computing"
              ? "⏳ Computing…"
              : effectiveSource === "fallback"
                ? "⚠ Engine offline (preview only)"
                : "—"}
        </span>
        <button type="button" onClick={addRow} style={addBtnStyle}>
          + Add Activity
        </button>
        <button
          type="button"
          onClick={pasteFromClipboard}
          style={addBtnStyle}
          title="Paste rows from Excel / Google Sheets / CSV (code, name, duration, wbs, predecessors)"
        >
          📋 Paste rows
        </button>
        <button
          type="button"
          onClick={autoLinkSelected}
          style={
            selectedCodes.length >= 2
              ? linkBtnActiveStyle
              : linkBtnInactiveStyle
          }
          disabled={selectedCodes.length < 2}
          title={
            selectedCodes.length < 2
              ? "Select 2+ rows in order, then click to chain them FS+0"
              : `Chain ${selectedCodes.length} rows FS+0 in selection order`
          }
        >
          ⛓ Link {selectedCodes.length > 0 ? `(${selectedCodes.length})` : "selected"}
        </button>
        {selectedCodes.length > 0 && (
          <button
            type="button"
            onClick={clearSelection}
            style={addBtnStyle}
            title="Clear the row selection"
          >
            Clear
          </button>
        )}
      </div>

      <div style={tableScrollStyle}>
        <table style={tableStyle}>
          <thead>
            <tr style={theadRowStyle}>
              <th
                style={thStyle}
                title="Select rows to auto-link them FS+0 in order"
              ></th>
              <th style={thStyle}>Code</th>
              <th style={thStyle}>Name</th>
              <th style={thStyle}>WBS</th>
              <th style={thStyle}>Dur</th>
              <th style={thStyle}>Type</th>
              <th style={thStyle}>Predecessors</th>
              <th style={thStyle}>Resp</th>
              <th style={thStyle}>Constraint</th>
              <th style={thStyle}>C.Date</th>
              <th style={thStyle}>Description</th>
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
              const c = lookupCpm(r.code);
              const critical = c?.isCritical ?? false;
              const selIdx = selectedCodes.indexOf(r.code);
              const selected = selIdx >= 0;
              return (
                <tr
                  key={r.code}
                  id={`act-row-${r.code}`}
                  data-row-code={r.code}
                  style={{
                    ...trStyle,
                    background: selected
                      ? "#eff6ff"
                      : critical
                        ? "#fef2f2"
                        : undefined,
                  }}
                >
                  <td style={tdStyle}>
                    <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => toggleSelect(r.code)}
                        title="Select for auto-link"
                      />
                      {selected && (
                        <span style={selOrderBadgeStyle}>{selIdx + 1}</span>
                      )}
                    </label>
                  </td>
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
                      {typeOptions.map((t) => (
                        <option key={t} value={t}>
                          {TYPE_LABELS[t] ?? t}
                        </option>
                      ))}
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
                      style={{
                        ...inputStyle,
                        width: 220,
                        ...(invalidByRow.has(r.code)
                          ? invalidInputStyle
                          : {}),
                      }}
                      title={
                        invalidByRow.get(r.code)
                          ? `Unknown / malformed codes: ${invalidByRow.get(r.code)!.join(", ")}`
                          : undefined
                      }
                      spellCheck={false}
                    />
                  </td>
                  <td style={tdStyle}>
                    <select
                      value={r.responsibility}
                      onChange={(e) =>
                        patchRow(r.code, {
                          responsibility: e.target
                            .value as Row["responsibility"],
                        })
                      }
                      style={{ ...inputStyle, width: 105 }}
                    >
                      {RESPONSIBILITY_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td style={tdStyle}>
                    <select
                      value={r.constraintType ?? ""}
                      onChange={(e) => {
                        const v = e.target.value as
                          | ""
                          | NonNullable<Row["constraintType"]>;
                        if (v === "") {
                          patchRow(r.code, {
                            constraintType: undefined,
                            constraintDate: undefined,
                          });
                        } else {
                          patchRow(r.code, {
                            constraintType: v,
                            // Pre-fill a sane default when switching to a
                            // date-anchored type with no date yet.
                            constraintDate:
                              isDateAnchored(v) && !r.constraintDate
                                ? startDate
                                : r.constraintDate,
                          });
                        }
                      }}
                      style={{ ...inputStyle, width: 78 }}
                      title="Hard date constraints block TIA propagation — prefer logic links"
                    >
                      {CONSTRAINT_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td style={tdStyle}>
                    <input
                      type="date"
                      value={r.constraintDate ?? ""}
                      disabled={!isDateAnchored(r.constraintType)}
                      onChange={(e) =>
                        patchRow(r.code, {
                          constraintDate: e.target.value || undefined,
                        })
                      }
                      style={{
                        ...inputStyle,
                        width: 130,
                        opacity: isDateAnchored(r.constraintType) ? 1 : 0.4,
                        ...(constraintInvalidByRow.has(r.code)
                          ? invalidInputStyle
                          : {}),
                      }}
                      title={
                        constraintInvalidByRow.has(r.code)
                          ? `${(r.constraintType ?? "").toUpperCase()} needs a date — sent to CPM as unconstrained until set`
                          : undefined
                      }
                    />
                  </td>
                  <td style={tdStyle}>
                    <input
                      type="text"
                      value={r.description ?? ""}
                      onChange={(e) =>
                        patchRow(r.code, {
                          description: e.target.value || undefined,
                        })
                      }
                      placeholder="—"
                      style={{ ...inputStyle, width: 160 }}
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
        <code>ENG-01(SS)</code> = SS+0, <code>ENG-01(FF)+3</code> = FF+3.{" "}
        ES/EF/LS/LF show real ISO dates when the engine answers
        (✓ Engine CPM badge), or +Nd working-day offsets otherwise.{" "}
        <br />
        <strong>Bulk-add:</strong> paste from Excel / Google Sheets
        with columns <em>code, name, duration, wbs, predecessors</em>.{" "}
        <strong>Auto-link:</strong> tick the checkboxes in the order
        you want them chained, then click ⛓ Link to FS+0-chain them.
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

const linkBtnActiveStyle: React.CSSProperties = {
  ...addBtnStyle,
  background: "#0f766e",
  color: "#fff",
  borderColor: "#0f766e",
};

const linkBtnInactiveStyle: React.CSSProperties = {
  ...addBtnStyle,
  opacity: 0.6,
  cursor: "not-allowed",
};

const selOrderBadgeStyle: React.CSSProperties = {
  display: "inline-block",
  minWidth: 18,
  padding: "0 5px",
  borderRadius: 9,
  background: "#2563eb",
  color: "#fff",
  fontSize: "0.65rem",
  fontWeight: 700,
  textAlign: "center",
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

const invalidInputStyle: React.CSSProperties = {
  border: "1px solid #dc2626",
  background: "#fef2f2",
};

const invalidBannerStyle: React.CSSProperties = {
  padding: "8px 12px",
  borderRadius: 6,
  background: "#fef2f2",
  border: "1px solid #fecaca",
  color: "#991b1b",
  fontSize: "0.8rem",
  lineHeight: 1.5,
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

function cpmBadgeStyle(source: CpmSource): React.CSSProperties {
  const base: React.CSSProperties = {
    padding: "2px 8px",
    borderRadius: 10,
    fontSize: "0.7rem",
    fontWeight: 600,
    whiteSpace: "nowrap",
  };
  switch (source) {
    case "engine":
      return { ...base, background: "#d1fae5", color: "#065f46" };
    case "computing":
      return { ...base, background: "#fef9c3", color: "#854d0e" };
    case "fallback":
      return { ...base, background: "#fee2e2", color: "#991b1b" };
    default:
      return { ...base, background: "#e2e8f0", color: "#475569" };
  }
}
