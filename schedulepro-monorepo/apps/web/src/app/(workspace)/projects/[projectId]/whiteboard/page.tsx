import { getApiBaseUrl } from "../../../../../lib/api/client";
import { WhiteboardCanvas } from "../../../../../components/whiteboard/whiteboard-canvas";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function WhiteboardPage({ params }: Props) {
  const { projectId } = await params;
  const apiBaseUrl = getApiBaseUrl();
  const engineBaseUrl =
    process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:8000";
  const tldrawLicenseKey =
    process.env.NEXT_PUBLIC_TLDRAW_LICENSE_KEY ?? process.env.TLDRAW_LICENSE_KEY ?? "";

  return (
    <>
      <div className="page-header">
        <h1>Schedule AI</h1>
        <span className="muted">
          Visual Schedule Builder &middot; tldraw + Grok AI + Chat
        </span>
      </div>

      <WhiteboardCanvas
        projectId={projectId}
        apiBaseUrl={apiBaseUrl}
        engineBaseUrl={engineBaseUrl}
        tldrawLicenseKey={tldrawLicenseKey}
      />
    </>
  );
}
