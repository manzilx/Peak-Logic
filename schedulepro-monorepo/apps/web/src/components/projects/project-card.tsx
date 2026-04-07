"use client";

import { Button } from "@schedulepro/ui";
import type { ComputeJob } from "@schedulepro/contracts";
import { useEffect, useState, useTransition } from "react";
import { getApiClient } from "../../lib/api/client";

import { StatusBadge } from "../feedback/status-badge";

interface ProjectCardProps {
  apiBaseUrl: string;
  initialJobs: ComputeJob[];
  project: {
    id: string;
    name: string;
    status: string;
  };
}

export function ProjectCard(props: ProjectCardProps) {
  const [jobs, setJobs] = useState(props.initialJobs);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  async function refreshJobs() {
    try {
      const api = getApiClient(props.apiBaseUrl);
      const nextJobs = await api.listComputeJobs(props.project.id);
      setJobs(nextJobs);
      setError(null);
    } catch (refreshError) {
      setError(
        refreshError instanceof Error
          ? refreshError.message
          : "Failed to refresh compute jobs"
      );
    }
  }

  async function runCpm() {
    try {
      const api = getApiClient(props.apiBaseUrl);
      await api.createComputeJob({
        projectId: props.project.id,
        type: "cpm"
      });

      await refreshJobs();
    } catch (runError) {
      setError(
        runError instanceof Error
          ? runError.message
          : "Failed to start CPM job"
      );
    }
  }

  useEffect(() => {
    const hasActiveJob = jobs.some(
      (job) => job.status === "queued" || job.status === "running"
    );

    if (!hasActiveJob) {
      return;
    }

    const timer = window.setInterval(() => {
      startTransition(() => {
        void refreshJobs();
      });
    }, 3000);

    return () => window.clearInterval(timer);
  }, [jobs]);

  return (
    <li className="project-card">
      <div className="project-header">
        <div className="stack-tight">
          <strong>{props.project.name}</strong>
          <span className="muted">{props.project.id}</span>
        </div>
        <StatusBadge label={props.project.status} />
      </div>

      <div className="row">
        <Button disabled={isPending} onClick={() => void runCpm()}>
          Run CPM
        </Button>
        <Button
          disabled={isPending}
          onClick={() => {
            startTransition(() => {
              void refreshJobs();
            });
          }}
          style={{ background: "#ffffff", color: "#0f172a" }}
        >
          Refresh Jobs
        </Button>
      </div>

      {error ? <p className="error-text">{error}</p> : null}

      {jobs.length === 0 ? (
        <p className="muted">No compute jobs yet.</p>
      ) : (
        <ul className="job-list">
          {jobs.map((job) => (
            <li key={job.id} className="job-card">
              <div className="job-row">
                <code>{job.type}</code>
                <StatusBadge label={job.status} />
              </div>
              <span className="muted">{job.id}</span>
              {job.result?.projectFinish ? (
                <p className="muted">
                  Finish: <strong>{job.result.projectFinish}</strong>
                </p>
              ) : null}
              {job.errorMessage ? (
                <p className="error-text">{job.errorMessage}</p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
