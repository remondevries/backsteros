import { Readable } from "node:stream";

import * as meetingService from "./meetings.js";
import {
  assertPrivateStorageKey,
  buildMeetingRecordingStorageKey,
  deleteObject,
  isMeetingRecordingStorageKey,
} from "../lib/storage.js";
import {
  getR2ObjectStream,
  headR2Object,
  isR2Configured,
  presignR2PutObject,
  type R2ObjectStream,
} from "../lib/r2-object-store.js";

/** Single PutObject cap (R2/S3). */
export const MEETING_RECORDING_MAX_BYTES = 5_368_709_120;

const UPLOAD_URL_TTL_SECONDS = 3600;

const VIDEO_CONTENT_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-msvideo",
  "video/x-matroska",
  "video/mpeg",
  "video/ogg",
]);

const VIDEO_EXTENSIONS = new Set([
  "mp4",
  "webm",
  "mov",
  "m4v",
  "avi",
  "mkv",
  "mpeg",
  "mpg",
  "ogv",
]);

export class MeetingRecordingError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MeetingRecordingError";
    this.code = code;
  }
}

export function resolveMeetingRecordingContentType(
  contentType: string | null | undefined,
  fileName: string,
): string {
  const header = contentType?.split(";")[0]?.trim().toLowerCase() || "";
  if (VIDEO_CONTENT_TYPES.has(header)) return header;
  if (header.startsWith("video/")) return header;
  const ext = fileName.trim().match(/\.([a-z0-9]{1,16})$/i)?.[1]?.toLowerCase();
  if (ext && VIDEO_EXTENSIONS.has(ext)) {
    if (ext === "mov" || ext === "m4v") return "video/quicktime";
    if (ext === "webm") return "video/webm";
    if (ext === "mkv") return "video/x-matroska";
    if (ext === "avi") return "video/x-msvideo";
    if (ext === "mpeg" || ext === "mpg") return "video/mpeg";
    if (ext === "ogv") return "video/ogg";
    return "video/mp4";
  }
  throw new MeetingRecordingError(
    "INVALID_CONTENT_TYPE",
    "Recording must be a video file.",
  );
}

export async function createMeetingRecordingUploadUrl(
  workspaceId: string,
  meetingId: string,
  input: { fileName: string; contentType?: string | null; byteSize: number },
): Promise<{ uploadUrl: string; storageKey: string; contentType: string }> {
  if (!isR2Configured()) {
    throw new MeetingRecordingError(
      "R2_NOT_CONFIGURED",
      "Object storage is not configured for meeting recordings.",
    );
  }
  const meeting = await meetingService.getMeetingById(workspaceId, meetingId);
  if (!meeting) {
    throw new MeetingRecordingError("MEETING_NOT_FOUND", "Meeting not found.");
  }
  const byteSize = input.byteSize;
  if (!Number.isFinite(byteSize) || byteSize <= 0) {
    throw new MeetingRecordingError(
      "INVALID_SIZE",
      "Recording file is empty.",
    );
  }
  if (byteSize > MEETING_RECORDING_MAX_BYTES) {
    throw new MeetingRecordingError(
      "RECORDING_TOO_LARGE",
      "Recording must be 5 GB or smaller.",
    );
  }
  const fileName = input.fileName.trim() || "recording.mp4";
  const contentType = resolveMeetingRecordingContentType(
    input.contentType,
    fileName,
  );
  const storageKey = buildMeetingRecordingStorageKey(meetingId, fileName);
  assertPrivateStorageKey(workspaceId, storageKey);
  const uploadUrl = await presignR2PutObject(
    storageKey,
    contentType,
    UPLOAD_URL_TTL_SECONDS,
  );
  return { uploadUrl, storageKey, contentType };
}

