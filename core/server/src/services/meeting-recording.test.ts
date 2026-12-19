import assert from "node:assert/strict";
import test from "node:test";

import { meetingRecordingDriveFileId } from "./meeting-recording.js";

test("reads a Drive file id from meeting recording links", () => {
  assert.equal(
    meetingRecordingDriveFileId(
      "https://drive.google.com/file/d/1yAD2k-OjqCf2_ZwMrIyrsE4-xfjqx5HT/view",
    ),
    "1yAD2k-OjqCf2_ZwMrIyrsE4-xfjqx5HT",
  );
  assert.equal(
    meetingRecordingDriveFileId(
      "https://drive.google.com/open?id=1yAD2k-OjqCf2_ZwMrIyrsE4-xfjqx5HT",
    ),
    "1yAD2k-OjqCf2_ZwMrIyrsE4-xfjqx5HT",
  );
  assert.equal(
    meetingRecordingDriveFileId("https://www.youtube.com/watch?v=dQw4w9wgGcQ"),
    null,
  );
  assert.equal(meetingRecordingDriveFileId("recordings/meeting.mp4"), null);
});
