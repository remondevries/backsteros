import assert from "node:assert/strict";
import { test } from "node:test";

import { meetingSeriesIdFromEvent } from "./meetings.js";

test("recurring calendar instance gets calendar + iCalUID as series id", () => {
  assert.equal(
    meetingSeriesIdFromEvent({
      calendarId: "primary",
      icalUid: "abc@google.com",
      raw: { recurringEventId: "master-1" },
    }),
    "primary:abc@google.com",
  );
});

test("one-off events and events without iCalUID have no series", () => {
  assert.equal(
    meetingSeriesIdFromEvent({ calendarId: "primary", icalUid: "one@google.com", raw: {} }),
    null,
  );
  assert.equal(
    meetingSeriesIdFromEvent({
      calendarId: "primary",
      icalUid: null,
      raw: { recurringEventId: "master-1" },
    }),
    null,
  );
});
