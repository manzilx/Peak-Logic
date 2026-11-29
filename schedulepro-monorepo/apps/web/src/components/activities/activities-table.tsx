"use client";

import React, { useState, useCallback, useRef, useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  updateActivityAction,
  runCpmAction,
  searchActivitiesAction,
  getActivityRelationsAction,
} from "../../app/(workspace)/projects/[projectId]/activities/actions";
import { useBaselinesOptional } from "../../lib/baseline-context";

// ── Types ────────────────────────────────────────

interface ActivityRow {
  id: string;
  code?: string;
  name: string;
  description?: string;
  status?: string;
  activityType?: string;
  duration?: number;
  percentComplete?: number;
  plannedStart?: string | null;
  plannedFinish?: string | null;
  actualStart?: string | null;
  actualFinish?: string | null;
  earlyStart?: string | null;
  earlyFinish?: string | null;
  lateStart?: string | null;
  lateFinish?: string | null;
  totalFloat?: number | null;
  freeFloat?: number | null;
  isCritical?: boolean;
  constraintType?: string | null;
  constraintDate?: string | null;
  wbsId?: string | null;
  calendarId?: string | null;
}

interface WbsNodeInfo {
  id: string;
  code: string;
  name: string;
  /** Full breadcrumb path, e.g. "Project / Phase 1 / Civil Works" */
  path: string;
}

interface ActivitiesTableProps {
  projectId: string;
  activities: ActivityRow[];
  page: number;
  total: number;
  currentStatus?: string;
  currentCritical?: string;
  currentSearch?: string;
  /** Flattened WBS lookup — when provided, activities are grouped under WBS headers. */
  wbsNodes?: WbsNodeInfo[];
}

// ── Status helpers ───────────────────────────────

const STATUS_COLORS: Record<string, { bg: string; border: string; color: string }> = {
  not_started: { bg: "#f1f5f9", border: "#94a3b8", color: "#475569" },
  in_progress: { bg: "#eff6ff", border: "#3b82f6", color: "#1d4ed8" },
  complete: { bg: "#f0fdf4", border: "#22c55e", color: "#15803d" },
};

function statusLabel(s: string) {
  return s === "not_started" ? "Not Started" : s === "in_progress" ? "In Progress" : "Complete";
}

function fmtDate(d: string | null | undefined): string {
  if (!d) return "-";
  // Show as dd-MMM-yy (e.g. 06-Jul-26)
  try {
    const dt = new Date(d + "T00:00:00");
    const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const dd = String(dt.getDate()).padStart(2, "0");
    const mmm = months[dt.getMonth()];
    const yy = String(dt.getFullYear()).slice(2);
    return `${dd}-${mmm}-${yy}`;
  } catch {
    return d;
  }
}

function floatRisk(tf: number | null | undefined): { label: string; color: string } {
  if (tf == null) return { label: "", color: "#64748b" };
  if (tf <= 0) return { label: "Critical", color: "#dc2626" };
  if (tf <= 5) return { label: "Near-Critical", color: "#ea580c" };
  if (tf <= 15) return { label: "Low Float", color: "#d97706" };
  return { label: "", color: "#16a34a" };
}

// ── Main Component ───────────────────────────────

