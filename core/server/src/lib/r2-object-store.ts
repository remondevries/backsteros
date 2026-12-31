/**
 * Private BacksterOS R2 bucket (ADR-035). Not the WordPress `ld-wp-media` bucket.
 * Credentials come from the process env. `index.ts` may fill them from
 * `~/.config/secrets/backsteros-r2.env` before listen.
 */

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { StreamFileError, type FileInputStream } from "./stream-file.js";

/** Ignore sub-second clock skew so our own upload does not look stale. */
export const R2_LOCAL_FRESHNESS_SLACK_MS = 2_000;

export type R2Config = {
  bucket: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
};

let client: S3Client | null = null;
let clientKey = "";

export function readR2Config(
  env: NodeJS.ProcessEnv = process.env,
): R2Config | null {
  const bucket = env.BACKSTEROS_R2_BUCKET?.trim() || "";
  const endpoint = env.BACKSTEROS_R2_ENDPOINT?.trim() || "";
  const accessKeyId = env.BACKSTEROS_R2_ACCESS_KEY_ID?.trim() || "";
  const secretAccessKey = env.BACKSTEROS_R2_SECRET_ACCESS_KEY?.trim() || "";
  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) return null;
  return {
    bucket,
    endpoint,
    accessKeyId,
    secretAccessKey,
    region: env.BACKSTEROS_R2_REGION?.trim() || "auto",
  };
}

export function isR2Configured(env: NodeJS.ProcessEnv = process.env): boolean {
  return readR2Config(env) != null;
}

/**
 * Cloud-only feature flag (default off): store non-Markdown files under
 * Projects/{key}/Documents/ in R2 only, without a permanent cloud disk copy.
 */
export function isR2OnlyBinaryDocumentsFlagEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.BACKSTEROS_R2_ONLY_BINARY_DOCUMENTS?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function isCloudR2OnlyBinaryDocumentsEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "cloud" &&
    isR2Configured(env) &&
    isR2OnlyBinaryDocumentsFlagEnabled(env)
  );
}

/**
 * Cloud-only feature flag (default off, OS-230 Phase 2): store ALL in-scope
 * Firm vault data in R2 only (Letters, Spaces, Journal, Markdown project
 * documents, Project Updates, .backsteros attachments/avatars/covers, plus
 * binary project documents). Codebases remain out of scope.
 */
export function isR2OnlyAllVaultDataFlagEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.BACKSTEROS_R2_ONLY_ALL_VAULT_DATA?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function isCloudR2OnlyAllVaultDataEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "cloud" &&
    isR2Configured(env) &&
    isR2OnlyAllVaultDataFlagEnabled(env)
  );
}

/**
 * Mac local-core feature flag (default off, OS-232): automatically push
 * eligible Codebase source files from Mac ~/BacksterOS/Projects/<KEY>/Codebase
 * directly to Cloudflare R2 using the shared exclusion rules.
 */
export function isCodebaseR2SyncFlagEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.BACKSTEROS_CODEBASE_R2_SYNC?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function isLocalCodebaseR2SyncEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "local" &&
    isR2Configured(env) &&
    isCodebaseR2SyncFlagEnabled(env)
  );
}

/**
 * Fallback flag (default off): when set alongside R2-only mode, spool incoming
 * uploads to a temp file in os.tmpdir(), upload to R2, and delete that temp
 * file immediately after R2 confirms. Escape hatch if direct streaming misbehaves.
 */
export function isR2UploadTempSpoolFallbackEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.BACKSTEROS_R2_UPLOAD_TEMP_SPOOL?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export class RangeNotSatisfiableError extends Error {
  constructor(public readonly totalSize: number | null) {
    super("Range not satisfiable");
    this.name = "RangeNotSatisfiableError";
  }
}

/**
 * Cloud-core refuses blob bytes until the shared store exists. Once R2 is
 * configured, missing objects are a normal 404 from storage.
 */
