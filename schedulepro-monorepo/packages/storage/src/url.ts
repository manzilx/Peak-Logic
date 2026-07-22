export const STORAGE_URL_PREFIX = "s3://";

export function isStorageUrl(url: string): boolean {
  return url.startsWith(STORAGE_URL_PREFIX);
}

export function makeStorageUrl(bucket: string, key: string): string {
  return `${STORAGE_URL_PREFIX}${bucket}/${key}`;
}

export function parseStorageUrl(
  url: string
): { bucket: string; key: string } | null {
  if (!isStorageUrl(url)) return null;
  const rest = url.slice(STORAGE_URL_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { bucket: rest.slice(0, slash), key: rest.slice(slash + 1) };
}

/**
 * Object keys embed the user-supplied file name for operator readability
 * only — uniqueness comes from the surrounding id segment. Strip any path
 * components (traversal), non [A-Za-z0-9._-] chars, and leading dots.
 */
export function sanitizeFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 100);
  return cleaned.length > 0 ? cleaned : "file";
}

export function buildImportObjectKey(
  projectId: string,
  uploadId: string,
  fileName: string
): string {
  return `imports/${projectId}/${uploadId}/${sanitizeFileName(fileName)}`;
}

export function buildExportObjectKey(
  projectId: string,
  exportJobId: string,
  fileName: string
): string {
  return `exports/${projectId}/${exportJobId}/${sanitizeFileName(fileName)}`;
}
