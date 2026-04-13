import { getApiClient, getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { ComputeJobsPanel } from "../../../../../components/compute/compute-jobs-panel";

interface ComputePageProps {
  params: Promise<{ projectId: string }>;
}

export default async function ComputePage({ params }: ComputePageProps) {
  const { projectId } = await params;
  const api = getApiClient();

  let jobs: Array<{
    id: string;
    type: string;
    status: string;
    errorMessage?: string | null;
    result?: { projectFinish?: string | null; engineStatus?: string } | null;
  }> = [];
  let error: string | null = null;

  try {
    jobs = await api.listComputeJobs(projectId);
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load compute jobs";
  }

  return (
    <>
      <div className="page-header">
        <h1>Compute Jobs</h1>
        <span className="muted">{jobs.length} jobs</span>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <ComputeJobsPanel
          projectId={projectId}
          apiBaseUrl={getBrowserApiBaseUrl()}
          initialJobs={jobs}
        />
      )}
    </>
  );
}
