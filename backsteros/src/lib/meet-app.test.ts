import assert from "node:assert/strict";
import { test } from "node:test";

import { guestMeetUrl, meetAppMeetingLink } from "./meet-app.ts";

test("meetAppMeetingLink builds a lemo-meet link for the meeting", () => {
  assert.equal(meetAppMeetingLink(" abc_123 "), "lemo-meet://meeting/abc_123");
  assert.equal(meetAppMeetingLink("a b"), "lemo-meet://meeting/a%20b");
});

test("guestMeetUrl points guests at the client portal", () => {
  assert.equal(guestMeetUrl("m1"), "https://client.lemo-design.com/meet/m1");
});
