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

interface WbsNode {
  id: string;
  code: string;
  name: string;
  children?: WbsNode[];
}

/** Flatten a WBS tree into a lookup map id → { code, name, path }. */
function flattenWbs(
  nodes: WbsNode[],
  parentPath: string = ""
): Array<{ id: string; code: string; name: string; path: string }> {
  const result: Array<{ id: string; code: string; name: string; path: string }> = [];
  for (const n of nodes) {
    const path = parentPath ? `${parentPath} / ${n.name}` : n.name;
    result.push({ id: n.id, code: n.code, name: n.name, path });
    if (n.children?.length) {
      result.push(...flattenWbs(n.children, path));
    }
  }
  return result;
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
  let wbsNodes: Array<{ id: string; code: string; name: string; path: string }> = [];
  let error: string | null = null;

  try {
    const projects = await api.getProjects();
    allProjects = projects.map((p) => ({ id: p.id, name: p.name }));
    const [result, wbsTree] = await Promise.all([
      api.listActivities(projectId, {
        page,
        pageSize: 50,
        status,
        isCritical,
        search,
      }),
      api.getWbsTree(projectId).catch(() => [] as WbsNode[]),
    ]);
    data = result.data;
    total = result.total;
    wbsNodes = flattenWbs(wbsTree as WbsNode[]);
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load activities";
  }

  return (
    <>
      <ProjectSwitcher currentProjectId={projectId} allProjects={allProjects} />
      <div className="page-header">
        <h1>Activities &amp; WBS</h1>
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
          wbsNodes={wbsNodes}
        />
      )}
    </>
  );
}
