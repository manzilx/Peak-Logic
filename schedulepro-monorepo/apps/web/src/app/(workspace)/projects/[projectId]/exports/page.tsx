import { getApiClient, getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { ExportJobsPanel } from "../../../../../components/exports/export-jobs-panel";

interface ExportsPageProps {
  params: Promise<{ projectId: string }>;
}

export default async function ExportsPage({ params }: ExportsPageProps) {
  const { projectId } = await params;
  const api = getApiClient();

  let jobs: Array<{
    id: string;
    format: string;
    status: string;
    fileName: string;
    fileUrl?: string | null;
    fileSize?: number | null;
    errorLog?: string | null;
    createdAt: string;
  }> = [];
  let error: string | null = null;

  try {
    jobs = await api.listExportJobs(projectId);
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load export jobs";
  }

  return (
    <>
      <div className="page-header">
        <h1>Exports</h1>
        <span className="muted">{jobs.length} exports</span>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <ExportJobsPanel
          projectId={projectId}
          apiBaseUrl={getBrowserApiBaseUrl()}
          initialJobs={jobs}
        />
      )}
    </>
  );
}
