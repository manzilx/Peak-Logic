import { getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { BuildFromScratchWizard } from "../../../../../components/build-from-template/build-from-scratch-wizard";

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
          DCMA-compliant Schedule Builder &middot; pick a template &middot; preview Mermaid &middot; commit when grade A
        </span>
      </div>

      <BuildFromScratchWizard
        projectId={projectId}
        apiBaseUrl={apiBaseUrl}
      />
    </>
  );
}
