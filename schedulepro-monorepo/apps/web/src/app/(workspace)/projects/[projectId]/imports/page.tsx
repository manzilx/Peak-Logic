import { getApiClient } from "../../../../../lib/api/client";
import type { XerImportSummary } from "@schedulepro/contracts";
import { ImportUploadPanel } from "../../../../../components/imports/import-upload-panel";

interface ImportsPageProps {
  params: Promise<{ projectId: string }>;
}

export default async function ImportsPage({ params }: ImportsPageProps) {
  const { projectId } = await params;
  const api = getApiClient();

  let importJobs: Array<{
    id: string;
    format: string;
    status: string;
    fileName: string;
    activitiesCreated: number;
    errorLog?: string | null;
    summary?: XerImportSummary | null;
    createdAt: string;
  }> = [];
  let error: string | null = null;

  try {
    importJobs = await api.listImportJobs(projectId);
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load import jobs";
  }

  return (
    <>
      <div className="page-header">
        <h1>Imports</h1>
        <span className="muted">{importJobs.length} jobs</span>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <ImportUploadPanel
          projectId={projectId}
          initialJobs={importJobs}
        />
      )}
    </>
  );
}
