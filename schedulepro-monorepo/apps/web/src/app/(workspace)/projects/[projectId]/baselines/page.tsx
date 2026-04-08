import { getApiClient } from "../../../../../lib/api/client";
import type { Baseline } from "@schedulepro/contracts";

interface BaselinesPageProps {
  params: Promise<{ projectId: string }>;
}

const TYPE_LABELS: Record<string, string> = {
  ORIGINAL: "Original Baseline",
  REBASELINE: "Re-baselined (Approved)",
  FORECAST: "Current Forecast",
};

const TYPE_BADGE_COLORS: Record<string, { bg: string; text: string }> = {
  ORIGINAL: { bg: "rgba(59,130,246,0.12)", text: "#3b82f6" },
  REBASELINE: { bg: "rgba(16,185,129,0.12)", text: "#10b981" },
  FORECAST: { bg: "rgba(245,158,11,0.12)", text: "#f59e0b" },
};

export default async function BaselinesPage({ params }: BaselinesPageProps) {
  const { projectId } = await params;
  const api = getApiClient();

  let baselines: Baseline[] = [];
  let error: string | null = null;

  try {
    baselines = await api.listBaselines(projectId);
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load baselines";
  }

  return (
    <>
      <div className="page-header">
        <h1>Schedule Baselines</h1>
        <span className="muted">{baselines.length} baselines</span>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : baselines.length === 0 ? (
        <div className="empty-state">
          <h3>No baselines captured</h3>
          <p>
            Create a baseline to snapshot the current schedule for comparison.
            Use the &ldquo;+ Snapshot&rdquo; button in the Schedule Versions panel above.
          </p>
        </div>
      ) : (
        <div className="card">
          <table className="data-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th>Status</th>
                <th>Activities</th>
                <th>Approved By</th>
                <th>Created</th>
                <th>Last Updated</th>
              </tr>
            </thead>
            <tbody>
              {baselines.map((b) => {
                const colors = TYPE_BADGE_COLORS[b.baselineType] ?? TYPE_BADGE_COLORS.FORECAST;
                return (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.name}</strong>
                      {b.description ? (
                        <div className="muted" style={{ fontSize: "0.75rem" }}>
                          {b.description}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <span
                        style={{
                          background: colors.bg,
                          color: colors.text,
                          padding: "2px 8px",
                          borderRadius: 4,
                          fontSize: "0.75rem",
                          fontWeight: 600,
                        }}
                      >
                        {TYPE_LABELS[b.baselineType] ?? b.baselineType}
                      </span>
                    </td>
                    <td>
                      {b.isActive ? (
                        <span
                          style={{
                            color: "#3b82f6",
                            fontWeight: 600,
                            fontSize: "0.8rem",
                          }}
                        >
                          Active
                        </span>
                      ) : (
                        <span className="muted">-</span>
                      )}
                    </td>
                    <td>{b.activityCount ?? "-"}</td>
                    <td className="muted">{b.approvedBy ?? "-"}</td>
                    <td className="muted">
                      {b.createdAt
                        ? new Date(b.createdAt).toLocaleDateString()
                        : "-"}
                    </td>
                    <td className="muted">
                      {b.approvedAt
                        ? new Date(b.approvedAt).toLocaleDateString() +
                          " " +
                          new Date(b.approvedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                        : b.baselineType === "ORIGINAL" ? "Frozen" : "-"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
