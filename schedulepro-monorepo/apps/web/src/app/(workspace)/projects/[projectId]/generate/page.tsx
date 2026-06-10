import { getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { GeneratorStudio } from "../../../../../components/schedule-generator/generator-studio";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function GeneratePage({ params }: Props) {
  const { projectId } = await params;
  const apiBaseUrl = getBrowserApiBaseUrl();

  return (
    <>
      <div className="page-header">
        <h1>Generate with AI</h1>
        <span className="muted">
          Staged AI generation &middot; live CPM &middot; DCMA-14 gate &middot; conversational refinement
        </span>
      </div>
      <GeneratorStudio projectId={projectId} apiBaseUrl={apiBaseUrl} />
    </>
  );
}
