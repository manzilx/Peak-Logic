"use server";

import { getApiClient } from "../../../../../lib/api/client";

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
  const api = getApiClient();
  return api.createImportJob(input);
}

export async function deleteImportJobAction(id: string) {
  const api = getApiClient();
  return api.deleteImportJob(id);
}
