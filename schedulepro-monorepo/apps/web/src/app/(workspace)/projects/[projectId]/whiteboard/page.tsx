import { getBrowserApiBaseUrl } from "../../../../../lib/api/client";
import { WhiteboardCanvasLoader } from "../../../../../components/whiteboard/whiteboard-canvas-loader";

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function WhiteboardPage({ params }: Props) {
  const { projectId } = await params;
  const apiBaseUrl = getBrowserApiBaseUrl();
  const engineBaseUrl =
    process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:8000";
  const tldrawLicenseKey =
    process.env.TLDRAW_LICENSE_KEY || "";

  return (
    <>
      <div className="page-header">
        <h1>Schedule AI</h1>
        <span className="muted">
          Visual Schedule Builder &middot; tldraw + DeepSeek AI + Chat
        </span>
      </div>

      <WhiteboardCanvasLoader
        projectId={projectId}
        apiBaseUrl={apiBaseUrl}
        engineBaseUrl={engineBaseUrl}
        tldrawLicenseKey={tldrawLicenseKey}
      />
    </>
  );
}