export function blobReadsRequireLocalCore(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "cloud" &&
    !isR2Configured(env)
  );
}

export function shouldRefreshLocalFromRemote(
  localMtimeMs: number | null,
  remoteMtimeMs: number | null,
): boolean {
  if (remoteMtimeMs == null) return false;
  if (localMtimeMs == null) return true;
  return remoteMtimeMs > localMtimeMs + R2_LOCAL_FRESHNESS_SLACK_MS;
}

function r2Client(): { client: S3Client; bucket: string } {
  const config = readR2Config();
  if (!config) {
    throw new Error("R2_NOT_CONFIGURED");
  }
  const key = `${config.endpoint}|${config.bucket}|${config.accessKeyId}`;
  if (!client || clientKey !== key) {
    client = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
    clientKey = key;
  }
  return { client, bucket: config.bucket };
}

function isMissingObject(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String(error.name) : "";
  const code =
    "$metadata" in error
      ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata
          ?.httpStatusCode
      : undefined;
  return name === "NotFound" || name === "NoSuchKey" || code === 404;
}

export async function headR2Object(
  key: string,
): Promise<{
  lastModifiedMs: number;
  etag: string | null;
  size: number | null;
} | null> {
  const { client: s3, bucket } = r2Client();
  try {
    const out = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );
    return {
      lastModifiedMs: out.LastModified?.getTime() ?? 0,
      etag: out.ETag ?? null,
      size: out.ContentLength ?? null,
    };
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
}

export async function putR2Object(
  key: string,
  body: Uint8Array,
  contentType: string,
): Promise<void> {
  const { client: s3, bucket } = r2Client();
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

/** Short-lived browser PUT URL; caller must send the same Content-Type. */
let streamClient: S3Client | null = null;
let streamClientKey = "";

export async function putR2ObjectFile(
  key: string,
  absolute: string,
  byteSize: number,
  contentType: string,
): Promise<void> {
  const config = readR2Config();
  if (!config) throw new Error("R2_NOT_CONFIGURED");
  const keyId = config.endpoint + "\n" + config.accessKeyId + "\n" + config.secretAccessKey;
  if (!streamClient || streamClientKey !== keyId) {
    streamClient?.destroy();
    // Keep the same fixed-length PutObject format as buffered uploads.
    streamClient = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    streamClientKey = keyId;
  }
  const stream = createReadStream(absolute);
  try {
    await streamClient.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: stream,
        ContentLength: byteSize,
        ContentType: contentType,
      }),
    );
  } finally {
    stream.destroy();
  }
}

const R2_MULTIPART_PART_SIZE = 5 * 1024 * 1024; // 5 MiB S3/R2 minimum part size

