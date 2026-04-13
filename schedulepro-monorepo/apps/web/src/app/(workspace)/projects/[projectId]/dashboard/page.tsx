import Link from "next/link";
import { getApiClient } from "../../../../../lib/api/client";

interface DashboardPageProps {
  params: Promise<{ projectId: string }>;
}

type ProjectStats = {
  id: string;
  name: string;
  status: string;
  startDate: string | null;
  finishDate: string | null;
  totalActivities: number;
  criticalCount: number;
  nearCriticalCount: number;
  completeCount: number;
  inProgressCount: number;
  notStartedCount: number;
  percentComplete: number;
  projectFinish: string | null;
};

function fmtDate(d: string | null | undefined) {
  if (!d) return "–";
  try {
    return new Date(d).toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "2-digit",
    });
  } catch {
    return d;
  }
}

function progressColor(pct: number) {
  if (pct >= 80) return "#16a34a";
  if (pct >= 40) return "#f59e0b";
  return "#3b82f6";
}

export default async function ProjectDashboardPage({
  params,
}: DashboardPageProps) {
  const { projectId } = await params;
  const api = getApiClient();

  let projects: Array<{
    id: string;
    name: string;
    status: string;
    startDate?: string | null;
    finishDate?: string | null;
  }> = [];
  const projectStatsMap: Record<string, ProjectStats> = {};
  let currentProject: ProjectStats | null = null;
  let baselines: Array<{
    id: string;
    name: string;
    baselineType: string;
    isActive: boolean;
    approvedBy: string | null;
    activityCount?: number;
    createdAt: string;
  }> = [];
  let error: string | null = null;

  try {
    [projects, baselines] = await Promise.all([
      api.getProjects(),
      api.listBaselines(projectId).catch(() => []),
    ]);

    const statsPromises = projects.map(async (p) => {
      try {
        const stats = await api.getActivityStats(p.id);
        let projectFinish: string | null = null;
        try {
          const jobs = await api.listComputeJobs(p.id);
          const cpmJob = jobs.find(
            (j) => j.type === "cpm" && j.status === "completed"
          );
          const result = cpmJob?.result as { projectFinish?: string } | null | undefined;
          projectFinish = result?.projectFinish ?? null;
        } catch {
          // swallow — projectFinish stays null
        }

        return {
          id: p.id,
          name: p.name,
          status: p.status,
          startDate: p.startDate ?? null,
          finishDate: p.finishDate ?? null,
          projectFinish,
          ...stats,
        };
      } catch {
        return {
          id: p.id,
          name: p.name,
          status: p.status,
          startDate: p.startDate ?? null,
          finishDate: p.finishDate ?? null,
          totalActivities: 0,
          criticalCount: 0,
          nearCriticalCount: 0,
          completeCount: 0,
          inProgressCount: 0,
          notStartedCount: 0,
          percentComplete: 0,
          projectFinish: null,
        };
      }
    });

    const allStats = await Promise.all(statsPromises);
    for (const s of allStats) {
      projectStatsMap[s.id] = s;
      if (s.id === projectId) currentProject = s;
    }
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load dashboard data";
  }

  const allProjects = Object.values(projectStatsMap);
  const totalActs = allProjects.reduce((s, p) => s + p.totalActivities, 0);
  const totalCritical = allProjects.reduce((s, p) => s + p.criticalCount, 0);
  const totalComplete = allProjects.reduce((s, p) => s + p.completeCount, 0);
  const overallPct = totalActs > 0 ? Math.round((totalComplete / totalActs) * 100) : 0;

  return (
    <>
      <div className="page-header">
        <h1>Dashboard</h1>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <>
          {/* ── Portfolio Summary ── */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12, marginBottom: 20 }}>
            <SummaryCard label="Total Projects" value={String(projects.length)} />
            <SummaryCard label="Total Activities" value={totalActs.toLocaleString()} />
            <SummaryCard label="Critical Activities" value={String(totalCritical)} valueColor="#dc2626" />
            <SummaryCard label="Overall Progress" value={`${overallPct}%`} valueColor={progressColor(overallPct)} />
          </div>

          {/* ── All Projects Table ── */}
          <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, overflow: "hidden", marginBottom: 20 }}>
            <div style={{ padding: "14px 20px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
              <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: "#0f172a" }}>All Projects</h3>
            </div>
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, fontFamily: "'IBM Plex Sans', sans-serif" }}>
                <thead>
                  <tr style={{ background: "#f8fafc" }}>
                    {["Project", "Status", "Duration", "Activities", "Critical", "Progress", "Complete", "In Progress", "Not Started"].map((h) => (
                      <th key={h} style={{ padding: "10px 14px", textAlign: h === "Project" ? "left" : "center", fontSize: 10, fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid #e2e8f0", whiteSpace: "nowrap" }}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {allProjects.map((p) => {
                    const isCurrent = p.id === projectId;
                    return (
                      <tr key={p.id} style={{ borderBottom: "1px solid #f1f5f9", background: isCurrent ? "#eff6ff" : "transparent" }}>
                        <td style={{ padding: "10px 14px", fontWeight: 600 }}>
                          <Link href={`/projects/${p.id}/dashboard`} style={{ color: "#0f172a", textDecoration: "none" }}>
                            {p.name}
                            {isCurrent && (
                              <span style={{ marginLeft: 6, fontSize: 9, background: "#dbeafe", color: "#1d4ed8", padding: "2px 6px", borderRadius: 4, fontWeight: 700 }}>CURRENT</span>
                            )}
                          </Link>
                        </td>
                        <td style={{ padding: "10px 14px", textAlign: "center" }}>
                          <span style={{ fontSize: 10, fontWeight: 600, padding: "3px 8px", borderRadius: 4, background: p.status === "active" ? "#dcfce7" : "#fef3c7", color: p.status === "active" ? "#16a34a" : "#d97706", textTransform: "capitalize" }}>
                            {p.status}
                          </span>
                        </td>
                        <td style={{ padding: "10px 14px", textAlign: "center", fontSize: 11, color: "#64748b" }}>
                          <div>{fmtDate(p.startDate)}</div>
                          <div style={{ fontSize: 9, color: "#94a3b8" }}>to {fmtDate(p.projectFinish ?? p.finishDate)}</div>
                        </td>
                        <td style={{ padding: "10px 14px", textAlign: "center", fontWeight: 600 }}>{p.totalActivities.toLocaleString()}</td>
                        <td style={{ padding: "10px 14px", textAlign: "center", fontWeight: 700, color: p.criticalCount > 0 ? "#dc2626" : "#94a3b8" }}>{p.criticalCount}</td>
                        <td style={{ padding: "10px 14px", minWidth: 120 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <div style={{ flex: 1, height: 8, background: "#e2e8f0", borderRadius: 4, overflow: "hidden" }}>
                              <div style={{ width: `${p.percentComplete}%`, height: "100%", background: progressColor(p.percentComplete), borderRadius: 4 }} />
                            </div>
                            <span style={{ fontSize: 11, fontWeight: 700, color: progressColor(p.percentComplete), minWidth: 30 }}>{p.percentComplete}%</span>
                          </div>
                        </td>
                        <td style={{ padding: "10px 14px", textAlign: "center", color: "#16a34a", fontWeight: 600 }}>{p.completeCount}</td>
                        <td style={{ padding: "10px 14px", textAlign: "center", color: "#2563eb", fontWeight: 600 }}>{p.inProgressCount}</td>
                        <td style={{ padding: "10px 14px", textAlign: "center", color: "#94a3b8", fontWeight: 600 }}>{p.notStartedCount}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* ── Schedule Versions Summary ── */}
          {baselines.length > 0 && (
            <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, overflow: "hidden", marginBottom: 20 }}>
              <div style={{ padding: "14px 20px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: "#0f172a" }}>
                  Schedule Version History
                </h3>
                <Link href={`/projects/${projectId}/baselines`} style={{ fontSize: 11, fontWeight: 600, color: "#3b82f6", textDecoration: "none" }}>
                  Manage Baselines &rarr;
                </Link>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 1, background: "#e2e8f0" }}>
                {baselines.map((b) => {
                  const typeColors: Record<string, { bg: string; text: string; accent: string }> = {
                    ORIGINAL: { bg: "#eff6ff", text: "#1d4ed8", accent: "#3b82f6" },
                    REBASELINE: { bg: "#f0fdf4", text: "#15803d", accent: "#10b981" },
                    FORECAST: { bg: "#fffbeb", text: "#92400e", accent: "#f59e0b" },
                  };
                  const tc = typeColors[b.baselineType] ?? typeColors.FORECAST;
                  const typeLabels: Record<string, string> = {
                    ORIGINAL: "Original Baseline",
                    REBASELINE: "Re-baselined",
                    FORECAST: "Forecast",
                  };
                  return (
                    <div key={b.id} style={{ background: "#fff", padding: "14px 18px", position: "relative" }}>
                      {b.isActive && (
                        <div style={{ position: "absolute", top: 8, right: 10, fontSize: 8, fontWeight: 700, background: "#dbeafe", color: "#1d4ed8", padding: "2px 6px", borderRadius: 4 }}>
                          ACTIVE
                        </div>
                      )}
                      <div style={{ fontSize: 9, fontWeight: 700, padding: "2px 6px", borderRadius: 3, display: "inline-block", background: tc.bg, color: tc.text, marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.04em" }}>
                        {typeLabels[b.baselineType] ?? b.baselineType}
                      </div>
                      <div style={{ fontSize: 13, fontWeight: 600, color: "#0f172a", marginBottom: 2 }}>
                        {b.name}
                      </div>
                      <div style={{ fontSize: 11, color: "#64748b" }}>
                        {b.activityCount ?? 0} activities &middot; {fmtDate(b.createdAt)}
                      </div>
                      {b.approvedBy && (
                        <div style={{ fontSize: 10, color: "#16a34a", marginTop: 4, fontWeight: 600 }}>
                          Approved by {b.approvedBy}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* ── Current Project Detail ── */}
          {currentProject && (
            <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, overflow: "hidden", marginBottom: 20 }}>
              <div style={{ padding: "14px 20px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: "#0f172a" }}>
                  {currentProject.name}
                </h3>
                <div style={{ display: "flex", gap: 12 }}>
                  {[
                    { label: "Activities", href: "activities" },
                    { label: "Gantt", href: "gantt" },
                    { label: "WBS", href: "wbs" },
                    { label: "Schedule AI", href: "whiteboard" },
                  ].map((l) => (
                    <Link key={l.href} href={`/projects/${projectId}/${l.href}`} style={{ fontSize: 11, fontWeight: 600, color: "#3b82f6", textDecoration: "none" }}>
                      {l.label} &rarr;
                    </Link>
                  ))}
                </div>
              </div>

              {/* Stats grid */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 1, background: "#e2e8f0" }}>
                <DetailCell label="Total Activities" value={currentProject.totalActivities.toLocaleString()} />
                <DetailCell label="Critical" value={String(currentProject.criticalCount)} valueColor="#dc2626" />
                <DetailCell label="Near-Critical" value={String(currentProject.nearCriticalCount)} valueColor="#d97706" />
                <DetailCell label="Complete" value={String(currentProject.completeCount)} valueColor="#16a34a" />
                <DetailCell label="In Progress" value={String(currentProject.inProgressCount)} valueColor="#2563eb" />
                <DetailCell label="Not Started" value={String(currentProject.notStartedCount)} />
                <DetailCell label="Start Date" value={fmtDate(currentProject.startDate)} mono />
                <DetailCell label="Project Finish" value={fmtDate(currentProject.projectFinish ?? currentProject.finishDate)} mono />
              </div>

              {/* Progress bar */}
              <div style={{ padding: "16px 20px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, fontSize: 11, color: "#64748b" }}>
                  <span>Schedule Progress</span>
                  <span style={{ fontWeight: 700 }}>{currentProject.percentComplete}%</span>
                </div>
                <div style={{ height: 12, background: "#e2e8f0", borderRadius: 6, overflow: "hidden", display: "flex" }}>
                  {currentProject.completeCount > 0 && (
                    <div style={{ width: `${(currentProject.completeCount / currentProject.totalActivities) * 100}%`, height: "100%", background: "#16a34a" }} />
                  )}
                  {currentProject.inProgressCount > 0 && (
                    <div style={{ width: `${(currentProject.inProgressCount / currentProject.totalActivities) * 100}%`, height: "100%", background: "#2563eb" }} />
                  )}
                </div>
                <div style={{ display: "flex", gap: 16, marginTop: 8, fontSize: 11, color: "#64748b" }}>
                  <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <span style={{ width: 8, height: 8, borderRadius: 2, background: "#16a34a", display: "inline-block" }} /> Complete ({currentProject.completeCount})
                  </span>
                  <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <span style={{ width: 8, height: 8, borderRadius: 2, background: "#2563eb", display: "inline-block" }} /> In Progress ({currentProject.inProgressCount})
                  </span>
                  <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <span style={{ width: 8, height: 8, borderRadius: 2, background: "#e2e8f0", display: "inline-block" }} /> Not Started ({currentProject.notStartedCount})
                  </span>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </>
  );
}

function SummaryCard({ label, value, valueColor }: { label: string; value: string; valueColor?: string }) {
  return (
    <div style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, padding: "14px 18px" }}>
      <div style={{ fontSize: 10, fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color: valueColor ?? "#0f172a", lineHeight: 1.1 }}>{value}</div>
    </div>
  );
}

function DetailCell({ label, value, valueColor, mono }: { label: string; value: string; valueColor?: string; mono?: boolean }) {
  return (
    <div style={{ background: "#fff", padding: "12px 16px" }}>
      <div style={{ fontSize: 9, fontWeight: 700, color: "#94a3b8", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 2 }}>{label}</div>
      <div style={{ fontSize: 18, fontWeight: 700, color: valueColor ?? "#0f172a", fontFamily: mono ? "monospace" : "inherit" }}>{value}</div>
    </div>
  );
}
