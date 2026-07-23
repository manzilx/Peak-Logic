"use client";

import { useRef, useState, useTransition } from "react";
import { Button } from "@schedulepro/ui";
import {
  listImportJobsAction,
  createImportJobAction,
  deleteImportJobAction,
} from "../../app/(workspace)/projects/[projectId]/imports/actions";
import { MAX_IMPORT_FILE_BYTES } from "@schedulepro/contracts";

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
  const [deletingId, setDeletingId] = useState<string | null>(null);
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
      let format: "csv" | "xer" | "xlsx";
      if (ext === "csv") format = "csv";
      else if (ext === "xer") format = "xer";
      else if (ext === "xlsx") format = "xlsx";
      else if (ext === "xls") {
        setError(
          "Legacy .xls is not supported — save as .xlsx (File > Save As > Excel Workbook) and upload that."
        );
        setUploading(false);
        return;
      } else {
        setError(`Unsupported file format: .${ext}. Use CSV, XLSX, or XER.`);
        setUploading(false);
        return;
      }

      if (file.size > MAX_IMPORT_FILE_BYTES) {
        setError(
          `File is ${(file.size / (1024 * 1024)).toFixed(1)} MB — the import limit is ${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MB.`
        );
        setUploading(false);
        return;
      }

      // Read file as base64 and send inline. Encode in 32KB chunks —
      // spreading the whole byte array into String.fromCharCode blows
      // the argument limit on files beyond ~100KB (real XER files are
      // multi-MB).
      const arrayBuffer = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuffer);
      let binary = "";
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }
      const base64 = btoa(binary);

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

  async function handleDelete(job: ImportJobRow) {
    // Deletion is irreversible (no soft delete on the backend), so
    // confirm first — mirrors the delay-event delete flow.
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        `Delete import "${job.fileName}"? This removes the uploaded file and import record. Activities already created by this import are kept.`
      )
    ) {
      return;
    }
    setDeletingId(job.id);
    try {
      await deleteImportJobAction(job.id);
      setJobs((prev) => prev.filter((j) => j.id !== job.id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to delete import");
    } finally {
      setDeletingId(null);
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
              accept=".csv,.xer,.xlsx"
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
            Import schedules from XER (Primavera P6), XLSX, or CSV files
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
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                  <span className="status-badge">{job.status}</span>
                  <button
                    type="button"
                    onClick={() => void handleDelete(job)}
                    disabled={deletingId === job.id}
                    style={{
                      border: "1px solid #fecaca",
                      background: "#ffffff",
                      color: "#b91c1c",
                      cursor: "pointer",
                      fontSize: 12,
                      fontWeight: 600,
                      padding: "4px 10px",
                      borderRadius: 6,
                    }}
                    title="Delete import"
                  >
                    {deletingId === job.id ? "Deleting..." : "Delete"}
                  </button>
                </div>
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
