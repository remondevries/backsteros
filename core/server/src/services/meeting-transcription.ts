import * as meetingService from "./meetings.js";
import {
  MEETING_TRANSCRIPT_MAX_BYTES,
  MeetingTranscriptionError,
  looksLikeInlineTranscriptJson,
  parseMeetingTranscriptJson,
} from "./meeting-transcription-parse.js";
import {
  assertPrivateStorageKey,
  buildMeetingTranscriptStorageKey,
  deleteObject,
  getObject,
  isMeetingTranscriptStorageKey,
  putObject,
} from "../lib/storage.js";

export {
  MEETING_TRANSCRIPT_MAX_BYTES,
  MeetingTranscriptionError,
  parseMeetingTranscriptJson,
} from "./meeting-transcription-parse.js";

export async function assertMeetingExists(
  workspaceId: string,
  meetingId: string,
) {
  return meetingService.getMeetingById(workspaceId, meetingId);
}

export async function storeMeetingTranscriptionJson(
  workspaceId: string,
  meetingId: string,
  raw: string,
): Promise<{ storageKey: string; transcript: unknown }> {
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes > MEETING_TRANSCRIPT_MAX_BYTES) {
    throw new MeetingTranscriptionError(
      "TRANSCRIPT_TOO_LARGE",
      "Transcript is larger than 2 MB.",
    );
  }
  const transcript = parseMeetingTranscriptJson(raw);
  const storageKey = buildMeetingTranscriptStorageKey(meetingId);
  assertPrivateStorageKey(workspaceId, storageKey);
  await putObject(storageKey, raw, "application/json");
  return { storageKey, transcript };
}

export async function loadMeetingTranscriptionJson(
  workspaceId: string,
  stored: string | null,
): Promise<{ transcript: unknown; storageKey: string | null } | null> {
  const value = stored?.trim() || "";
  if (!value) return null;
  if (isMeetingTranscriptStorageKey(value)) {
    assertPrivateStorageKey(workspaceId, value);
    try {
      const object = await getObject(value);
      return {
        transcript: parseMeetingTranscriptJson(object.body),
        storageKey: value,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "STORAGE_OBJECT_NOT_FOUND"
      ) {
        return null;
      }
      throw error;
    }
  }
  if (looksLikeInlineTranscriptJson(value)) {
    return {
      transcript: parseMeetingTranscriptJson(value),
      storageKey: null,
    };
  }
  return null;
}

export async function deleteMeetingTranscriptionObject(
  workspaceId: string,
  stored: string | null,
): Promise<void> {
  const value = stored?.trim() || "";
  if (!isMeetingTranscriptStorageKey(value)) return;
  assertPrivateStorageKey(workspaceId, value);
  try {
    await deleteObject(value);
  } catch {
    // Pointer clear still wins if the blob is already gone.
  }
}
