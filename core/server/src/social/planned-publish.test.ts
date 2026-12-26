import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseDirectPublish } from "./planned-posts-map.js";
import { directTargets, mergeResults, platformsToPublish, publishState, type PublishResult } from "./planned-publish.js";

const ok = (platform: string): PublishResult => ({ platform, ok: true, postId: `${platform}:1`, error: null });
const failed = (platform: string): PublishResult => ({ platform, ok: false, postId: null, error: "nope" });

describe("planned post publishing", () => {
  it("publishes direct platforms only, LinkedIn only when it's direct", () => {
    assert.deepEqual(directTargets(["linkedin", "bluesky", "instagram", "x"], false), ["bluesky", "instagram"]);
    assert.deepEqual(directTargets(["linkedin", "bluesky", "bluesky"], true), ["linkedin", "bluesky"]);
    assert.deepEqual(directTargets(["linkedin"], false), []);
  });

  it("skips platforms that already went out", () => {
    assert.deepEqual(platformsToPublish(["bluesky", "instagram"], [ok("bluesky"), failed("instagram")]), [
      "instagram",
    ]);
  });

  it("works out done, partial and failed over the direct platforms", () => {
    assert.equal(publishState(["bluesky"], [ok("bluesky")]), "done");
    assert.equal(publishState(["bluesky", "facebook"], [ok("bluesky"), failed("facebook")]), "partial");
    assert.equal(publishState(["facebook"], [failed("facebook")]), "failed");
  });

  it("lets a retry's result replace the earlier failure", () => {
    const merged = mergeResults([ok("bluesky"), failed("facebook")], [ok("facebook")]);
    assert.deepEqual(merged.map(result => [result.platform, result.ok]), [
      ["bluesky", true],
      ["facebook", true],
    ]);
  });

  it("reads the stored result back for the planner", () => {
    const published = parseDirectPublish({
      firstComment: "x",
      directPublish: { state: "partial", finishedAt: "2026-12-26T10:00:00.000Z", results: [ok("bluesky"), "junk"] },
    });
    assert.equal(published?.state, "partial");
    assert.deepEqual(published?.results, [ok("bluesky")]);
    assert.equal(parseDirectPublish({ directPublish: { state: "bogus" } }), null);
    assert.equal(parseDirectPublish(null), null);
  });
});
