"use server";

import { getApiClient } from "../../../../../lib/api/client";
import type { CreateBaseline, UpdateBaseline } from "@schedulepro/contracts";

export async function listBaselinesAction(projectId: string) {
  const api = getApiClient();
  return api.listBaselines(projectId);
}

export async function createBaselineAction(input: CreateBaseline) {
  const api = getApiClient();
  return api.createBaseline(input);
}

export async function updateBaselineAction(id: string, input: UpdateBaseline) {
  const api = getApiClient();
  return api.updateBaseline(id, input);
}

export async function setActiveBaselineAction(id: string, projectId: string) {
  const api = getApiClient();
  return api.setActiveBaseline(id, projectId);
}

export async function compareBaselineAction(id: string) {
  const api = getApiClient();
  return api.compareBaseline(id);
}
