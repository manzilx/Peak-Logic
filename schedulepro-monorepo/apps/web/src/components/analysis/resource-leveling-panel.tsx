"use client";

import { useState } from "react";
import { Button } from "@schedulepro/ui";
import { aiLevelingAction, type LevelingRecommendation } from "../../app/(workspace)/projects/[projectId]/resource-leveling/actions";

// ── Types ────────────────────────────────────

interface Assignment {
  id: string;
  units: number;
  cost: number;
  activityId: string;
  activityCode: string;
  activityName: string;
  duration: number;
  earlyStart: string | null;
  earlyFinish: string | null;
  status: string;
  totalFloat: number | null;
  isCritical: boolean;
}

interface ResourceWithAssignments {
  id: string;
  name: string;
  resourceType: string;
  maxUnits: number;
  costPerHour: number;
  assignmentCount: number;
  assignments: Assignment[];
}

interface OverallocationRow {
  resource: ResourceWithAssignments;
  peakDemand: number;
  capacity: number;
  overallocationPct: number;
  peakDate: string;
  conflictingActivities: { code: string; name: string; units: number }[];
}

interface ResourceLevelingPanelProps {
  projectId: string;
  projectName: string;
  resources: ResourceWithAssignments[];
}

// ── Date helpers ─────────────────────────────

