import dynamic from "next/dynamic";
import { getApiBaseUrl } from "../../../../../lib/api/client";

const WhiteboardCanvas = dynamic(
  () =>
    import("../../../../../components/whiteboard/whiteboard-canvas").then(
      (mod) => mod.WhiteboardCanvas
    ),
  { ssr: false }
);

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function WhiteboardPage({ params }: Props) {
  const { projectId } = await params;
  const apiBaseUrl = getApiBaseUrl();
  const engineBaseUrl =
    process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:8000";
  const tldrawLicenseKey =
    process.env.TLDRAW_LICENSE_KEY || "";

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