export async function completeMeetingRecordingUpload(
  workspaceId: string,
  meetingId: string,
  input: { storageKey: string; contentType?: string | null; byteSize?: number },
): Promise<{ storageKey: string; previousRecordingUrl: string | null }> {
  if (!isR2Configured()) {
    throw new MeetingRecordingError(
      "R2_NOT_CONFIGURED",
      "Object storage is not configured for meeting recordings.",
    );
  }
  const existing = await meetingService.getMeetingRow(workspaceId, meetingId);
  if (!existing) {
    throw new MeetingRecordingError("MEETING_NOT_FOUND", "Meeting not found.");
  }
  const storageKey = input.storageKey.trim();
  if (!isMeetingRecordingStorageKey(storageKey)) {
    throw new MeetingRecordingError(
      "INVALID_STORAGE_KEY",
      "Invalid recording storage key.",
    );
  }
  if (!storageKey.includes(`/${meetingId}/`)) {
    throw new MeetingRecordingError(
      "INVALID_STORAGE_KEY",
      "Recording key does not match this meeting.",
    );
  }
  assertPrivateStorageKey(workspaceId, storageKey);
  const head = await headR2Object(storageKey);
  if (!head || head.size == null || head.size <= 0) {
    throw new MeetingRecordingError(
      "UPLOAD_MISSING",
      "Uploaded recording was not found in storage.",
    );
  }
  if (
    typeof input.byteSize === "number" &&
    Number.isFinite(input.byteSize) &&
    input.byteSize > 0 &&
    head.size !== input.byteSize
  ) {
    throw new MeetingRecordingError(
      "SIZE_MISMATCH",
      "Uploaded recording size does not match.",
    );
  }

  const previous = existing.recordingUrl?.trim() || null;
  return { storageKey, previousRecordingUrl: previous };
}

export async function replacePreviousMeetingRecordingObject(
  workspaceId: string,
  previous: string | null,
  nextStorageKey: string,
): Promise<void> {
  const value = previous?.trim() || "";
  if (!isMeetingRecordingStorageKey(value) || value === nextStorageKey) return;
  assertPrivateStorageKey(workspaceId, value);
  try {
    await deleteObject(value);
  } catch {
    /* replace still wins */
  }
}

/** Drive file id from a stored meeting recording link, if the URL is a Drive file. */
export function meetingRecordingDriveFileId(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  if (host !== "drive.google.com" && host !== "docs.google.com") return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const fileIndex = parts.indexOf("file");
  const pathId =
    fileIndex >= 0 && parts[fileIndex + 1] === "d"
      ? parts[fileIndex + 2]?.trim() || ""
      : "";
  const queryId = url.searchParams.get("id")?.trim() || "";
  const fileId = pathId || queryId;
  return /^[A-Za-z0-9_-]{10,}$/.test(fileId) ? fileId : null;
}

export async function streamMeetingRecording(
  workspaceId: string,
  meetingId: string,
  range?: string | null,
): Promise<
  | { kind: "stream"; stream: R2ObjectStream; storageKey: string }
  | { kind: "drive"; fileId: string }
  | { kind: "missing" }
  | { kind: "not_recording" }
> {
  const meeting = await meetingService.getMeetingById(workspaceId, meetingId);
  if (!meeting) return { kind: "missing" };
  const stored = meeting.recordingUrl?.trim() || "";
  if (!stored) return { kind: "missing" };
  const driveFileId = meetingRecordingDriveFileId(stored);
  if (driveFileId) return { kind: "drive", fileId: driveFileId };
  if (!isMeetingRecordingStorageKey(stored)) return { kind: "not_recording" };
  assertPrivateStorageKey(workspaceId, stored);
  if (!isR2Configured()) {
    throw new MeetingRecordingError(
      "R2_NOT_CONFIGURED",
      "Object storage is not configured for meeting recordings.",
    );
  }
  const stream = await getR2ObjectStream(stored, range);
  if (!stream) return { kind: "missing" };
  return { kind: "stream", stream, storageKey: stored };
}

export async function deleteMeetingRecordingObject(
  workspaceId: string,
  stored: string | null,
): Promise<void> {
  const value = stored?.trim() || "";
  if (!isMeetingRecordingStorageKey(value)) return;
  assertPrivateStorageKey(workspaceId, value);
  try {
    await deleteObject(value);
  } catch {
    /* pointer clear still wins */
  }
}

/** Hono/Response-friendly web stream from Node Readable. */
export function nodeReadableToWeb(
  readable: Readable,
): ReadableStream<Uint8Array> {
  return Readable.toWeb(readable) as ReadableStream<Uint8Array>;
}
