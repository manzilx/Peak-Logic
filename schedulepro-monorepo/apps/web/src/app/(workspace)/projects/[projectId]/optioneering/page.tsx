import { getApiClient, getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { OptioneeringPanel } from "../../../../../components/analysis/optioneering-panel";
import { ProjectSwitcher } from "../../../../../components/layout/project-switcher";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function OptioneeringPage({ params }: Props) {
  const { projectId } = await params;
  const api = getApiClient();

  let activities: Array<{
    id: string;
    code: string;
    name: string;
    duration: number;
    totalFloat: number | null;
    freeFloat: number | null;
    isCritical: boolean;
    status: string;
    earlyStart: string | null;
    earlyFinish: string | null;
  }> = [];
  let projectFinish: string | null = null;
  let allProjects: Array<{ id: string; name: string }> = [];
  let error: string | null = null;

  try {
    const projects = await api.getProjects();
    allProjects = projects.map((p) => ({ id: p.id, name: p.name }));
    const [actResult, jobs] = await Promise.all([
      api.listActivities(projectId, { pageSize: 500 }),
      api.listComputeJobs(projectId),
    ]);

    activities = actResult.data.map((a) => {
      const raw = a as Record<string, unknown>;
      return {
        id: a.id,
        code: (raw.code as string) ?? "",
        name: a.name,
        duration: (raw.duration as number) ?? 0,
        totalFloat: (raw.totalFloat as number | null) ?? null,
        freeFloat: (raw.freeFloat as number | null) ?? null,
        isCritical: (raw.isCritical as boolean) ?? false,
        status: (raw.status as string) ?? "not_started",
        earlyStart: (raw.earlyStart as string | null) ?? null,
        earlyFinish: (raw.earlyFinish as string | null) ?? null,
      };
    });

    // Get project finish from latest completed CPM job
    const latestCpm = jobs.find(
      (j) => {
        const raw = j as Record<string, unknown>;
        return (raw.type as string)?.toLowerCase() === "cpm" &&
               (raw.status as string)?.toLowerCase() === "completed";
      }
    );
    if (latestCpm) {
      const result = (latestCpm as Record<string, unknown>).result as Record<string, unknown> | null;
      projectFinish = (result?.projectFinish as string) ?? null;
    }
  } catch (e) {
    error = e instanceof Error ? e.message : "Failed to load data";
  }

  return (
    <>
      <ProjectSwitcher currentProjectId={projectId} allProjects={allProjects} />
      <div className="page-header">
        <h1>AI Optioneering</h1>
        <span className="muted">{activities.length} activities</span>
      </div>

      {error ? (
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      ) : (
        <OptioneeringPanel
          projectId={projectId}
          apiBaseUrl={getBrowserApiBaseUrl()}
          initialActivities={activities}
          projectFinish={projectFinish}
        />
      )}
    </>
  );
}
