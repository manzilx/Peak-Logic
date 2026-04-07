"use server";

import { getApiClient } from "../lib/api/client";

export async function deleteProjectAction(projectId: string) {
  const api = getApiClient();
  return api.deleteProject(projectId);
}
