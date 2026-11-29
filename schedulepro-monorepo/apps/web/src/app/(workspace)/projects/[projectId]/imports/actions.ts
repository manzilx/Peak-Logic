"use server";

import { getApiClient } from "../../../../../lib/api/client";
import { schedulerAccessHeaders } from "../../../../../lib/scheduling-engine";

export async function listImportJobsAction(projectId: string) {
  const api = getApiClient();
  return api.listImportJobs(projectId);
}

export async function createImportJobAction(input: {
  projectId: string;
  format: "csv" | "xlsx" | "xer";
  fileName: string;
  fileContent: string;
}) {
  const api = getApiClient(undefined, await schedulerAccessHeaders());
  return api.createImportJob(input);
}

export async function deleteImportJobAction(id: string) {
  const api = getApiClient();
  return api.deleteImportJob(id);
}
