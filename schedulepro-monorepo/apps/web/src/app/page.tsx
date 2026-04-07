import Link from "next/link";

import { AppShell } from "../components/layout/app-shell";
import { StatusBadge } from "../components/feedback/status-badge";
import { DeleteProjectButton } from "../components/projects/delete-project-button";
import { getApiClient } from "../lib/api/client";

export default async function HomePage() {
  const api = getApiClient();

  let projects: Array<{
    id: string;
    name: string;
    status: string;
    dataDate?: string | null;
  }> = [];
  let loadError: string | null = null;

  try {
    projects = await api.getProjects();
  } catch (error) {
    loadError =
      error instanceof Error ? error.message : "Failed to load project data";
  }

  return (
    <AppShell title="Peak Logic Platform">
      <div className="stack">
        <p className="eyebrow">Projects</p>
        <h1>Select a project to open the workspace</h1>
        <p className="muted">
          Each project workspace includes a dashboard, activities, WBS, Gantt,
          delay analysis, resources, baselines, imports, and compute jobs.
        </p>

        <section className="panel">
          <div className="row">
            <h2>Projects</h2>
            <StatusBadge
              label={loadError ? "api unavailable" : "api connected"}
            />
          </div>
          {loadError ? (
            <p className="muted">{loadError}</p>
          ) : projects.length === 0 ? (
            <p className="muted">
              No projects found. Start local services and run{" "}
              <code>pnpm db:seed</code>.
            </p>
          ) : (
            <ul className="project-list">
              {projects.map((project) => (
                <li key={project.id} className="project-card">
                  <div className="project-header">
                    <div className="stack-tight">
                      <Link
                        href={`/projects/${project.id}/dashboard`}
                        style={{ fontWeight: 600 }}
                      >
                        {project.name}
                      </Link>
                      <span className="muted">{project.id}</span>
                      {project.dataDate && (
                        <span className="muted">
                          Data date: {project.dataDate}
                        </span>
                      )}
                    </div>
                    <StatusBadge label={project.status} />
                  </div>
                  <div className="row" style={{ marginTop: "0.5rem", justifyContent: "space-between", alignItems: "center" }}>
                    <Link
                      href={`/projects/${project.id}/dashboard`}
                      className="sidebar-link"
                      style={{
                        padding: "0.4rem 0.8rem",
                        background: "#0f172a",
                        color: "#fff",
                        borderRadius: "8px",
                        fontSize: "0.85rem"
                      }}
                    >
                      Open Workspace
                    </Link>
                    <DeleteProjectButton
                      projectId={project.id}
                      projectName={project.name}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </AppShell>
  );
}