async function* iterateInputChunks(
  input: FileInputStream,
): AsyncGenerator<Buffer> {
  if (!input) return;
  if (typeof (input as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (input as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  for await (const chunk of input as AsyncIterable<Uint8Array | Buffer | string>) {
    if (!chunk) continue;
    const buf =
      typeof chunk === "string"
        ? Buffer.from(chunk)
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (buf.byteLength > 0) yield buf;
  }
}

/**
 * Stream an incoming body directly to R2 with ZERO local disk writes.
 * Uses single PutObject for bodies < 5 MiB and S3 multipart upload for >= 5 MiB,
 * computing SHA-256 and byteSize on the fly.
 */
export async function putR2ObjectStream(
  key: string,
  input: FileInputStream,
  contentType: string,
  options: {
    maxBytes: number;
    rejectEmpty?: boolean;
    expectedSize?: number;
    expectedChecksum?: string;
    partSizeBytes?: number;
  },
): Promise<{ byteSize: number; checksum: string; etag: string; multipart: boolean }> {
  const { client: s3, bucket } = r2Client();
  const partSize = Math.max(1024, options.partSizeBytes ?? R2_MULTIPART_PART_SIZE);
  const hash = createHash("sha256");
  let totalBytes = 0;
  let buffered: Buffer[] = [];
  let bufferedBytes = 0;
  let uploadId: string | null = null;
  const completedParts: Array<{ PartNumber: number; ETag: string }> = [];

  const flushPart = async (partBytes: Buffer): Promise<void> => {
    if (!uploadId) {
      const created = await s3.send(
        new CreateMultipartUploadCommand({
          Bucket: bucket,
          Key: key,
          ContentType: contentType,
        }),
      );
      if (!created.UploadId) {
        throw new Error("R2 multipart upload did not return an UploadId");
      }
      uploadId = created.UploadId;
    }
    const partNumber = completedParts.length + 1;
    const uploaded = await s3.send(
      new UploadPartCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: partBytes,
        ContentLength: partBytes.byteLength,
      }),
    );
    completedParts.push({
      PartNumber: partNumber,
      ETag: uploaded.ETag ?? "",
    });
  };

  try {
    for await (const chunk of iterateInputChunks(input)) {
      totalBytes += chunk.byteLength;
      if (totalBytes > options.maxBytes) {
        throw new StreamFileError(
          "payload_too_large",
          "File exceeds " + options.maxBytes + " bytes",
        );
      }
      hash.update(chunk);
      buffered.push(chunk);
      bufferedBytes += chunk.byteLength;

      while (bufferedBytes >= partSize) {
        const combined =
          buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered, bufferedBytes);
        const toSend = combined.subarray(0, partSize);
        const remainder = combined.subarray(partSize);
        buffered = remainder.byteLength > 0 ? [Buffer.from(remainder)] : [];
        bufferedBytes = remainder.byteLength;
        await flushPart(toSend);
      }
    }

    if (options.rejectEmpty && totalBytes === 0) {
      throw new StreamFileError("empty_body", "Upload body cannot be empty");
    }
    const checksum = hash.digest("hex");
    if (options.expectedSize !== undefined && totalBytes !== options.expectedSize) {
      throw new StreamFileError(
        "incomplete_body",
        "Expected " + options.expectedSize + " bytes, got " + totalBytes,
      );
    }
    if (
      options.expectedChecksum &&
      checksum !== options.expectedChecksum.trim().toLowerCase()
    ) {
      throw new StreamFileError("incomplete_body", "Stream checksum mismatch");
    }

    if (!uploadId) {
      const body =
        buffered.length === 0
          ? Buffer.alloc(0)
          : buffered.length === 1
            ? buffered[0]!
            : Buffer.concat(buffered, bufferedBytes);
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: body.byteLength,
          ContentType: contentType,
        }),
      );
      return {
        byteSize: totalBytes,
        checksum,
        etag: checksum.slice(0, 32),
        multipart: false,
      };
    }

    if (bufferedBytes > 0) {
      const tail =
        buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered, bufferedBytes);
      await flushPart(tail);
    }
    await s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: completedParts },
      }),
    );
    return {
      byteSize: totalBytes,
      checksum,
      etag: checksum.slice(0, 32),
      multipart: true,
    };
  } catch (error) {
    if (uploadId) {
      await s3
        .send(
          new AbortMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
          }),
        )
        .catch(() => {});
    }
    throw error;
  }
}

export async function presignR2PutObject(
  key: string,
  contentType: string,
  expiresInSeconds = 3600,
): Promise<string> {
  const { client: s3, bucket } = r2Client();
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    ContentType: contentType,
  });
  // client-s3 / s3-request-presigner ship slightly different Client generics.
  return getSignedUrl(s3 as never, command as never, {
    expiresIn: expiresInSeconds,
  });
}

/** Short-lived public GET URL (Instagram downloads post images from one). */
export async function presignR2GetObject(
  key: string,
  expiresInSeconds = 3600,
): Promise<string> {
  const { client: s3, bucket } = r2Client();
  const command = new GetObjectCommand({ Bucket: bucket, Key: key });
  return getSignedUrl(s3 as never, command as never, {
    expiresIn: expiresInSeconds,
  });
}

