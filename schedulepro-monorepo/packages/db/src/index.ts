export * from "./client";

export interface TenantScope {
  organizationId: string;
}

export function databaseHealth() {
  return {
    service: "database",
    status: "ok" as const
  };
}
