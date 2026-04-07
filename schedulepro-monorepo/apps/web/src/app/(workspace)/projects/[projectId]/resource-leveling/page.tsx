import { getApiClient } from "../../../../../lib/api/client";
import { ResourceLevelingPanel } from "../../../../../components/analysis/resource-leveling-panel";
import { ProjectSwitcher } from "../../../../../components/layout/project-switcher";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function ResourceLevelingPage({ params }: Props) {
  const { projectId } = await params;
  const api = getApiClient();

  let resources: unknown[] = [];
  let allProjects: Array<{ id: string; name: string }> = [];
  let projectName = "";
  let error: string | null = null;

  try {
    const [projects, resList] = await Promise.all([
      api.getProjects(),
      api.listResourcesWithAssignments(projectId),
    ]);
    allProjects = projects.map((p) => ({ id: p.id, name: p.name }));
    projectName = allProjects.find((p) => p.id === projectId)?.name ?? "";
    resources = resList;
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load data";
  }

  const totalAssignments = (resources as Array<{ assignmentCount?: number }>).reduce(
    (s, r) => s + (r.assignmentCount ?? 0), 0
  );

  return (
    <>
      <ProjectSwitcher currentProjectId={projectId} allProjects={allProjects} />
      <div className="page-header">
        <h1>Resource Leveling</h1>
        <span className="muted">
          {resources.length} resources, {totalAssignments} assignments
        </span>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <ResourceLevelingPanel
          projectId={projectId}
          projectName={projectName}
          resources={resources as never[]}
        />
      )}
    </>
  );
}
