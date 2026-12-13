import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { googleDriveVideoListQuery } from "./google-drive-client.js";

describe("googleDriveVideoListQuery", () => {
  it("uses exact mime types instead of a contains scan", () => {
    const q = googleDriveVideoListQuery();
    assert.match(q, /mimeType = 'video\/mp4'/);
    assert.doesNotMatch(q, /mimeType contains/);
    assert.match(q, /trashed = false/);
  });

  it("escapes quotes in a name search", () => {
    const q = googleDriveVideoListQuery("Remon's cut");
    assert.match(q, /name contains 'Remon\\'s cut'/);
  });
});