function toDate(s: string): Date {
  return new Date(s + "T00:00:00");
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

function fmtDate(d: Date | string): string {
  const dt = typeof d === "string" ? toDate(d) : d;
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${String(dt.getDate()).padStart(2, "0")}-${months[dt.getMonth()]}-${String(dt.getFullYear()).slice(2)}`;
}

function dateKey(d: Date): string {
  return d.toISOString().split("T")[0];
}

// ── Overallocation analysis ──────────────────

function analyzeResourceOverallocations(resources: ResourceWithAssignments[]): OverallocationRow[] {
  const results: OverallocationRow[] = [];

  for (const res of resources) {
    if (res.maxUnits <= 0 || res.assignments.length === 0) continue;

    const dailyDemand = new Map<string, { total: number; activities: { code: string; name: string; units: number }[] }>();

    for (const a of res.assignments) {
      if (!a.earlyStart || !a.earlyFinish || a.status === "complete") continue;
      if (a.duration <= 0) continue;

      const start = toDate(a.earlyStart);
      const end = toDate(a.earlyFinish);

      for (let d = new Date(start); d <= end; d = addDays(d, 1)) {
        const key = dateKey(d);
        const entry = dailyDemand.get(key) ?? { total: 0, activities: [] };
        entry.total += a.units;
        entry.activities.push({ code: a.activityCode, name: a.activityName, units: a.units });
        dailyDemand.set(key, entry);
      }
    }

    let peakDay = "";
    let peakDemand = 0;
    let peakActivities: { code: string; name: string; units: number }[] = [];

    for (const [day, entry] of dailyDemand) {
      if (entry.total > peakDemand) {
        peakDemand = entry.total;
        peakDay = day;
        peakActivities = entry.activities;
      }
    }

    if (peakDemand > res.maxUnits) {
      results.push({
        resource: res,
        peakDemand,
        capacity: res.maxUnits,
        overallocationPct: Math.round(((peakDemand - res.maxUnits) / res.maxUnits) * 100),
        peakDate: peakDay,
        conflictingActivities: peakActivities,
      });
    }
  }

  return results.sort((a, b) => b.overallocationPct - a.overallocationPct);
}

// ── Severity badge colors ────────────────────

const severityStyles: Record<string, { bg: string; color: string; border: string }> = {
  critical: { bg: "#fef2f2", color: "#dc2626", border: "#fca5a5" },
  high:     { bg: "#fff7ed", color: "#ea580c", border: "#fdba74" },
  medium:   { bg: "#fefce8", color: "#ca8a04", border: "#fde047" },
  low:      { bg: "#f0fdf4", color: "#16a34a", border: "#86efac" },
};

const actionLabels: Record<string, { label: string; color: string }> = {
  shift:           { label: "Shift Forward", color: "#2563eb" },
  split:           { label: "Split Activity", color: "#7c3aed" },
  reduce_units:    { label: "Reduce Units", color: "#ea580c" },
  reassign:        { label: "Reassign", color: "#0891b2" },
  extend_duration: { label: "Extend Duration", color: "#ca8a04" },
};

const priorityColors: Record<string, string> = {
  high: "#dc2626",
  medium: "#ea580c",
  low: "#16a34a",
};

// ── Component ────────────────────────────────

export function ResourceLevelingPanel({ projectId, projectName, resources }: ResourceLevelingPanelProps) {
  const [overallocations] = useState<OverallocationRow[]>(() =>
    analyzeResourceOverallocations(resources)
  );
  const [aiResult, setAiResult] = useState<LevelingRecommendation | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"overallocations" | "ai-recommendations">("overallocations");

  const totalAssignments = resources.reduce((s, r) => s + r.assignmentCount, 0);
  const shiftableCount = resources.reduce((s, r) =>
    s + r.assignments.filter(a => !a.isCritical && (a.totalFloat ?? 0) > 0 && a.status !== "complete").length, 0);

  async function runAiLeveling() {
    setIsAnalyzing(true);
    setError(null);

    try {
      const result = await aiLevelingAction({
        projectName,
        overallocations: overallocations.map((o) => ({
          resourceName: o.resource.name,
          resourceType: o.resource.resourceType,
          capacity: o.capacity,
          peakDemand: o.peakDemand,
          peakDate: o.peakDate,
          overallocationPct: o.overallocationPct,
          conflictingActivities: o.conflictingActivities,
        })),
        resources: resources
          .filter((r) => r.assignments.length > 0)
          .map((r) => ({
            name: r.name,
            resourceType: r.resourceType,
            maxUnits: r.maxUnits,
            assignmentCount: r.assignmentCount,
            assignments: r.assignments.map((a) => ({
              activityCode: a.activityCode,
              activityName: a.activityName,
              duration: a.duration,
              earlyStart: a.earlyStart,
              earlyFinish: a.earlyFinish,
              units: a.units,
              totalFloat: a.totalFloat,
              isCritical: a.isCritical,
              status: a.status,
            })),
          })),
      });

      setAiResult(result);
      setActiveTab("ai-recommendations");
    } catch (e) {
      setError(e instanceof Error ? e.message : "AI analysis failed");
    } finally {
      setIsAnalyzing(false);
    }
  }

  return (
    <>
      {/* Summary Cards */}
      <div className="row" style={{ gap: "1rem", marginBottom: "1.5rem" }}>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "2rem", fontWeight: 700, color: overallocations.length > 0 ? "#dc2626" : "#16a34a" }}>
            {overallocations.length}
          </div>
          <div className="muted">Overallocated Resources</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "2rem", fontWeight: 700 }}>{resources.length}</div>
          <div className="muted">Total Resources</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "2rem", fontWeight: 700 }}>{totalAssignments}</div>
          <div className="muted">Total Assignments</div>
        </div>
        <div className="card" style={{ flex: 1, textAlign: "center" }}>
          <div style={{ fontSize: "2rem", fontWeight: 700 }}>{shiftableCount}</div>
          <div className="muted">Shiftable (with float)</div>
        </div>
      </div>

      {/* Action bar */}
      {overallocations.length > 0 && (
        <div style={{ display: "flex", gap: "0.75rem", alignItems: "center", marginBottom: "1.5rem" }}>
          <Button onClick={() => void runAiLeveling()} disabled={isAnalyzing}>
            {isAnalyzing ? "AI Analyzing..." : "Analyze with AI"}
          </Button>
          {isAnalyzing && (
            <span className="muted" style={{ fontSize: "0.85rem" }}>
              Analyzing {overallocations.length} overallocated resources with {totalAssignments} assignments...
            </span>
          )}
          {error && <span className="error-text" style={{ fontSize: "0.85rem" }}>{error}</span>}
        </div>
      )}

      {/* AI Summary Banner */}
      {aiResult && (
        <div className="card" style={{
          marginBottom: "1.5rem",
          borderLeft: "4px solid #7c3aed",
          background: "#faf5ff",
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.5rem" }}>
            <span style={{ fontSize: "1rem" }}>AI</span>
            <strong style={{ color: "#7c3aed" }}>Resource Leveling Analysis</strong>
          </div>
          <p style={{ margin: 0, fontSize: "0.9rem", lineHeight: 1.6 }}>{aiResult.summary}</p>
          {aiResult.projectImpact && (
            <p style={{ margin: "0.5rem 0 0", fontSize: "0.85rem", color: "#6b21a8", fontWeight: 600 }}>
              Project Impact: {aiResult.projectImpact}
            </p>
          )}
        </div>
      )}

      {/* Tabs */}
      {overallocations.length > 0 && (
        <div style={{ display: "flex", gap: "0", marginBottom: "1rem", borderBottom: "2px solid #e2e8f0" }}>
          <button
            onClick={() => setActiveTab("overallocations")}
            style={{
              padding: "0.6rem 1.2rem",
              border: "none",
              background: "none",
              fontWeight: 600,
              fontSize: "0.85rem",
              cursor: "pointer",
              borderBottom: activeTab === "overallocations" ? "2px solid #0f172a" : "2px solid transparent",
              color: activeTab === "overallocations" ? "#0f172a" : "#94a3b8",
              marginBottom: "-2px",
            }}
          >
            Overallocations ({overallocations.length})
          </button>
          {aiResult && (
            <button
              onClick={() => setActiveTab("ai-recommendations")}
              style={{
                padding: "0.6rem 1.2rem",
                border: "none",
                background: "none",
                fontWeight: 600,
                fontSize: "0.85rem",
                cursor: "pointer",
                borderBottom: activeTab === "ai-recommendations" ? "2px solid #7c3aed" : "2px solid transparent",
                color: activeTab === "ai-recommendations" ? "#7c3aed" : "#94a3b8",
                marginBottom: "-2px",
              }}
            >
              AI Recommendations ({aiResult.recommendations.length})
            </button>
          )}
        </div>
      )}

      {/* Overallocation Table */}
      {activeTab === "overallocations" && overallocations.length > 0 && (
        <div className="card" style={{ marginBottom: "1.5rem" }}>
          <h3 style={{ marginBottom: "0.5rem" }}>Overallocation Analysis</h3>
          <p className="muted" style={{ marginBottom: "0.75rem", fontSize: "0.85rem" }}>
            {overallocations.length} resource{overallocations.length !== 1 ? "s" : ""} exceed capacity based on actual assignment data and schedule dates.
          </p>
          <div style={{ overflowX: "auto" }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Resource</th>
                  <th>Type</th>
                  <th>Capacity</th>
                  <th>Peak Demand</th>
                  <th>Peak Date</th>
                  <th>Overallocation</th>
                  <th>Conflicting Activities</th>
                </tr>
              </thead>
              <tbody>
                {overallocations.map((row) => (
                  <tr key={row.resource.id}>
                    <td><strong>{row.resource.name}</strong></td>
                    <td><code>{row.resource.resourceType}</code></td>
                    <td>{row.capacity}</td>
                    <td>
                      <span style={{ color: "#dc2626", fontWeight: 600 }}>{row.peakDemand}</span>
                    </td>
                    <td style={{ whiteSpace: "nowrap", fontSize: "0.85rem" }}>{fmtDate(row.peakDate)}</td>
                    <td>
                      <span className="status-badge" style={{
                        background: row.overallocationPct > 50 ? "#fecaca" : "#fef3c7",
                        color: row.overallocationPct > 50 ? "#dc2626" : "#d97706",
                      }}>
                        +{row.overallocationPct}%
                      </span>
                    </td>
                    <td>
                      {row.conflictingActivities.slice(0, 4).map((a, i) => (
                        <span key={i} style={{ marginRight: 4 }}>
                          <code style={{ fontSize: 11 }}>{a.code}</code>
                          <span className="muted" style={{ fontSize: 10 }}> ({a.units}u)</span>
                        </span>
                      ))}
                      {row.conflictingActivities.length > 4 && (
                        <span className="muted"> +{row.conflictingActivities.length - 4} more</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* AI Recommendations Tab */}
      {activeTab === "ai-recommendations" && aiResult && (
        <>
          {/* Resource severity assessment */}
          <div className="card" style={{ marginBottom: "1rem" }}>
            <h3 style={{ marginBottom: "0.75rem" }}>Resource Severity Assessment</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
              {aiResult.overallocatedResources.map((r, i) => {
                const sev = severityStyles[r.severity] ?? severityStyles.medium;
                return (
                  <div key={i} style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "0.75rem",
                    padding: "0.6rem 0.8rem",
                    borderRadius: "8px",
                    border: `1px solid ${sev.border}`,
                    background: sev.bg,
                  }}>
                    <span style={{
                      display: "inline-flex",
                      borderRadius: "999px",
                      padding: "0.15rem 0.5rem",
                      fontSize: "0.7rem",
                      fontWeight: 700,
                      color: sev.color,
                      border: `1px solid ${sev.border}`,
                      textTransform: "uppercase",
                      flexShrink: 0,
                    }}>
                      {r.severity}
                    </span>
                    <div>
                      <strong style={{ fontSize: "0.85rem" }}>{r.resourceName}</strong>
                      <p style={{ margin: "0.2rem 0 0", fontSize: "0.8rem", color: "#475569", lineHeight: 1.5 }}>
                        {r.explanation}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Recommendations table */}
          <div className="card" style={{ marginBottom: "1rem" }}>
            <h3 style={{ marginBottom: "0.75rem" }}>Leveling Recommendations</h3>
            <div style={{ overflowX: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Priority</th>
                    <th>Activity</th>
                    <th>Resource</th>
                    <th>Action</th>
                    <th>Shift</th>
                    <th>Explanation</th>
                  </tr>
                </thead>
                <tbody>
                  {aiResult.recommendations.map((rec, i) => {
                    const act = actionLabels[rec.action] ?? { label: rec.action, color: "#475569" };
                    return (
                      <tr key={i}>
                        <td>
                          <span style={{
                            fontWeight: 700,
                            fontSize: "0.75rem",
                            color: priorityColors[rec.priority] ?? "#475569",
                            textTransform: "uppercase",
                          }}>
                            {rec.priority}
                          </span>
                        </td>
                        <td>
                          <strong>{rec.activityCode}</strong>
                          <br />
                          <span className="muted" style={{ fontSize: "0.8rem" }}>{rec.activityName}</span>
                        </td>
                        <td style={{ fontSize: "0.85rem" }}>{rec.resourceName}</td>
                        <td>
                          <span style={{
                            display: "inline-flex",
                            padding: "0.15rem 0.45rem",
                            borderRadius: "999px",
                            fontSize: "0.7rem",
                            fontWeight: 700,
                            color: act.color,
                            border: `1px solid ${act.color}`,
                            background: "#fff",
                          }}>
                            {act.label}
                          </span>
                        </td>
                        <td>
                          {rec.shiftDays != null && rec.shiftDays > 0 ? (
                            <span style={{ color: "#2563eb", fontWeight: 600 }}>+{rec.shiftDays}d</span>
                          ) : (
                            <span className="muted">-</span>
                          )}
                        </td>
                        <td style={{ fontSize: "0.8rem", maxWidth: 320, lineHeight: 1.4 }}>
                          {rec.explanation}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Risks */}
          {aiResult.risks.length > 0 && (
            <div className="card" style={{
              marginBottom: "1rem",
              borderLeft: "4px solid #f59e0b",
              background: "#fffbeb",
            }}>
              <h3 style={{ marginBottom: "0.5rem", color: "#92400e" }}>Risks</h3>
              <ul style={{ margin: 0, paddingLeft: "1.2rem" }}>
                {aiResult.risks.map((risk, i) => (
                  <li key={i} style={{ fontSize: "0.85rem", lineHeight: 1.6, color: "#78350f" }}>
                    {risk}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      {/* Empty states */}
      {overallocations.length === 0 && resources.length > 0 && (
        <div className="card" style={{ marginBottom: "1.5rem" }}>
          <div className="empty-state">
            <h3>No Overallocations Detected</h3>
            <p>
              All {resources.length} resources are within capacity across {totalAssignments} assignments.
              No leveling needed.
            </p>
          </div>
        </div>
      )}

      {resources.length === 0 && (
        <div className="card" style={{ marginBottom: "1.5rem" }}>
          <div className="empty-state">
            <h3>No Resources</h3>
            <p>Import a schedule with resources to use resource leveling.</p>
          </div>
        </div>
      )}
    </>
  );
}