export function ActivitiesTable({
  projectId,
  activities: initialActivities,
  page,
  total: initialTotal,
  currentStatus,
  currentCritical,
  currentSearch,
  wbsNodes,
}: ActivitiesTableProps) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [activities, setActivities] = useState(initialActivities);
  const [total, setTotal] = useState(initialTotal);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState(currentSearch ?? "");
  const [isSearching, setIsSearching] = useState(false);
  const searchTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    activityId: string;
    actualStart?: string;
    actualFinish?: string;
  } | null>(null);
  const [rescheduling, setRescheduling] = useState(false);
  const [editedFields, setEditedFields] = useState<Record<string, Partial<ActivityRow>>>({});

  // WBS grouping — collapsed state keyed by wbsId (or "__none__" for unassigned)
  const [collapsedWbs, setCollapsedWbs] = useState<Set<string>>(new Set());
  const toggleWbs = useCallback((wbsId: string) => {
    setCollapsedWbs((prev) => {
      const next = new Set(prev);
      if (next.has(wbsId)) next.delete(wbsId);
      else next.add(wbsId);
      return next;
    });
  }, []);

  // Build WBS lookup + ordered groups from activities
  const wbsMap = new Map<string, WbsNodeInfo>();
  if (wbsNodes) {
    for (const n of wbsNodes) wbsMap.set(n.id, n);
  }

  /** Group activities by wbsId, preserving order of first appearance. */
  const wbsGroups = (() => {
    if (!wbsNodes || wbsNodes.length === 0) return null; // no WBS → flat table
    const groups = new Map<string, ActivityRow[]>();
    const order: string[] = [];
    for (const a of activities) {
      const key = a.wbsId ?? "__none__";
      if (!groups.has(key)) {
        groups.set(key, []);
        order.push(key);
      }
      groups.get(key)!.push(a);
    }
    return { groups, order };
  })();

  // Baseline comparison
  const baselineCtx = useBaselinesOptional();
  const comparisonData = (() => {
    const rawData = baselineCtx?.comparisonData;
    if (!rawData) return null;
    const map = new Map<string, { startSlip: number | null; finishSlip: number | null }>();
    for (const row of rawData) {
      map.set(row.activityId, {
        startSlip: row.startVarianceDays,
        finishSlip: row.finishVarianceDays,
      });
    }
    return map.size > 0 ? map : null;
  })();
  const showVariance = comparisonData !== null;

  const selected = selectedId ? activities.find((a) => a.id === selectedId) ?? null : null;
  const pageSize = 50;
  const totalPages = Math.ceil(total / pageSize);
  const base = `/projects/${projectId}/activities`;

  // Sync when server data changes
  useEffect(() => {
    setActivities(initialActivities);
    setTotal(initialTotal);
  }, [initialActivities, initialTotal]);

  // ── URL builder ──

  function buildUrl(overrides: Record<string, string | undefined>) {
    const params = new URLSearchParams();
    const status = overrides.status ?? currentStatus;
    const critical = overrides.critical ?? currentCritical;
    const p = overrides.page ?? String(page);
    const s = overrides.search ?? currentSearch;

    if (status) params.set("status", status);
    if (critical) params.set("critical", critical);
    if (s) params.set("search", s);
    if (p !== "1") params.set("page", p);

    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }

  // ── Search with debounce ──

  const doSearch = useCallback(
    (query: string) => {
      if (searchTimeout.current) clearTimeout(searchTimeout.current);
      searchTimeout.current = setTimeout(async () => {
        setIsSearching(true);
        try {
          const result = await searchActivitiesAction(projectId, {
            search: query || undefined,
            status: currentStatus || undefined,
            isCritical:
              currentCritical === "true" ? true : currentCritical === "false" ? false : undefined,
            page: 1,
            pageSize: 50,
          });
          setActivities(result.data);
          setTotal(result.total);
        } catch {
          // keep current data
        } finally {
          setIsSearching(false);
        }
      }, 300);
    },
    [projectId, currentStatus, currentCritical]
  );

  function handleSearchChange(value: string) {
    setSearch(value);
    doSearch(value);
  }

  // ── Edit field in detail panel ──

  function editField(id: string, field: string, value: unknown) {
    setFieldErrors(null);
    setEditedFields((prev) => ({
      ...prev,
      [id]: { ...prev[id], [field]: value },
    }));

    // Update local display
    setActivities((prev) =>
      prev.map((a) => (a.id === id ? { ...a, [field]: value } : a))
    );
  }

  // ── Save activity ──

  async function saveActivity(id: string) {
    const edits = editedFields[id];
    if (!edits) return;

    // Auto-set status based on progress
    const updates = { ...edits } as Record<string, unknown>;
    if (updates.percentComplete !== undefined) {
      const pct = updates.percentComplete as number;
      if (pct >= 100) updates.status = "complete";
      else if (pct > 0) updates.status = "in_progress";
    }
    if (updates.actualFinish && updates.actualFinish !== null) {
      updates.status = "complete";
      updates.percentComplete = 100;
    }

    // Status/progress must agree with actual dates — the engine reads
    // completion only from actualStart/actualFinish. Never invent dates.
    const current = activities.find((x) => x.id === id);
    let status = (updates.status ?? current?.status) as string | undefined;
    const pct = (updates.percentComplete ?? current?.percentComplete ?? 0) as number;
    const actualStart = (updates.actualStart !== undefined ? updates.actualStart : current?.actualStart) as
      | string
      | null
      | undefined;
    const actualFinish = (updates.actualFinish !== undefined ? updates.actualFinish : current?.actualFinish) as
      | string
      | null
      | undefined;
    // Status derived from a date the user entered; no date is invented.
    if (edits.actualStart && edits.status === undefined && !actualFinish && status === "not_started") {
      updates.status = "in_progress";
      status = "in_progress";
    }
    const isComplete = status === "complete" || pct >= 100;
    const isInProgress = !isComplete && (status === "in_progress" || pct > 0);
    const errs: { activityId: string; actualStart?: string; actualFinish?: string } = { activityId: id };
    if (actualFinish && !actualStart) {
      errs.actualStart = "Enter an actual start date — an actual finish cannot be recorded without one.";
    } else if (actualFinish && actualStart && actualFinish < actualStart) {
      errs.actualFinish = "Actual finish cannot be earlier than the actual start.";
    }
    if (isComplete) {
      if (status === "in_progress" && edits.status === "in_progress") {
        errs.actualFinish = "Lower % complete below 100 to mark this activity in progress.";
      }
      if (!actualStart && !errs.actualStart) {
        errs.actualStart =
          "Enter an actual start date to mark this activity complete — the schedule engine reads completion from actual dates.";
      }
      if (!actualFinish && !errs.actualFinish) {
        errs.actualFinish =
          "Enter an actual finish date to mark this activity complete — the schedule engine reads completion from actual dates.";
      }
    } else if (isInProgress) {
      if (!actualStart && !errs.actualStart) {
        errs.actualStart =
          "Enter an actual start date to mark this activity in progress — the schedule engine reads progress from actual dates.";
      }
      if (actualFinish && !errs.actualFinish) {
        errs.actualFinish =
          "An in-progress activity cannot have an actual finish — clear it or mark the activity complete.";
      }
    }
    if (
      ((!isComplete && !isInProgress) || (status === "not_started" && edits.status === "not_started")) &&
      (actualStart || actualFinish) &&
      !errs.actualStart
    ) {
      errs.actualStart = "A not-started activity cannot have actual dates. Clear them or change the status.";
    }
    const hasErrors = Boolean(errs.actualStart || errs.actualFinish);
    const touchesProgress = ["status", "percentComplete", "actualStart", "actualFinish"].some((k) => k in edits);
    if (hasErrors && touchesProgress) {
      setFieldErrors(errs);
      setSaveMsg("Error: status/progress must agree with actual dates");
      return;
    }
    // An unrelated edit on an already-inconsistent row still saves; the problem stays visible.
    setFieldErrors(hasErrors ? errs : null);

    setSaving(true);
    setSaveMsg(null);
    try {
      const updated = await updateActivityAction(id, updates);
      setActivities((prev) => prev.map((a) => (a.id === id ? { ...a, ...updated } : a)));
      setEditedFields((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setSaveMsg(hasErrors ? "Saved. Status and actual dates still disagree; see Actual Dates." : "Saved");
      setTimeout(() => setSaveMsg(null), hasErrors ? 6000 : 2000);
    } catch (e) {
      setSaveMsg(`Error: ${e instanceof Error ? e.message : "Failed"}`);
    } finally {
      setSaving(false);
    }
  }

  // ── Reschedule (run CPM) ──

  async function reschedule() {
    setRescheduling(true);
    setSaveMsg("Running CPM forward/backward pass...");
    try {
      const result = await runCpmAction(projectId);
      setSaveMsg(
        result.status === "completed"
          ? `CPM complete — Project finish: ${result.project_finish ?? "N/A"}. Refreshing...`
          : `CPM done. Refreshing...`
      );
      // Refresh page to reload activities with new dates
      startTransition(() => router.refresh());
      setTimeout(() => {
        setSaveMsg(null);
        setRescheduling(false);
      }, 1500);
    } catch (e) {
      setSaveMsg(`CPM Error: ${e instanceof Error ? e.message : "Failed"}`);
      setRescheduling(false);
    }
  }

  // ── Render helpers ──

  function renderActivityRow(a: ActivityRow) {
    const risk = floatRisk(a.totalFloat);
    const isSelected = a.id === selectedId;
    const sc = STATUS_COLORS[a.status ?? "not_started"] ?? STATUS_COLORS.not_started;
    const dateStyle: React.CSSProperties = { fontSize: "0.75rem", whiteSpace: "nowrap", color: "#334155" };

    return (
      <tr
        key={a.id}
        onClick={() => setSelectedId(isSelected ? null : a.id)}
        style={{
          cursor: "pointer",
          background: isSelected ? "#eff6ff" : undefined,
          borderLeft: a.isCritical ? "3px solid #dc2626" : "3px solid transparent",
        }}
      >
        <td>
          <code>{a.code ?? "-"}</code>
        </td>
        <td
          style={{
            maxWidth: 200,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {a.name}
        </td>
        <td>{a.duration ?? "-"}</td>
        <td>
          <span
            style={{
              display: "inline-flex",
              borderRadius: "999px",
              padding: "0.15rem 0.45rem",
              fontSize: "0.7rem",
              fontWeight: 600,
              border: `1px solid ${sc.border}`,
              background: sc.bg,
              color: sc.color,
              whiteSpace: "nowrap",
            }}
          >
            {statusLabel(a.status ?? "not_started")}
          </span>
        </td>
        <td style={{ fontWeight: 600, fontSize: "0.75rem" }}>
          {a.percentComplete != null ? `${Math.round(a.percentComplete)}%` : "-"}
        </td>
        <td style={dateStyle}>{fmtDate(a.earlyStart)}</td>
        <td style={dateStyle}>{fmtDate(a.earlyFinish)}</td>
        <td style={dateStyle}>{fmtDate(a.lateStart)}</td>
        <td style={dateStyle}>{fmtDate(a.lateFinish)}</td>
        <td
          style={{
            fontWeight: 700,
            color: risk.color,
            fontSize: "0.8rem",
          }}
        >
          {a.totalFloat ?? "-"}
        </td>
        <td style={dateStyle}>{fmtDate(a.plannedStart)}</td>
        <td style={dateStyle}>{fmtDate(a.plannedFinish)}</td>
        <td style={{ ...dateStyle, color: a.actualStart ? "#0f172a" : "#94a3b8" }}>
          {fmtDate(a.actualStart) || "-"}
        </td>
        <td style={{ ...dateStyle, color: a.actualFinish ? "#16a34a" : "#94a3b8" }}>
          {fmtDate(a.actualFinish) || "-"}
        </td>
        <td>
          {risk.label && (
            <span
              style={{
                fontSize: "0.7rem",
                fontWeight: 700,
                padding: "0.15rem 0.4rem",
                borderRadius: "4px",
                background:
                  risk.label === "Critical"
                    ? "#fef2f2"
                    : risk.label === "Near-Critical"
                      ? "#fff7ed"
                      : "#fffbeb",
                color: risk.color,
              }}
            >
              {risk.label}
            </span>
          )}
        </td>
        {showVariance && (() => {
          const v = comparisonData?.get(a.id);
          const startSlip = v?.startSlip;
          const finishSlip = v?.finishSlip;
          return (
            <>
              <td style={{
                fontSize: "0.75rem",
                fontWeight: 700,
                color: startSlip == null ? "#94a3b8" : startSlip > 0 ? "#dc2626" : startSlip < 0 ? "#16a34a" : "#64748b",
              }}>
                {startSlip == null ? "-" : startSlip > 0 ? `+${startSlip}d` : `${startSlip}d`}
              </td>
              <td style={{
                fontSize: "0.75rem",
                fontWeight: 700,
                color: finishSlip == null ? "#94a3b8" : finishSlip > 0 ? "#dc2626" : finishSlip < 0 ? "#16a34a" : "#64748b",
              }}>
                {finishSlip == null ? "-" : finishSlip > 0 ? `+${finishSlip}d` : `${finishSlip}d`}
              </td>
            </>
          );
        })()}
      </tr>
    );
  }

  // ── Render ──

  return (
    <div style={{ display: "flex", gap: "1.5rem" }}>
      {/* Left: Table */}
      <div style={{ flex: 1, minWidth: 0 }}>
        {/* Search + filters */}
        <div className="filter-bar" style={{ alignItems: "center" }}>
          <div style={{ position: "relative", flex: 1, maxWidth: 360 }}>
            <input
              type="text"
              placeholder="Search activities by code or name..."
              value={search}
              onChange={(e) => handleSearchChange(e.target.value)}
              style={{
                width: "100%",
                paddingLeft: "2rem",
              }}
            />
            <span
              style={{
                position: "absolute",
                left: "0.65rem",
                top: "50%",
                transform: "translateY(-50%)",
                color: "#94a3b8",
                fontSize: "0.85rem",
                pointerEvents: "none",
              }}
            >
              {isSearching ? "..." : "\u2315"}
            </span>
          </div>

          <select
            value={currentStatus ?? ""}
            onChange={(e) =>
              router.push(buildUrl({ status: e.target.value || undefined, page: "1" }))
            }
          >
            <option value="">All Statuses</option>
            <option value="not_started">Not Started</option>
            <option value="in_progress">In Progress</option>
            <option value="complete">Complete</option>
          </select>

          <select
            value={currentCritical ?? ""}
            onChange={(e) =>
              router.push(buildUrl({ critical: e.target.value || undefined, page: "1" }))
            }
          >
            <option value="">All Criticality</option>
            <option value="true">Critical Only</option>
            <option value="false">Non-Critical</option>
          </select>

          <div style={{ marginLeft: "auto", display: "flex", gap: "0.5rem", alignItems: "center" }}>
            {saveMsg && (
              <span
                style={{
                  fontSize: "0.8rem",
                  color: saveMsg.startsWith("Error") ? "#dc2626" : "#16a34a",
                  fontWeight: 600,
                }}
              >
                {saveMsg}
              </span>
            )}
            <button
              onClick={reschedule}
              disabled={rescheduling}
              style={{
                padding: "0.45rem 1rem",
                borderRadius: "8px",
                border: "1px solid #3b82f6",
                background: "#3b82f6",
                color: "#fff",
                fontWeight: 600,
                fontSize: "0.85rem",
                cursor: rescheduling ? "not-allowed" : "pointer",
                opacity: rescheduling ? 0.7 : 1,
              }}
            >
              {rescheduling ? "Rescheduling..." : "Reschedule (CPM)"}
            </button>
          </div>
        </div>

        {/* Stats row */}
        <div
          style={{
            display: "flex",
            gap: "0.5rem",
            marginBottom: "0.75rem",
            fontSize: "0.8rem",
            color: "#64748b",
            alignItems: "center",
          }}
        >
          <span>
            <strong>{total}</strong> activities
          </span>
          {search && (
            <span>
              matching &quot;<strong>{search}</strong>&quot;
            </span>
          )}
          {currentStatus && (
            <span
              className="status-badge"
              style={{ fontSize: "0.75rem", padding: "0.15rem 0.5rem" }}
            >
              {statusLabel(currentStatus)}
            </span>
          )}
        </div>

        {/* Table */}
        <div className="card" style={{ overflow: "auto" }}>
          <table className="data-table" style={{ fontSize: "0.8rem" }}>
            <thead>
              <tr>
                <th>Code</th>
                <th>Name</th>
                <th style={{ width: 40 }}>Dur</th>
                <th>Status</th>
                <th style={{ width: 30 }}>%</th>
                <th style={{ whiteSpace: "nowrap" }}>ES</th>
                <th style={{ whiteSpace: "nowrap" }}>EF</th>
                <th style={{ whiteSpace: "nowrap" }}>LS</th>
                <th style={{ whiteSpace: "nowrap" }}>LF</th>
                <th style={{ width: 30 }}>TF</th>
                <th style={{ whiteSpace: "nowrap" }}>Plan Start</th>
                <th style={{ whiteSpace: "nowrap" }}>Plan Finish</th>
                <th style={{ whiteSpace: "nowrap" }}>Act Start</th>
                <th style={{ whiteSpace: "nowrap" }}>Act Finish</th>
                <th>Risk</th>
                {showVariance && <th title="Baseline variance in calendar days" style={{ whiteSpace: "nowrap", color: "#7c3aed" }}>Start Slip (cal. days)</th>}
                {showVariance && <th title="Baseline variance in calendar days" style={{ whiteSpace: "nowrap", color: "#7c3aed" }}>Finish Slip (cal. days)</th>}
              </tr>
            </thead>
            <tbody>
              {activities.length === 0 ? (
                <tr>
                  <td colSpan={showVariance ? 17 : 15} style={{ textAlign: "center", padding: "2rem" }}>
                    <span className="muted">
                      {search ? "No activities match your search." : "No activities found."}
                    </span>
                  </td>
                </tr>
              ) : wbsGroups ? (
                /* ── WBS-grouped rendering ── */
                wbsGroups.order.map((wbsKey) => {
                  const groupActivities = wbsGroups.groups.get(wbsKey) ?? [];
                  const wbsInfo = wbsKey !== "__none__" ? wbsMap.get(wbsKey) : null;
                  const isCollapsed = collapsedWbs.has(wbsKey);
                  const colCount = showVariance ? 17 : 15;
                  const criticalCount = groupActivities.filter((a) => a.isCritical).length;

                  return (
                    <React.Fragment key={`wbs-${wbsKey}`}>
                      {/* WBS Group Header Row */}
                      <tr
                        onClick={() => toggleWbs(wbsKey)}
                        style={{
                          cursor: "pointer",
                          background: "#f1f5f9",
                          borderBottom: "2px solid #e2e8f0",
                        }}
                      >
                        <td
                          colSpan={colCount}
                          style={{
                            padding: "0.5rem 0.75rem",
                            fontWeight: 700,
                            fontSize: "0.82rem",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                width: 18,
                                height: 18,
                                fontSize: "0.7rem",
                                color: "#64748b",
                                transition: "transform 0.15s",
                                transform: isCollapsed ? "rotate(-90deg)" : "rotate(0deg)",
                              }}
                            >
                              &#9660;
                            </span>
                            {wbsInfo ? (
                              <>
                                <code
                                  style={{
                                    background: "#e2e8f0",
                                    padding: "0.1rem 0.4rem",
                                    borderRadius: "4px",
                                    fontSize: "0.75rem",
                                    color: "#334155",
                                  }}
                                >
                                  {wbsInfo.code}
                                </code>
                                <span style={{ color: "#0f172a" }}>{wbsInfo.name}</span>
                                {wbsInfo.path && wbsInfo.path !== wbsInfo.name && (
                                  <span style={{ color: "#94a3b8", fontSize: "0.72rem", fontWeight: 400 }}>
                                    {wbsInfo.path}
                                  </span>
                                )}
                              </>
                            ) : (
                              <span style={{ color: "#94a3b8", fontStyle: "italic" }}>Unassigned (no WBS)</span>
                            )}
                            <span
                              style={{
                                marginLeft: "auto",
                                display: "flex",
                                gap: "0.5rem",
                                alignItems: "center",
                                fontSize: "0.72rem",
                                fontWeight: 500,
                              }}
                            >
                              {criticalCount > 0 && (
                                <span
                                  style={{
                                    background: "#fef2f2",
                                    color: "#dc2626",
                                    padding: "0.1rem 0.4rem",
                                    borderRadius: "4px",
                                    fontWeight: 700,
                                  }}
                                >
                                  {criticalCount} critical
                                </span>
                              )}
                              <span style={{ color: "#64748b" }}>
                                {groupActivities.length} {groupActivities.length === 1 ? "activity" : "activities"}
                              </span>
                            </span>
                          </div>
                        </td>
                      </tr>
                      {/* Activity rows within this WBS group */}
                      {!isCollapsed &&
                        groupActivities.map((a) => renderActivityRow(a))}
                    </React.Fragment>
                  );
                })
              ) : (
                /* ── Flat rendering (no WBS data) ── */
                activities.map((a) => renderActivityRow(a))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="row" style={{ marginTop: "1rem", justifyContent: "center" }}>
            {page > 1 && (
              <a href={buildUrl({ page: String(page - 1) })}>&larr; Previous</a>
            )}
            <span className="muted">
              Page {page} of {totalPages}
            </span>
            {page < totalPages && (
              <a href={buildUrl({ page: String(page + 1) })}>Next &rarr;</a>
            )}
          </div>
        )}
      </div>

      {/* Right: Detail Panel */}
      {selected && (
        <ActivityDetailPanel
          projectId={projectId}
          activity={selected}
          onEdit={(field, value) => editField(selected.id, field, value)}
          onSave={() => saveActivity(selected.id)}
          onClose={() => setSelectedId(null)}
          saving={saving}
          hasEdits={!!editedFields[selected.id]}
          errors={fieldErrors?.activityId === selected.id ? fieldErrors : null}
        />
      )}
    </div>
  );
}

// ── Activity Detail Panel ────────────────────────

interface RelationRow {
  id: string;
  activityId: string;
  code: string;
  name: string;
  type: string;
  lagDays: number;
}

function ActivityDetailPanel({
  projectId,
  activity: a,
  onEdit,
  onSave,
  onClose,
  saving,
  hasEdits,
  errors,
}: {
  projectId: string;
  activity: ActivityRow;
  onEdit: (field: string, value: unknown) => void;
  onSave: () => void;
  onClose: () => void;
  saving: boolean;
  hasEdits: boolean;
  errors: { actualStart?: string; actualFinish?: string } | null;
}) {
  const risk = floatRisk(a.totalFloat);
  const [predecessors, setPredecessors] = useState<RelationRow[]>([]);
  const [successors, setSuccessors] = useState<RelationRow[]>([]);
  const [relLoading, setRelLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRelLoading(true);
    setPredecessors([]);
    setSuccessors([]);
    getActivityRelationsAction(projectId, a.id)
      .then((data) => {
        if (!cancelled) {
          setPredecessors(data.predecessors);
          setSuccessors(data.successors);
        }
      })
      .catch(() => {})
      .finally(() => { if (!cancelled) setRelLoading(false); });
    return () => { cancelled = true; };
  }, [projectId, a.id]);

  return (
    <div
      style={{
        width: 380,
        flexShrink: 0,
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        background: "#fff",
        padding: "1.25rem",
        position: "sticky",
        top: "1rem",
        maxHeight: "calc(100vh - 6rem)",
        overflowY: "auto",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          marginBottom: "1rem",
        }}
      >
        <div>
          <code
            style={{
              fontSize: "0.85rem",
              background: "#f1f5f9",
              padding: "0.15rem 0.5rem",
              borderRadius: "4px",
            }}
          >
            {a.code}
          </code>
          <h3 style={{ fontSize: "1.1rem", marginTop: "0.35rem" }}>{a.name}</h3>
        </div>
        <button
          onClick={onClose}
          style={{
            background: "none",
            border: "none",
            fontSize: "1.2rem",
            cursor: "pointer",
            color: "#94a3b8",
            padding: "0.25rem",
          }}
        >
          x
        </button>
      </div>

      {/* Risk flag */}
      {a.isCritical && (
        <div
          style={{
            background: "#fef2f2",
            border: "1px solid #fca5a5",
            borderRadius: "8px",
            padding: "0.5rem 0.75rem",
            marginBottom: "1rem",
            fontSize: "0.8rem",
            color: "#991b1b",
            fontWeight: 600,
          }}
        >
          CRITICAL PATH — Zero float. Any delay here extends the project.
        </div>
      )}
      {risk.label === "Near-Critical" && (
        <div
          style={{
            background: "#fff7ed",
            border: "1px solid #fdba74",
            borderRadius: "8px",
            padding: "0.5rem 0.75rem",
            marginBottom: "1rem",
            fontSize: "0.8rem",
            color: "#9a3412",
            fontWeight: 600,
          }}
        >
          NEAR-CRITICAL — Only {a.totalFloat}d float remaining. Monitor closely.
        </div>
      )}
      {risk.label === "Low Float" && (
        <div
          style={{
            background: "#fffbeb",
            border: "1px solid #fcd34d",
            borderRadius: "8px",
            padding: "0.5rem 0.75rem",
            marginBottom: "1rem",
            fontSize: "0.8rem",
            color: "#92400e",
            fontWeight: 600,
          }}
        >
          LOW FLOAT — {a.totalFloat}d float. Potential risk if delayed.
        </div>
      )}

      {/* Progress Update Section */}
      <SectionHeader title="Progress Update" />

      <FieldGroup label="Status">
        <select
          value={a.status ?? "not_started"}
          onChange={(e) => {
            onEdit("status", e.target.value);
            if (e.target.value === "complete") onEdit("percentComplete", 100);
            else if (e.target.value === "not_started") onEdit("percentComplete", 0);
          }}
          style={selectStyle}
        >
          <option value="not_started">Not Started</option>
          <option value="in_progress">In Progress</option>
          <option value="complete">Complete</option>
        </select>
      </FieldGroup>

      <FieldGroup label="% Complete">
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={a.percentComplete ?? 0}
            onChange={(e) => onEdit("percentComplete", Number(e.target.value))}
            style={{ flex: 1 }}
          />
          <span style={{ fontWeight: 700, fontSize: "0.9rem", width: 40, textAlign: "right" }}>
            {Math.round(a.percentComplete ?? 0)}%
          </span>
        </div>
        {/* Progress bar */}
        <div
          style={{
            height: 6,
            background: "#e2e8f0",
            borderRadius: 3,
            marginTop: "0.35rem",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              height: "100%",
              width: `${a.percentComplete ?? 0}%`,
              background:
                (a.percentComplete ?? 0) >= 100
                  ? "#22c55e"
                  : (a.percentComplete ?? 0) > 0
                    ? "#3b82f6"
                    : "#e2e8f0",
              borderRadius: 3,
              transition: "width 0.2s",
            }}
          />
        </div>
      </FieldGroup>

      {/* Actual Dates */}
      <SectionHeader title="Actual Dates" />

      <FieldGroup label="Actual Start">
        <input
          type="date"
          value={a.actualStart ?? ""}
          onChange={(e) => onEdit("actualStart", e.target.value || null)}
          style={inputStyle}
        />
        {errors?.actualStart && <FieldError message={errors.actualStart} />}
      </FieldGroup>

      <FieldGroup label="Actual Finish">
        <input
          type="date"
          value={a.actualFinish ?? ""}
          onChange={(e) => onEdit("actualFinish", e.target.value || null)}
          style={inputStyle}
        />
        {errors?.actualFinish && <FieldError message={errors.actualFinish} />}
      </FieldGroup>

      {/* Forecast / Duration */}
      <SectionHeader title="Forecast" />

      <FieldGroup label="Remaining Duration (days)">
        <input
          type="number"
          min={0}
          value={a.duration ?? 0}
          onChange={(e) => onEdit("duration", Math.max(0, Number(e.target.value)))}
          style={inputStyle}
        />
      </FieldGroup>

      {/* CPM Schedule (read-only) */}
      <SectionHeader title="CPM Schedule (ES / EF / LS / LF)" />

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: "0.5rem",
          fontSize: "0.8rem",
          background: "#f8fafc",
          borderRadius: "8px",
          padding: "0.6rem",
        }}
      >
        <ReadonlyField label="Early Start (ES)" value={fmtDate(a.earlyStart)} />
        <ReadonlyField label="Early Finish (EF)" value={fmtDate(a.earlyFinish)} />
        <ReadonlyField label="Late Start (LS)" value={fmtDate(a.lateStart)} />
        <ReadonlyField label="Late Finish (LF)" value={fmtDate(a.lateFinish)} />
      </div>

      {/* Float */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: "0.5rem",
          fontSize: "0.8rem",
          marginTop: "0.5rem",
        }}
      >
        <ReadonlyField
          label="Total Float"
          value={a.totalFloat != null ? `${a.totalFloat}d` : null}
          highlight={a.totalFloat != null && a.totalFloat <= 0 ? "#dc2626" : undefined}
        />
        <ReadonlyField
          label="Free Float"
          value={a.freeFloat != null ? `${a.freeFloat}d` : null}
        />
      </div>

      {/* Planned / Baseline Dates */}
      <SectionHeader title="Planned Dates" />

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: "0.5rem",
          fontSize: "0.8rem",
        }}
      >
        <ReadonlyField label="Planned Start" value={fmtDate(a.plannedStart)} />
        <ReadonlyField label="Planned Finish" value={fmtDate(a.plannedFinish)} />
      </div>

      {/* Activity Info */}
      <SectionHeader title="Info" />
      <div style={{ fontSize: "0.8rem", color: "#64748b" }}>
        <div>
          <strong>Type:</strong> {a.activityType ?? "-"}
        </div>
        {a.constraintType && (
          <div>
            <strong>Constraint:</strong> {a.constraintType.toUpperCase()}{" "}
            {a.constraintDate ?? ""}
          </div>
        )}
      </div>

      {/* Predecessors & Successors */}
      <SectionHeader title={`Predecessors (${predecessors.length})`} />
      {relLoading ? (
        <div style={{ fontSize: "0.78rem", color: "#94a3b8" }}>Loading...</div>
      ) : predecessors.length === 0 ? (
        <div style={{ fontSize: "0.78rem", color: "#94a3b8" }}>None (start activity)</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {predecessors.map((p) => (
            <div
              key={p.id}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "4px 6px",
                background: "#f0fdf4",
                borderRadius: 4,
                fontSize: "0.75rem",
                border: "1px solid #dcfce7",
              }}
            >
              <span
                style={{
                  fontWeight: 700,
                  color: "#16a34a",
                  fontSize: "0.65rem",
                  background: "#dcfce7",
                  padding: "1px 4px",
                  borderRadius: 3,
                  flexShrink: 0,
                }}
              >
                {p.type}{p.lagDays ? `+${p.lagDays}d` : ""}
              </span>
              <code style={{ fontWeight: 600, color: "#0f172a", flexShrink: 0 }}>{p.code}</code>
              <span style={{ color: "#475569", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
            </div>
          ))}
        </div>
      )}

      <SectionHeader title={`Successors (${successors.length})`} />
      {relLoading ? (
        <div style={{ fontSize: "0.78rem", color: "#94a3b8" }}>Loading...</div>
      ) : successors.length === 0 ? (
        <div style={{ fontSize: "0.78rem", color: "#94a3b8" }}>None (finish activity)</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {successors.map((s) => (
            <div
              key={s.id}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "4px 6px",
                background: "#eff6ff",
                borderRadius: 4,
                fontSize: "0.75rem",
                border: "1px solid #dbeafe",
              }}
            >
              <span
                style={{
                  fontWeight: 700,
                  color: "#2563eb",
                  fontSize: "0.65rem",
                  background: "#dbeafe",
                  padding: "1px 4px",
                  borderRadius: 3,
                  flexShrink: 0,
                }}
              >
                {s.type}{s.lagDays ? `+${s.lagDays}d` : ""}
              </span>
              <code style={{ fontWeight: 600, color: "#0f172a", flexShrink: 0 }}>{s.code}</code>
              <span style={{ color: "#475569", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</span>
            </div>
          ))}
        </div>
      )}

      {/* Save Button */}
      <div style={{ marginTop: "1.25rem" }}>
        <button
          onClick={onSave}
          disabled={!hasEdits || saving}
          style={{
            width: "100%",
            padding: "0.6rem",
            borderRadius: "8px",
            border: "none",
            background: hasEdits ? "#0f172a" : "#e2e8f0",
            color: hasEdits ? "#fff" : "#94a3b8",
            fontWeight: 700,
            fontSize: "0.9rem",
            cursor: hasEdits ? "pointer" : "not-allowed",
          }}
        >
          {saving ? "Saving..." : hasEdits ? "Save Changes" : "No Changes"}
        </button>
      </div>
    </div>
  );
}

