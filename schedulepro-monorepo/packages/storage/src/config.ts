export interface StorageConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  forcePathStyle: boolean;
}

export const REQUIRED_STORAGE_ENV_VARS = [
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY"
] as const;

export type ResolvedStorageConfig =
  | { status: "configured"; config: StorageConfig }
  | { status: "unconfigured" }
  | { status: "partial"; missing: string[] };

export function resolveStorageConfig(
  env: Record<string, string | undefined> = process.env
): ResolvedStorageConfig {
  const endpoint = env.S3_ENDPOINT?.trim();
  const bucket = env.S3_BUCKET?.trim();
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();

  const missing = (
    [
      ["S3_ENDPOINT", endpoint],
      ["S3_BUCKET", bucket],
      ["S3_ACCESS_KEY_ID", accessKeyId],
      ["S3_SECRET_ACCESS_KEY", secretAccessKey]
    ] as const
  )
    .filter(([, value]) => !value)
    .map(([name]) => name as string);

  if (missing.length === REQUIRED_STORAGE_ENV_VARS.length) {
    return { status: "unconfigured" };
  }
  if (missing.length > 0) {
    return { status: "partial", missing };
  }
  return {
    status: "configured",
    config: {
      endpoint: endpoint!,
      bucket: bucket!,
      accessKeyId: accessKeyId!,
      secretAccessKey: secretAccessKey!,
      // R2 requires "auto" (empty / us-east-1 alias to it); MinIO accepts anything.
      region: env.S3_REGION?.trim() || "auto",
      // Path-style works for both the R2 account endpoint and localhost MinIO.
      forcePathStyle: env.S3_FORCE_PATH_STYLE?.trim().toLowerCase() !== "false"
    }
  };
}
