import { getBrowserApiBaseUrl, getApiClient } from "../../../../../lib/api/client";
import { BuildStudio } from "../../../../../components/build-from-template/build-studio";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function BuildFromScratchPage({ params }: Props) {
  const { projectId } = await params;
  const apiBaseUrl = getBrowserApiBaseUrl();

  const api = getApiClient();
  let projectStartDate: string | null = null;
  try {
    const project = await api.getProject(projectId);
    // Contract gives an ISO datetime; the studios' date inputs want YYYY-MM-DD.
    projectStartDate = project.startDate ? project.startDate.slice(0, 10) : null;
  } catch {
    // Non-fatal: the studio falls back to today if we can't resolve it.
  }

  return (
    <>
      <div className="page-header">
        <h1>Build from Scratch</h1>
        <span className="muted">
          Graph-first schedule builder &middot; live CPM &middot; DCMA-14 gate &middot; AI refinement
        </span>
      </div>
      <BuildStudio projectId={projectId} apiBaseUrl={apiBaseUrl} projectStartDate={projectStartDate} />
    </>
  );
}
