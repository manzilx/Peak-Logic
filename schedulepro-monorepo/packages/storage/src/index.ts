export * from "./config";
export * from "./url";
export { createStorageClient } from "./client";
export type { StorageClient, PresignOptions } from "./client";

import { resolveStorageConfig, REQUIRED_STORAGE_ENV_VARS } from "./config";
import { createStorageClient } from "./client";
import type { StorageClient } from "./client";

let cachedStorage: StorageClient | null | undefined;

/**
 * Lazily resolves storage from process.env, once per process.
 * Returns null when unconfigured (callers fall back to data URIs).
 * A PARTIAL configuration also returns null but reports loudly via
 * onConfigError — misconfiguration must not be silent.
 */
export function getStorage(
  onConfigError: (message: string) => void = console.error
): StorageClient | null {
  if (cachedStorage !== undefined) return cachedStorage;
  const resolved = resolveStorageConfig();
  if (resolved.status === "configured") {
    cachedStorage = createStorageClient(resolved.config);
  } else {
    if (resolved.status === "partial") {
      onConfigError(
        `Object storage is PARTIALLY configured — missing ${resolved.missing.join(", ")}. ` +
          `Falling back to data-URI file storage. Set all of ${REQUIRED_STORAGE_ENV_VARS.join(", ")} to enable object storage.`
      );
    }
    cachedStorage = null;
  }
  return cachedStorage;
}

/** Test hook only. */
export function resetStorageForTests(): void {
  cachedStorage = undefined;
}
