"use client";

import { useEffect, useState, useTransition } from "react";
import { Button } from "@schedulepro/ui";
import { getApiClient } from "../../lib/api/client";

interface ExportJobRow {
  id: string;
  format: string;
  status: string;
  fileName: string;
  fileUrl?: string | null;
  fileSize?: number | null;
  errorLog?: string | null;
  createdAt: string;
}

interface ExportJobsPanelProps {
  projectId: string;
  apiBaseUrl: string;
  initialJobs: ExportJobRow[];
}

const EXPORT_FORMATS = [
  { label: "CSV", value: "csv" },
  { label: "JSON", value: "json" },
  { label: "XLSX", value: "xlsx" },
  { label: "PDF", value: "pdf" }
] as const;

export function ExportJobsPanel({
  projectId,
  apiBaseUrl,
  initialJobs
}: ExportJobsPanelProps) {
  const [jobs, setJobs] = useState(initialJobs);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  async function refresh() {
    try {
      const api = getApiClient(apiBaseUrl);
      const nextJobs = await api.listExportJobs(projectId);
      setJobs(nextJobs);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to refresh");
    }
  }

  async function startExport(format: string) {
    try {
      const api = getApiClient(apiBaseUrl);
      await api.createExportJob({ projectId, format: format as "csv" });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to start export");
    }
  }

  useEffect(() => {
    const hasActive = jobs.some(
      (j) => j.status === "pending" || j.status === "processing"
    );
    if (!hasActive) return;

    const timer = window.setInterval(() => {
      startTransition(() => {
        void refresh();
      });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [jobs]);

  function formatSize(bytes: number | null | undefined): string {
    if (bytes == null) return "-";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  return (
    <>
      <div className="row" style={{ marginBottom: "1.25rem" }}>
        {EXPORT_FORMATS.map((f) => (
          <Button
            key={f.value}
            disabled={isPending}
            onClick={() => void startExport(f.value)}
          >
            Export {f.label}
          </Button>
        ))}
      </div>

      {error && <p className="error-text">{error}</p>}

      {jobs.length === 0 ? (
        <div className="empty-state">
          <h3>No exports yet</h3>
          <p>Click a button above to export your schedule data.</p>
        </div>
      ) : (
        <div>
          {jobs.map((job) => (
            <div key={job.id} className="import-card">
              <div className="import-header">
                <div className="stack-tight">
                  <strong>{job.fileName}</strong>
                  <span className="muted">
                    Format: {job.format.toUpperCase()} &middot;{" "}
                    {formatSize(job.fileSize)} &middot;{" "}
                    {new Date(job.createdAt).toLocaleString()}
                  </span>
                </div>
                <span className="status-badge">{job.status}</span>
              </div>
              {job.status === "completed" && job.fileUrl && (
                <a
                  href={job.fileUrl}
                  download={job.fileName}
                  style={{
                    display: "inline-block",
                    marginTop: "0.5rem",
                    fontSize: "0.85rem",
                    fontWeight: 600
                  }}
                >
                  Download
                </a>
              )}
              {job.errorLog && (
                <p className="error-text" style={{ marginTop: "0.5rem" }}>
                  {job.errorLog}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
