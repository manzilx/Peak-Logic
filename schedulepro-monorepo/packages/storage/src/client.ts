import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import type { StorageConfig } from "./config";
import { makeStorageUrl, parseStorageUrl, sanitizeFileName } from "./url";

export interface PresignOptions {
  expiresInSeconds?: number;
  downloadFileName?: string;
}

export interface StorageClient {
  /** Uploads to the configured bucket; returns the s3://bucket/key storage URL. */
  putObject(key: string, body: Buffer, contentType: string): Promise<string>;
  /** Reads take the FULL storage URL — the bucket comes from the URL, not config. */
  getObject(storageUrl: string): Promise<Buffer>;
  deleteObject(storageUrl: string): Promise<void>;
  presignGetUrl(storageUrl: string, options?: PresignOptions): Promise<string>;
}

export function createStorageClient(config: StorageConfig): StorageClient {
  const s3 = new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: config.forcePathStyle,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey
    }
  });

  function requireParsed(storageUrl: string): { bucket: string; key: string } {
    const parsed = parseStorageUrl(storageUrl);
    if (!parsed) {
      throw new Error(`Not a storage URL: ${storageUrl.slice(0, 40)}`);
    }
    // Refuse to read, delete, or presign anything outside our own bucket.
    // Stored URLs carry their bucket so a later bucket rename can't orphan
    // old rows — but that means a URL which ever reaches here from an
    // untrusted source could otherwise point the service's credentials at
    // someone else's data. This is the single choke point that all three
    // authenticated operations share, so the check lives here rather than
    // in each caller.
    if (parsed.bucket !== config.bucket) {
      throw new Error(
        `Refusing to operate on bucket "${parsed.bucket}" — this client is configured for "${config.bucket}"`
      );
    }
    return parsed;
  }

  return {
    async putObject(key, body, contentType) {
      await s3.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: body,
          ContentType: contentType
        })
      );
      return makeStorageUrl(config.bucket, key);
    },

    async getObject(storageUrl) {
      const { bucket, key } = requireParsed(storageUrl);
      const response = await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: key })
      );
      if (!response.Body) {
        throw new Error(`Object ${storageUrl} returned no body`);
      }
      return Buffer.from(await response.Body.transformToByteArray());
    },

    async deleteObject(storageUrl) {
      const { bucket, key } = requireParsed(storageUrl);
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },

    async presignGetUrl(storageUrl, options = {}) {
      const { bucket, key } = requireParsed(storageUrl);
      const command = new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        // The <a download> attribute is ignored cross-origin, so the
        // signed URL itself must force attachment + filename.
        ...(options.downloadFileName
          ? {
              ResponseContentDisposition: `attachment; filename="${sanitizeFileName(options.downloadFileName)}"`
            }
          : {})
      });
      return getSignedUrl(s3, command, {
        expiresIn: options.expiresInSeconds ?? 3600
      });
    }
  };
}
