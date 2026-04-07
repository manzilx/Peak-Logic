"use client";

import { useRef, useState, useTransition } from "react";
import { Button } from "@schedulepro/ui";
import {
  listImportJobsAction,
  createImportJobAction,
} from "../../app/(workspace)/projects/[projectId]/imports/actions";

interface ImportJobRow {
  id: string;
  format: string;
  status: string;
  fileName: string;
  activitiesCreated: number;
  errorLog?: string | null;
  createdAt: string;
}

interface ImportUploadPanelProps {
  projectId: string;
  initialJobs: ImportJobRow[];
}

export function ImportUploadPanel({
  projectId,
  initialJobs,
}: ImportUploadPanelProps) {
  const [jobs, setJobs] = useState(initialJobs);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [isPending, startTransition] = useTransition();
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function refresh() {
    try {
      const nextJobs = await listImportJobsAction(projectId);
      setJobs(nextJobs);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to refresh");
    }
  }

  async function handleFileUpload(file: File) {
    setUploading(true);
    setError(null);

    try {
      // Determine format from extension
      const ext = file.name.split(".").pop()?.toLowerCase();
      let format: "csv" | "xlsx" | "xer";
      if (ext === "csv") format = "csv";
      else if (ext === "xlsx" || ext === "xls") format = "xlsx";
      else if (ext === "xer") format = "xer";
      else {
        setError(`Unsupported file format: .${ext}. Use CSV, XLSX, or XER.`);
        setUploading(false);
        return;
      }

      // Read file as base64 and send inline
      const arrayBuffer = await file.arrayBuffer();
      const base64 = btoa(
        String.fromCharCode(...new Uint8Array(arrayBuffer))
      );

      await createImportJobAction({
        projectId,
        format,
        fileName: file.name,
        fileContent: base64,
      });

      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Upload failed";
      if (msg.includes("404")) {
        setError("Project not found — it may have been deleted. Return to the home page and select a valid project.");
      } else {
        setError(msg);
      }
    } finally {
      setUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  }

  function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) {
      void handleFileUpload(file);
    }
  }

  return (
    <>
      {/* Upload controls */}
      <div className="card" style={{ marginBottom: "1.25rem" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
          <h3 style={{ margin: 0 }}>Upload Schedule File</h3>
          <p className="muted" style={{ margin: 0, fontSize: "0.85rem" }}>
            Supported formats: CSV, XLSX (Excel), XER (Primavera P6)
          </p>
          <div style={{ display: "flex", gap: "0.75rem", alignItems: "center" }}>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.xlsx,.xls,.xer"
              onChange={onFileChange}
              style={{ display: "none" }}
              id="import-file-input"
            />
            <Button
              disabled={uploading || isPending}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? "Uploading..." : "Choose File & Import"}
            </Button>
            <Button
              disabled={isPending}
              onClick={() => {
                startTransition(() => {
                  void refresh();
                });
              }}
              style={{ background: "#ffffff", color: "#0f172a", border: "1px solid #e2e8f0" }}
            >
              Refresh
            </Button>
          </div>
        </div>
      </div>

      {error && <p className="error-text" style={{ marginBottom: "1rem" }}>{error}</p>}

      {/* Job list */}
      {jobs.length === 0 ? (
        <div className="empty-state">
          <h3>No imports yet</h3>
          <p>
            Import schedules from XER (Primavera P6), Excel, or CSV files
            using the upload button above.
          </p>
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
                    {new Date(job.createdAt).toLocaleString()}
                  </span>
                </div>
                <span className="status-badge">{job.status}</span>
              </div>
              {job.status === "completed" && (
                <p style={{ margin: "0.5rem 0 0", fontSize: "0.85rem" }}>
                  Created <strong>{job.activitiesCreated}</strong> activities
                </p>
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
