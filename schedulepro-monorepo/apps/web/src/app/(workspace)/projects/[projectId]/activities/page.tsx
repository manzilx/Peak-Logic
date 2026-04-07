import { getApiClient } from "../../../../../lib/api/client";
import { ActivitiesTable } from "../../../../../components/activities/activities-table";
import { ProjectSwitcher } from "../../../../../components/layout/project-switcher";

interface ActivitiesPageProps {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{
    page?: string;
    status?: string;
    critical?: string;
    search?: string;
  }>;
}

export default async function ActivitiesPage({
  params,
  searchParams,
}: ActivitiesPageProps) {
  const { projectId } = await params;
  const sp = await searchParams;
  const api = getApiClient();

  const page = sp.page ? parseInt(sp.page, 10) : 1;
  const status = sp.status || undefined;
  const isCritical =
    sp.critical === "true" ? true : sp.critical === "false" ? false : undefined;
  const search = sp.search || undefined;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let data: any[] = [];
  let total = 0;
  let allProjects: Array<{ id: string; name: string }> = [];
  let error: string | null = null;

  try {
    const projects = await api.getProjects();
    allProjects = projects.map((p) => ({ id: p.id, name: p.name }));
    const result = await api.listActivities(projectId, {
      page,
      pageSize: 50,
      status,
      isCritical,
      search,
    });
    data = result.data;
    total = result.total;
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load activities";
  }

  return (
    <>
      <ProjectSwitcher currentProjectId={projectId} allProjects={allProjects} />
      <div className="page-header">
        <h1>Activities</h1>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <ActivitiesTable
          projectId={projectId}
          activities={data}
          page={page}
          total={total}
          currentStatus={status}
          currentCritical={sp.critical}
          currentSearch={search}
        />
      )}
    </>
  );
}
