import type { ReactNode } from "react";
import { Suspense } from "react";
import type { Baseline } from "@schedulepro/contracts";
import { getApiClient } from "../../../../lib/api/client";
import { WorkspaceSidebar } from "../../../../components/layout/workspace-sidebar";
import { BaselineLayoutWrapper } from "../../../../components/baselines/baseline-layout-wrapper";

interface ProjectLayoutProps {
  children: ReactNode;
  params: Promise<{ projectId: string }>;
}

export default async function ProjectLayout({
  children,
  params
}: ProjectLayoutProps) {
  const { projectId } = await params;

  let projectName = projectId;
  let projectStatus = "";
  let projectStartDate = "";
  let baselines: Baseline[] = [];

  try {
    const api = getApiClient();
    const [project, bl] = await Promise.all([
      api.getProject(projectId),
      api.listBaselines(projectId).catch(() => []),
    ]);
    projectName = project.name;
    const raw = project as Record<string, unknown>;
    projectStatus = (raw.status as string) ?? "";
    projectStartDate = (raw.startDate as string) ?? "";
    baselines = bl;
  } catch {
    // Fall back to showing the ID
  }

  return (
    <div className="workspace-layout">
      <WorkspaceSidebar
        projectId={projectId}
        projectName={projectName}
      />
      <main className="workspace-main">
        <div style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "10px 24px",
          borderBottom: "1px solid #e2e8f0",
          background: "#fff",
          fontSize: 13,
          color: "#64748b",
          position: "sticky",
          top: 0,
          zIndex: 10,
        }}>
          <span style={{ fontWeight: 700, color: "#0f172a", fontSize: 14 }}>{projectName}</span>
          {projectStatus && (
            <>
              <span style={{ color: "#cbd5e1" }}>|</span>
              <span style={{ textTransform: "capitalize" }}>{projectStatus.toLowerCase().replace(/_/g, " ")}</span>
            </>
          )}
          {projectStartDate && (
            <>
              <span style={{ color: "#cbd5e1" }}>|</span>
              <span>Start: {projectStartDate}</span>
            </>
          )}
        </div>
        <BaselineLayoutWrapper projectId={projectId} initialBaselines={baselines}>
          {children}
        </BaselineLayoutWrapper>
      </main>
    </div>
  );
}
