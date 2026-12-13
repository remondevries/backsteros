export const MEETING_TRANSCRIPT_MAX_BYTES = 2_000_000;

export class MeetingTranscriptionError extends Error {
  constructor(
    public readonly code: "INVALID_TRANSCRIPT" | "TRANSCRIPT_TOO_LARGE",
    message: string,
  ) {
    super(message);
    this.name = "MeetingTranscriptionError";
  }
}

export function looksLikeInlineTranscriptJson(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("{") && trimmed.endsWith("}");
}

export function parseMeetingTranscriptJson(raw: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new MeetingTranscriptionError(
      "INVALID_TRANSCRIPT",
      "This file is not a Firm meeting transcript.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MeetingTranscriptionError(
      "INVALID_TRANSCRIPT",
      "This file is not a Firm meeting transcript.",
    );
  }
  const row = parsed as Record<string, unknown>;
  if (row.version !== "1.0") {
    throw new MeetingTranscriptionError(
      "INVALID_TRANSCRIPT",
      "This file is not a Firm meeting transcript.",
    );
  }
  if (!Array.isArray(row.speakers) || !Array.isArray(row.segments)) {
    throw new MeetingTranscriptionError(
      "INVALID_TRANSCRIPT",
      "This file is not a Firm meeting transcript.",
    );
  }
  const speakers = row.speakers.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      typeof (entry as { speakerId?: unknown }).speakerId === "string" &&
      (entry as { speakerId: string }).speakerId.trim(),
  );
  const segments = row.segments.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      typeof (entry as { id?: unknown }).id === "string" &&
      typeof (entry as { speakerId?: unknown }).speakerId === "string" &&
      typeof (entry as { start?: unknown }).start === "number" &&
      typeof (entry as { end?: unknown }).end === "number",
  );
  if (speakers.length === 0 || segments.length === 0) {
    throw new MeetingTranscriptionError(
      "INVALID_TRANSCRIPT",
      "This file is not a Firm meeting transcript.",
    );
  }
  return parsed;
}