// ── Sub-components ───────────────────────────────

function SectionHeader({ title }: { title: string }) {
  return (
    <div
      style={{
        fontSize: "0.7rem",
        fontWeight: 700,
        textTransform: "uppercase",
        letterSpacing: "0.08em",
        color: "#64748b",
        marginTop: "1rem",
        marginBottom: "0.5rem",
        borderBottom: "1px solid #f1f5f9",
        paddingBottom: "0.25rem",
      }}
    >
      {title}
    </div>
  );
}

function FieldError({ message }: { message: string }) {
  return (
    <div
      role="alert"
      style={{ fontSize: "0.78rem", color: "#dc2626", fontWeight: 600, marginTop: "0.25rem" }}
    >
      {message}
    </div>
  );
}

function FieldGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: "0.65rem" }}>
      <label
        style={{
          display: "block",
          fontSize: "0.78rem",
          fontWeight: 600,
          color: "#475569",
          marginBottom: "0.2rem",
        }}
      >
        {label}
      </label>
      {children}
    </div>
  );
}

function ReadonlyField({ label, value, highlight }: { label: string; value?: string | null; highlight?: string }) {
  return (
    <div>
      <div style={{ color: "#94a3b8", fontSize: "0.7rem", fontWeight: 600 }}>{label}</div>
      <div style={{ fontWeight: 600, color: highlight ?? "#0f172a" }}>{value ?? "-"}</div>
    </div>
  );
}

// ── Styles ───────────────────────────────────────

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "0.4rem 0.6rem",
  border: "1px solid #cbd5e1",
  borderRadius: "6px",
  fontSize: "0.85rem",
  background: "#fff",
};

const selectStyle: React.CSSProperties = {
  ...inputStyle,
};
