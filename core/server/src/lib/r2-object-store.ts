/**
 * Private BacksterOS R2 bucket (ADR-035). Not the WordPress `ld-wp-media` bucket.
 * Credentials come from the process env. `index.ts` may fill them from
 * `~/.config/secrets/backsteros-r2.env` before listen.
 */

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";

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
    };
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
}

export async function getR2Object(
  key: string,
): Promise<{ bytes: Buffer; contentType: string | null } | null> {
  const { client: s3, bucket } = r2Client();
  try {
    const out = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key }),
    );
    if (!out.Body) return null;
    const bytes = Buffer.from(await out.Body.transformToByteArray());
    return { bytes, contentType: out.ContentType ?? null };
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
