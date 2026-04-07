import { getApiClient } from "../../../../../lib/api/client";
import { ResourceDashboard } from "../../../../../components/resources/resource-dashboard";

interface ResourcesPageProps {
  params: Promise<{ projectId: string }>;
}

export default async function ResourcesPage({ params }: ResourcesPageProps) {
  const { projectId } = await params;
  const api = getApiClient();

  let resources: unknown[] = [];
  let error: string | null = null;

  try {
    resources = await api.listResourcesWithAssignments(projectId);
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load resources";
  }

  return (
    <>
      <div className="page-header">
        <h1>Resources</h1>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <ResourceDashboard resources={resources} />
      )}
    </>
  );
}