export type R2ObjectStream = {
  body: Readable;
  statusCode: number;
  contentType: string | null;
  contentLength: number | null;
  contentRange: string | null;
  acceptRanges: string;
  etag: string | null;
  lastModifiedMs: number;
};

/** Stream object bytes; pass HTTP Range (e.g. `bytes=0-`) for seeking. */
export async function getR2ObjectStream(
  key: string,
  range?: string | null,
): Promise<R2ObjectStream | null> {
  const { client: s3, bucket } = r2Client();
  const trimmedRange = range?.trim() || undefined;
  try {
    const out = await s3.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(trimmedRange ? { Range: trimmedRange } : {}),
      }),
    );
    if (!out.Body) return null;
    const body = out.Body as Readable;
    const statusCode =
      trimmedRange || out.$metadata.httpStatusCode === 206 ? 206 : 200;
    return {
      body,
      statusCode,
      contentType: out.ContentType ?? null,
      contentLength: out.ContentLength ?? null,
      contentRange: out.ContentRange ?? null,
      acceptRanges: "bytes",
      etag: out.ETag ?? null,
      lastModifiedMs: out.LastModified?.getTime() ?? 0,
    };
  } catch (error) {
    if (isMissingObject(error)) return null;
    const status =
      error && typeof error === "object" && "$metadata" in error
        ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata
            ?.httpStatusCode
        : undefined;
    const name =
      error && typeof error === "object" && "name" in error
        ? String((error as { name?: unknown }).name)
        : "";
    if (status === 416 || name === "InvalidRange") {
      const head = await headR2Object(key).catch(() => null);
      throw new RangeNotSatisfiableError(head?.size ?? null);
    }
    throw error;
  }
}

export type R2ListedObject = {
  key: string;
  size: number;
  lastModifiedMs: number;
  etag: string | null;
};

export async function listR2Objects(
  prefix?: string,
): Promise<R2ListedObject[]> {
  const { client: s3, bucket } = r2Client();
  const out: R2ListedObject[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        ...(prefix ? { Prefix: prefix } : {}),
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        MaxKeys: 1000,
      }),
    );
    for (const item of page.Contents ?? []) {
      if (!item.Key) continue;
      out.push({
        key: item.Key,
        size: item.Size ?? 0,
        lastModifiedMs: item.LastModified?.getTime() ?? 0,
        etag: item.ETag ?? null,
      });
    }
    continuationToken = page.IsTruncated
      ? page.NextContinuationToken
      : undefined;
  } while (continuationToken);
  return out;
}

export async function getR2Object(
  key: string,
): Promise<{ bytes: Buffer; contentType: string | null; lastModifiedMs: number } | null> {
  const { client: s3, bucket } = r2Client();
  try {
    const out = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key }),
    );
    if (!out.Body) return null;
    const bytes = Buffer.from(await out.Body.transformToByteArray());
    return {
      bytes,
      contentType: out.ContentType ?? null,
      lastModifiedMs: out.LastModified?.getTime() ?? 0,
    };
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
}

export async function deleteR2Object(key: string): Promise<void> {
  const { client: s3, bucket } = r2Client();
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  } catch (error) {
    if (isMissingObject(error)) return;
    throw error;
  }
}

/** @returns false when the source key is not in the bucket. */
export async function copyR2Object(
  fromKey: string,
  toKey: string,
): Promise<boolean> {
  if (fromKey === toKey) return true;
  const head = await headR2Object(fromKey);
  if (!head) return false;
  const { client: s3, bucket } = r2Client();
  await s3.send(
    new CopyObjectCommand({
      Bucket: bucket,
      Key: toKey,
      CopySource: `${bucket}/${encodeURIComponent(fromKey).replace(/%2F/g, "/")}`,
    }),
  );
  return true;
}
