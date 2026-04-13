"use client";

import dynamic from "next/dynamic";

const WhiteboardCanvas = dynamic(
  () =>
    import("./whiteboard-canvas").then((m) => m.WhiteboardCanvas),
  { ssr: false }
);

interface Props {
  projectId: string;
  apiBaseUrl: string;
  engineBaseUrl: string;
  tldrawLicenseKey?: string;
}

export function WhiteboardCanvasLoader(props: Props) {
  return <WhiteboardCanvas {...props} />;
}
