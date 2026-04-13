import { getApiClient } from "../../../../../lib/api/client";
import { WbsTreeClient } from "../../../../../components/wbs/wbs-tree-client";
import { ProjectSwitcher } from "../../../../../components/layout/project-switcher";

interface WbsPageProps {
  params: Promise<{ projectId: string }>;
}

interface TreeNode {
  id: string;
  code: string;
  name: string;
  activityCount?: number;
  children?: TreeNode[];
}

interface WbsActivity {
  id: string;
  code: string;
  name: string;
  duration: number;
  status: string;
  isCritical: boolean;
  percentComplete: number;
}

export default async function WbsPage({ params }: WbsPageProps) {
  const { projectId } = await params;
  const api = getApiClient();

  let tree: TreeNode[] = [];
  const activitiesByWbs: Record<string, WbsActivity[]> = {};
  let allProjects: Array<{ id: string; name: string }> = [];
  let error: string | null = null;

  try {
    const projects = await api.getProjects();
    allProjects = projects.map((p) => ({ id: p.id, name: p.name }));
    const [wbsTree, actResult] = await Promise.all([
      api.getWbsTree(projectId) as Promise<TreeNode[]>,
      api.listActivities(projectId, { pageSize: 5000 }),
    ]);
    tree = wbsTree;

    // Group activities by wbsId
    for (const a of actResult.data) {
      const raw = a as Record<string, unknown>;
      const wbsId = raw.wbsId as string | null;
      if (!wbsId) continue;
      if (!activitiesByWbs[wbsId]) activitiesByWbs[wbsId] = [];
      activitiesByWbs[wbsId].push({
        id: a.id,
        code: (raw.code as string) ?? "",
        name: a.name,
        duration: (raw.duration as number) ?? 0,
        status: (raw.status as string) ?? "not_started",
        isCritical: (raw.isCritical as boolean) ?? false,
        percentComplete: (raw.percentComplete as number) ?? 0,
      });
    }
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load WBS tree";
  }

  return (
    <>
      <ProjectSwitcher currentProjectId={projectId} allProjects={allProjects} />
      <div className="page-header">
        <h1>Work Breakdown Structure</h1>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : tree.length === 0 ? (
        <div className="empty-state">
          <h3>No WBS defined</h3>
          <p>Create a WBS structure to organize your activities.</p>
        </div>
      ) : (
        <WbsTreeClient tree={tree} activitiesByWbs={activitiesByWbs} />
      )}
    </>
  );
}
