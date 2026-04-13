"use client";

import { useState } from "react";

// ── Types ────────────────────────────────────

interface AssignmentRow {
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
}

interface ResourceWithAssignments {
  id: string;
  name: string;
  resourceType: string;
  maxUnits: number;
  costPerHour: number;
  assignmentCount: number;
  assignments: AssignmentRow[];
}

// ── Helpers ──────────────────────────────────

function fmtDate(d: string | null): string {
  if (!d) return "-";
  try {
    const dt = new Date(d + "T00:00:00");
    const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    return `${String(dt.getDate()).padStart(2, "0")}-${months[dt.getMonth()]}-${String(dt.getFullYear()).slice(2)}`;
  } catch { return d; }
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

function fmtCurrency(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toLocaleString()}`;
}

function statusLabel(s: string): string {
  return s === "not_started" ? "Not Started" : s === "in_progress" ? "In Progress" : "Complete";
}

function typeBadge(t: string) {
  const styles: Record<string, { bg: string; border: string; color: string }> = {
    labor: { bg: "#eff6ff", border: "#3b82f6", color: "#1d4ed8" },
    equipment: { bg: "#fef3c7", border: "#f59e0b", color: "#92400e" },
    material: { bg: "#f0fdf4", border: "#22c55e", color: "#15803d" },
  };
  const s = styles[t] ?? { bg: "#f1f5f9", border: "#94a3b8", color: "#475569" };
  return (
    <span style={{
      display: "inline-flex",
      borderRadius: "999px",
      padding: "0.2rem 0.6rem",
      fontSize: "0.7rem",
      fontWeight: 700,
      border: `1px solid ${s.border}`,
      background: s.bg,
      color: s.color,
      textTransform: "uppercase",
    }}>
      {t}
    </span>
  );
}

// ── Component ────────────────────────────────

export function ResourceDashboard({ resources: raw }: { resources: unknown[] }) {
  const resources = raw as ResourceWithAssignments[];
  const [filter, setFilter] = useState<"all" | "labor" | "equipment" | "material">("all");
  const [search, setSearch] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

  // ── Aggregate KPIs ──
  const labor = resources.filter(r => r.resourceType === "labor");
  const equipment = resources.filter(r => r.resourceType === "equipment");
  const material = resources.filter(r => r.resourceType === "material");

  // Manhours = sum(units * duration * 8hrs) for each assignment on labor resources
  const laborManhours = labor.reduce((total, r) =>
    total + r.assignments.reduce((s, a) => s + (a.units * a.duration * 8.5), 0), 0);

  // Engineering manhours: filter labor resources whose name contains "Engineer" or "Design"
  const enggResources = labor.filter(r =>
    /engineer|design|document/i.test(r.name));
  const enggManhours = enggResources.reduce((total, r) =>
    total + r.assignments.reduce((s, a) => s + (a.units * a.duration * 8.5), 0), 0);

  // Total labor cost
  const laborTotalCost = labor.reduce((total, r) =>
    total + r.assignments.reduce((s, a) => s + a.cost, 0), 0);

  // Total material cost
  const materialTotalCost = material.reduce((total, r) =>
    total + r.assignments.reduce((s, a) => s + a.cost, 0), 0);

  // Equipment cost
  const equipTotalCost = equipment.reduce((total, r) =>
    total + r.assignments.reduce((s, a) => s + a.cost, 0), 0);

  // Grand total
  const grandTotal = laborTotalCost + materialTotalCost + equipTotalCost;

  // ── Filtering ──
  const filtered = resources.filter(r => {
    if (filter !== "all" && r.resourceType !== filter) return false;
    if (search) {
      const q = search.toLowerCase();
      const nameMatch = r.name.toLowerCase().includes(q);
      const actMatch = r.assignments.some(a =>
        a.activityCode.toLowerCase().includes(q) || a.activityName.toLowerCase().includes(q));
      if (!nameMatch && !actMatch) return false;
    }
    return true;
  });

  function toggleExpand(id: string) {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  // ── KPI Cards ──
  const kpis = [
    {
      label: "Total Labour Manhours",
      value: fmtNum(laborManhours),
      sub: `${labor.length} crews`,
      color: "#1d4ed8",
      filterTo: "labor" as const,
    },
    {
      label: "Engg. Manhours",
      value: fmtNum(enggManhours),
      sub: `${enggResources.length} disciplines`,
      color: "#7c3aed",
      filterTo: "labor" as const,
    },
    {
      label: "Labour Cost",
      value: fmtCurrency(laborTotalCost),
      sub: `Rate avg: ${labor.length > 0 ? fmtCurrency(laborTotalCost / Math.max(laborManhours, 1)) + "/hr" : "-"}`,
      color: "#0369a1",
      filterTo: "labor" as const,
    },
    {
      label: "Material Cost",
      value: fmtCurrency(materialTotalCost),
      sub: `${material.length} packages`,
      color: "#15803d",
      filterTo: "material" as const,
    },
    {
      label: "Equipment Cost",
      value: fmtCurrency(equipTotalCost),
      sub: `${equipment.length} items`,
      color: "#92400e",
      filterTo: "equipment" as const,
    },
    {
      label: "Total Project Cost",
      value: fmtCurrency(grandTotal),
      sub: `${resources.reduce((s, r) => s + r.assignmentCount, 0)} assignments`,
      color: "#0f172a",
      filterTo: "all" as const,
    },
  ];

  return (
    <>
      {/* KPI Summary */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "0.65rem", marginBottom: "1rem" }}>
        {kpis.map((kpi) => (
          <button
            key={kpi.label}
            onClick={() => setFilter(kpi.filterTo)}
            style={{
              background: filter === kpi.filterTo && filter !== "all" ? "#f8fafc" : "#fff",
              border: filter === kpi.filterTo && filter !== "all" ? `2px solid ${kpi.color}` : "1px solid #e2e8f0",
              borderRadius: "10px",
              padding: "0.85rem 1rem",
              textAlign: "left",
              cursor: "pointer",
              transition: "border 0.15s",
            }}
          >
            <div style={{ fontSize: "0.7rem", fontWeight: 600, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.04em" }}>
              {kpi.label}
            </div>
            <div style={{ fontSize: "1.35rem", fontWeight: 800, color: kpi.color, marginTop: "0.2rem" }}>
              {kpi.value}
            </div>
            <div style={{ fontSize: "0.75rem", color: "#94a3b8", marginTop: "0.1rem" }}>
              {kpi.sub}
            </div>
          </button>
        ))}
      </div>

      {/* Search + filter bar */}
      <div style={{ display: "flex", gap: "0.5rem", marginBottom: "1rem", alignItems: "center" }}>
        <div style={{ position: "relative", flex: 1, maxWidth: 400 }}>
          <input
            type="text"
            placeholder="Search resource or activity..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ width: "100%", paddingLeft: "2rem" }}
          />
          <span style={{
            position: "absolute", left: "0.65rem", top: "50%", transform: "translateY(-50%)",
            color: "#94a3b8", fontSize: "0.85rem", pointerEvents: "none",
          }}>
            {"\u2315"}
          </span>
        </div>

        {(["all", "labor", "equipment", "material"] as const).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            style={{
              padding: "0.4rem 0.8rem",
              borderRadius: "8px",
              border: filter === f ? "1px solid #0f172a" : "1px solid #e2e8f0",
              background: filter === f ? "#0f172a" : "#fff",
              color: filter === f ? "#fff" : "#475569",
              fontWeight: 600,
              fontSize: "0.8rem",
              cursor: "pointer",
            }}
          >
            {f === "all" ? `All (${resources.length})` : `${f.charAt(0).toUpperCase() + f.slice(1)} (${resources.filter(r => r.resourceType === f).length})`}
          </button>
        ))}
      </div>

      <div className="muted" style={{ fontSize: "0.8rem", marginBottom: "0.75rem" }}>
        Showing <strong>{filtered.length}</strong> of {resources.length} resources
        {search && <> matching &quot;<strong>{search}</strong>&quot;</>}
      </div>

      {/* Resource list */}
      <div style={{ display: "flex", flexDirection: "column", gap: "0.65rem" }}>
        {filtered.map((r) => {
          const isExpanded = expandedIds.has(r.id);
          const totalCost = r.assignments.reduce((s, a) => s + a.cost, 0);
          const totalManhours = r.resourceType === "labor"
            ? r.assignments.reduce((s, a) => s + (a.units * a.duration * 8.5), 0)
            : 0;

          return (
            <div key={r.id} className="card" style={{ padding: "0.85rem 1rem" }}>
              {/* Header row — clickable to expand */}
              <div
                onClick={() => r.assignments.length > 0 && toggleExpand(r.id)}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  cursor: r.assignments.length > 0 ? "pointer" : "default",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                  {r.assignments.length > 0 && (
                    <span style={{ fontSize: "0.7rem", color: "#94a3b8", width: 14 }}>
                      {isExpanded ? "\u25BC" : "\u25B6"}
                    </span>
                  )}
                  {typeBadge(r.resourceType)}
                  <strong style={{ fontSize: "0.9rem" }}>{r.name}</strong>
                </div>
                <div style={{ display: "flex", gap: "1.25rem", fontSize: "0.78rem", color: "#64748b", alignItems: "center" }}>
                  {r.resourceType === "labor" && totalManhours > 0 && (
                    <span><strong style={{ color: "#1d4ed8" }}>{fmtNum(totalManhours)}</strong> manhrs</span>
                  )}
                  {totalCost > 0 && (
                    <span><strong style={{ color: "#15803d" }}>{fmtCurrency(totalCost)}</strong></span>
                  )}
                  <span>Max: <strong>{r.maxUnits}</strong></span>
                  <span style={{ fontWeight: 700, color: "#0f172a" }}>{r.assignmentCount} activities</span>
                </div>
              </div>

              {/* Expanded assignments table */}
              {isExpanded && r.assignments.length > 0 && (
                <div style={{ overflowX: "auto", marginTop: "0.65rem" }}>
                  <table className="data-table" style={{ fontSize: "0.78rem" }}>
                    <thead>
                      <tr>
                        <th>Code</th>
                        <th>Activity Name</th>
                        <th style={{ width: 40 }}>Dur</th>
                        <th>Status</th>
                        <th>ES</th>
                        <th>EF</th>
                        <th style={{ width: 50 }}>Units</th>
                        <th style={{ width: 50 }}>Manhrs</th>
                        <th style={{ width: 70 }}>Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.assignments.map((a) => {
                        const manhrs = r.resourceType === "labor" ? a.units * a.duration * 8.5 : 0;
                        return (
                          <tr key={a.id}>
                            <td><code>{a.activityCode}</code></td>
                            <td style={{ maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.activityName}</td>
                            <td>{a.duration}</td>
                            <td>
                              <span style={{
                                fontSize: "0.7rem", fontWeight: 600, padding: "0.1rem 0.35rem", borderRadius: "999px",
                                background: a.status === "complete" ? "#f0fdf4" : a.status === "in_progress" ? "#eff6ff" : "#f1f5f9",
                                color: a.status === "complete" ? "#15803d" : a.status === "in_progress" ? "#1d4ed8" : "#475569",
                                border: `1px solid ${a.status === "complete" ? "#22c55e" : a.status === "in_progress" ? "#3b82f6" : "#94a3b8"}`,
                              }}>
                                {statusLabel(a.status)}
                              </span>
                            </td>
                            <td style={{ fontSize: "0.75rem", whiteSpace: "nowrap" }}>{fmtDate(a.earlyStart)}</td>
                            <td style={{ fontSize: "0.75rem", whiteSpace: "nowrap" }}>{fmtDate(a.earlyFinish)}</td>
                            <td style={{ fontWeight: 600 }}>{a.units}</td>
                            <td style={{ fontWeight: 600, color: "#1d4ed8" }}>{manhrs > 0 ? fmtNum(manhrs) : "-"}</td>
                            <td>{a.cost > 0 ? fmtCurrency(a.cost) : "-"}</td>
                          </tr>
                        );
                      })}
                      {/* Totals row */}
                      <tr style={{ fontWeight: 700, background: "#f8fafc", borderTop: "2px solid #e2e8f0" }}>
                        <td colSpan={6} style={{ textAlign: "right" }}>Total</td>
                        <td>{r.assignments.reduce((s, a) => s + a.units, 0)}</td>
                        <td style={{ color: "#1d4ed8" }}>{totalManhours > 0 ? fmtNum(totalManhours) : "-"}</td>
                        <td style={{ color: "#15803d" }}>{totalCost > 0 ? fmtCurrency(totalCost) : "-"}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}
