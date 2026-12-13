import assert from "node:assert/strict";
import test from "node:test";

import {
  MeetingTranscriptionError,
  parseMeetingTranscriptJson,
} from "./meeting-transcription-parse.js";
import { isMeetingTranscriptStorageKey } from "../lib/storage.js";

const sample = {
  version: "1.0",
  speakers: [
    {
      speakerId: "SPEAKER_00",
      displayName: "SPEAKER_00",
      suggestedName: "Coby",
    },
  ],
  segments: [
    {
      id: "seg_0001",
      start: 0,
      end: 1.2,
      speakerId: "SPEAKER_00",
      text: "Hallo",
    },
  ],
};

test("parseMeetingTranscriptJson accepts version 1.0", () => {
  const parsed = parseMeetingTranscriptJson(JSON.stringify(sample));
  assert.equal((parsed as { version: string }).version, "1.0");
});

test("parseMeetingTranscriptJson rejects unknown JSON", () => {
  assert.throws(
    () => parseMeetingTranscriptJson("{not json"),
    (error: unknown) =>
      error instanceof MeetingTranscriptionError &&
      error.code === "INVALID_TRANSCRIPT",
  );
  assert.throws(
    () => parseMeetingTranscriptJson(JSON.stringify({ version: "2.0" })),
    MeetingTranscriptionError,
  );
});

test("isMeetingTranscriptStorageKey matches R2 keys only", () => {
  assert.equal(
    isMeetingTranscriptStorageKey(
      ".backsteros/meeting-transcripts/mxTxq02pY3m9Av36F45Dn/transcript.json",
    ),
    true,
  );
  assert.equal(isMeetingTranscriptStorageKey(JSON.stringify(sample)), false);
});
