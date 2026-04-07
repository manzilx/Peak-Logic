import { getApiClient } from "../../../../../lib/api/client";
import { GanttPageClient } from "../../../../../components/gantt/gantt-page-client";
import { ProjectSwitcher } from "../../../../../components/layout/project-switcher";

interface GanttPageProps {
  params: Promise<{ projectId: string }>;
}

export default async function ProjectGanttPage({ params }: GanttPageProps) {
  const { projectId } = await params;
  const api = getApiClient();

  let activities: Array<{
    id: string;
    code: string;
    name: string;
    duration: number;
    plannedStart: string | null;
    status: string;
    isCritical: boolean;
    percentComplete: number;
    wbsId?: string | null;
  }> = [];
  let dependencies: Array<{
    id: string;
    predecessorId: string;
    successorId: string;
    type: string;
    lagDays: number;
  }> = [];
  let total = 0;
  let allProjects: Array<{ id: string; name: string }> = [];
  let error: string | null = null;

  try {
    const projects = await api.getProjects();
    allProjects = projects.map((p) => ({ id: p.id, name: p.name }));
    const [actResult, deps] = await Promise.all([
      api.listActivities(projectId, { pageSize: 2000 }),
      api.listDependencies(projectId),
    ]);
    activities = actResult.data.map((a) => {
      const raw = a as Record<string, unknown>;
      return {
        id: a.id,
        code: raw.code as string ?? "",
        name: a.name,
        duration: raw.duration as number ?? 0,
        // Use earlyStart (from CPM) as fallback when plannedStart is missing
        plannedStart: (raw.plannedStart as string | null) ?? (raw.earlyStart as string | null) ?? null,
        status: raw.status as string ?? "not_started",
        isCritical: raw.isCritical as boolean ?? false,
        percentComplete: raw.percentComplete as number ?? 0,
        wbsId: raw.wbsId as string | null ?? null,
      };
    });
    dependencies = deps.map((d) => ({
      id: (d as Record<string, unknown>).id as string,
      predecessorId: (d as Record<string, unknown>).predecessorId as string,
      successorId: (d as Record<string, unknown>).successorId as string,
      type: (d as Record<string, unknown>).type as string ?? "fs",
      lagDays: (d as Record<string, unknown>).lagDays as number ?? 0,
    }));
    total = actResult.total;
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load Gantt data";
  }

  return (
    <>
      <ProjectSwitcher currentProjectId={projectId} allProjects={allProjects} />
      <div className="page-header">
        <h1>Gantt Chart</h1>
        <span className="muted">{total} activities</span>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <GanttPageClient activities={activities} dependencies={dependencies} total={total} />
      )}
    </>
  );
}
