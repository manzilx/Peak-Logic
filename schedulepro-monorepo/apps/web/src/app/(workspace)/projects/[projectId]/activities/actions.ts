"use server";

import { getApiClient } from "../../../../../lib/api/client";
import { SCHEDULER_ENGINE_URL } from "../../../../../lib/ai/config";
import type { UpdateActivity } from "@schedulepro/contracts";

export async function updateActivityAction(
  activityId: string,
  data: UpdateActivity
) {
  const api = getApiClient();
  return api.updateActivity(activityId, data);
}

const ENGINE_URL = SCHEDULER_ENGINE_URL;

export async function runCpmAction(projectId: string) {
  const res = await fetch(`${ENGINE_URL}/cpm/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project_id: projectId }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`CPM failed (${res.status}): ${text}`);
  }

  return res.json();
}

export async function getActivityRelationsAction(
  projectId: string,
  activityId: string
) {
  const api = getApiClient();
  const [dependencies, allActivities] = await Promise.all([
    api.listDependencies(projectId),
    api.listActivities(projectId, { pageSize: 5000 }),
  ]);

  const activityMap = new Map<string, { code: string; name: string }>();
  for (const a of allActivities.data) {
    activityMap.set(a.id, { code: a.code, name: a.name });
  }

  const predecessors = dependencies
    .filter((d) => d.successorId === activityId)
    .map((d) => ({
      id: d.id,
      activityId: d.predecessorId,
      code: activityMap.get(d.predecessorId)?.code ?? "?",
      name: activityMap.get(d.predecessorId)?.name ?? "Unknown",
      type: d.type.toUpperCase(),
      lagDays: d.lagDays,
    }));

  const successors = dependencies
    .filter((d) => d.predecessorId === activityId)
    .map((d) => ({
      id: d.id,
      activityId: d.successorId,
      code: activityMap.get(d.successorId)?.code ?? "?",
      name: activityMap.get(d.successorId)?.name ?? "Unknown",
      type: d.type.toUpperCase(),
      lagDays: d.lagDays,
    }));

  return { predecessors, successors };
}

export async function searchActivitiesAction(
  projectId: string,
  params: {
    search?: string;
    status?: string;
    isCritical?: boolean;
    page?: number;
    pageSize?: number;
  }
) {
  const api = getApiClient();
  return api.listActivities(projectId, params);
}
