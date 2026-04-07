"use client";

import { useEffect, useState, useTransition } from "react";
import { Button } from "@schedulepro/ui";
import { getApiClient } from "../../lib/api/client";

interface JobRow {
  id: string;
  type: string;
  status: string;
  errorMessage?: string | null;
  result?: { projectFinish?: string | null; engineStatus?: string } | null;
}

interface ComputeJobsPanelProps {
  projectId: string;
  apiBaseUrl: string;
  initialJobs: JobRow[];
}

const JOB_TYPES = [
  { label: "CPM", value: "cpm" },
  { label: "TIA", value: "tia" },
  { label: "Monte Carlo", value: "monte_carlo" },
  { label: "Optioneering", value: "optioneering" },
  { label: "Resource Leveling", value: "resource_leveling" }
] as const;

export function ComputeJobsPanel({
  projectId,
  apiBaseUrl,
  initialJobs
}: ComputeJobsPanelProps) {
  const [jobs, setJobs] = useState(initialJobs);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  async function refresh() {
    try {
      const api = getApiClient(apiBaseUrl);
      const nextJobs = await api.listComputeJobs(projectId);
      setJobs(nextJobs);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to refresh");
    }
  }

  async function runJob(type: string) {
    try {
      const api = getApiClient(apiBaseUrl);
      await api.createComputeJob({ projectId, type: type as "cpm" });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to start job");
    }
  }

  useEffect(() => {
    const hasActive = jobs.some(
      (j) => j.status === "queued" || j.status === "running"
    );
    if (!hasActive) return;

    const timer = window.setInterval(() => {
      startTransition(() => {
        void refresh();
      });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [jobs]);

  return (
    <>
      <div className="row" style={{ marginBottom: "1.25rem" }}>
        {JOB_TYPES.map((jt) => (
          <Button
            key={jt.value}
            disabled={isPending}
            onClick={() => void runJob(jt.value)}
          >
            Run {jt.label}
          </Button>
        ))}
      </div>

      {error && <p className="error-text">{error}</p>}

      {jobs.length === 0 ? (
        <div className="empty-state">
          <h3>No compute jobs</h3>
          <p>Click a button above to run a computation.</p>
        </div>
      ) : (
        <div className="card">
          <table className="data-table">
            <thead>
              <tr>
                <th>Type</th>
                <th>Status</th>
                <th>Result</th>
                <th>Error</th>
                <th>ID</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => (
                <tr key={job.id}>
                  <td><code>{job.type}</code></td>
                  <td><span className="status-badge">{job.status}</span></td>
                  <td>{job.result?.projectFinish ?? "-"}</td>
                  <td>
                    {job.errorMessage ? (
                      <span className="error-text">{job.errorMessage}</span>
                    ) : (
                      "-"
                    )}
                  </td>
                  <td className="muted">{job.id.slice(0, 12)}...</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
