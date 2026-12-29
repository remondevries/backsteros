import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeLastUsed, parseCloudLastUsed } from "./api-key-last-used-merge.js";

const early = "2026-12-29T07:00:00.000Z";
const late = "2026-12-29T08:00:00.000Z";

test("last used: the newer core wins and brings its address", () => {
  const cloud = parseCloudLastUsed({
    lastUsed: [
      { id: "cloud-only", lastUsedAt: late, lastUsedAddress: "100.1.1.1" },
      { id: "local-newer", lastUsedAt: early, lastUsedAddress: "100.1.1.1" },
      { id: "cloud-newer", lastUsedAt: late, lastUsedAddress: null },
      { id: "gone-here", lastUsedAt: late, lastUsedAddress: null },
    ],
  });
  const merged = mergeLastUsed(
    [
      { id: "cloud-only", lastUsedAt: null, lastUsedAddress: null },
      { id: "local-newer", lastUsedAt: late, lastUsedAddress: "127.0.0.1" },
      { id: "cloud-newer", lastUsedAt: early, lastUsedAddress: "127.0.0.1" },
      { id: "never", lastUsedAt: null, lastUsedAddress: null },
    ],
    cloud,
  );
  assert.deepEqual(merged, [
    { id: "cloud-only", lastUsedAt: late, lastUsedAddress: "100.1.1.1" },
    { id: "local-newer", lastUsedAt: late, lastUsedAddress: "127.0.0.1" },
    { id: "cloud-newer", lastUsedAt: late, lastUsedAddress: null },
    { id: "never", lastUsedAt: null, lastUsedAddress: null },
  ]);
});

test("last used: an unusable cloud answer is ignored", () => {
  for (const body of [null, "nope", {}, { lastUsed: "x" }, { lastUsed: [null, { id: 1 }, { id: "a", lastUsedAt: "soon" }] }]) {
    assert.equal(parseCloudLastUsed(body).size, 0);
  }
});
