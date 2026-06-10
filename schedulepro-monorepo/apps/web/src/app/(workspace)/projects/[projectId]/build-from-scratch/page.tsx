import { getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { BuildStudio } from "../../../../../components/build-from-template/build-studio";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function BuildFromScratchPage({ params }: Props) {
  const { projectId } = await params;
  const apiBaseUrl = getBrowserApiBaseUrl();

  return (
    <>
      <div className="page-header">
        <h1>Build from Scratch</h1>
        <span className="muted">
          Graph-first schedule builder &middot; live CPM &middot; DCMA-14 gate &middot; AI refinement
        </span>
      </div>
      <BuildStudio projectId={projectId} apiBaseUrl={apiBaseUrl} />
    </>
  );
}
