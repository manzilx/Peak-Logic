"use client";

import { useState } from "react";
import { GanttChart } from "./gantt-chart";

interface GanttActivity {
  id: string;
  code: string;
  name: string;
  duration: number;
  plannedStart: string | null;
  earlyStart: string | null;
  earlyFinish: string | null;
  actualStart: string | null;
  actualFinish: string | null;
  status: string;
  isCritical: boolean;
  percentComplete: number;
  wbsId?: string | null;
}

interface GanttDependency {
  id: string;
  predecessorId: string;
  successorId: string;
  type: string;
  lagDays: number;
}

type CriticalFilter = "all" | "critical" | "non-critical";
type StatusFilter = "all" | "not_started" | "in_progress" | "complete";

interface GanttPageClientProps {
  activities: GanttActivity[];
  dependencies: GanttDependency[];
  total: number;
}

export function GanttPageClient({ activities, dependencies, total }: GanttPageClientProps) {
  const [criticalFilter, setCriticalFilter] = useState<CriticalFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [searchTerm, setSearchTerm] = useState("");

  // Apply filters
  let filtered = activities;

  if (criticalFilter === "critical") {
    filtered = filtered.filter((a) => a.isCritical);
  } else if (criticalFilter === "non-critical") {
    filtered = filtered.filter((a) => !a.isCritical);
  }

  if (statusFilter !== "all") {
    filtered = filtered.filter((a) => a.status === statusFilter);
  }

  if (searchTerm.trim()) {
    const term = searchTerm.toLowerCase();
    filtered = filtered.filter(
      (a) => a.code.toLowerCase().includes(term) || a.name.toLowerCase().includes(term)
    );
  }

  // Filter dependencies to only include those between visible activities
  const visibleIds = new Set(filtered.map((a) => a.id));
  const filteredDeps = dependencies.filter(
    (d) => visibleIds.has(d.predecessorId) && visibleIds.has(d.successorId)
  );

  const criticalCount = activities.filter((a) => a.isCritical).length;
  const nonCriticalCount = activities.length - criticalCount;

  const filterBtnStyle = (active: boolean): React.CSSProperties => ({
    padding: "6px 14px",
    borderRadius: 6,
    border: active ? "2px solid #0f172a" : "1px solid #cbd5e1",
    background: active ? "#0f172a" : "#fff",
    color: active ? "#fff" : "#334155",
    fontSize: 12,
    fontWeight: active ? 700 : 500,
    cursor: "pointer",
    transition: "all 0.15s ease",
  });

  return (
    <>
      {/* Filter toolbar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          marginBottom: 16,
          flexWrap: "wrap",
        }}
      >
        {/* Criticality filter */}
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: "#64748b", marginRight: 4 }}>PATH:</span>
          <button type="button" style={filterBtnStyle(criticalFilter === "all")} onClick={() => setCriticalFilter("all")}>
            All ({activities.length})
          </button>
          <button type="button" style={filterBtnStyle(criticalFilter === "critical")} onClick={() => setCriticalFilter("critical")}>
            <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: "#dc2626", marginRight: 6 }} />
            Critical ({criticalCount})
          </button>
          <button type="button" style={filterBtnStyle(criticalFilter === "non-critical")} onClick={() => setCriticalFilter("non-critical")}>
            Non-Critical ({nonCriticalCount})
          </button>
        </div>

        {/* Divider */}
        <div style={{ width: 1, height: 24, background: "#e2e8f0" }} />

        {/* Status filter */}
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: "#64748b", marginRight: 4 }}>STATUS:</span>
          <button type="button" style={filterBtnStyle(statusFilter === "all")} onClick={() => setStatusFilter("all")}>
            All
          </button>
          <button type="button" style={filterBtnStyle(statusFilter === "not_started")} onClick={() => setStatusFilter("not_started")}>
            Not Started
          </button>
          <button type="button" style={filterBtnStyle(statusFilter === "in_progress")} onClick={() => setStatusFilter("in_progress")}>
            In Progress
          </button>
          <button type="button" style={filterBtnStyle(statusFilter === "complete")} onClick={() => setStatusFilter("complete")}>
            Complete
          </button>
        </div>

        {/* Divider */}
        <div style={{ width: 1, height: 24, background: "#e2e8f0" }} />

        {/* Search */}
        <input
          type="text"
          placeholder="Search activities..."
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          style={{
            padding: "6px 12px",
            borderRadius: 6,
            border: "1px solid #cbd5e1",
            fontSize: 12,
            width: 200,
            outline: "none",
          }}
        />

        {/* Results count */}
        <span style={{ fontSize: 12, color: "#64748b", marginLeft: "auto" }}>
          Showing {filtered.length} of {total} activities
        </span>
      </div>

      <GanttChart activities={filtered} dependencies={filteredDeps} />
    </>
  );
}
