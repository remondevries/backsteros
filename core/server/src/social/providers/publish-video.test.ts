import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sniffVideo } from "./publish-video.js";

const box = (brand: string) => new Uint8Array([0, 0, 0, 24, ...Buffer.from("ftyp"), ...Buffer.from(brand), 0, 0, 0, 0]);

describe("sniffVideo", () => {
  it("knows MP4 and QuickTime by their ftyp box", () => {
    assert.equal(sniffVideo(box("isom")), "video/mp4");
    assert.equal(sniffVideo(box("mp42")), "video/mp4");
    assert.equal(sniffVideo(box("qt  ")), "video/quicktime");
  });

  it("refuses anything else", () => {
    assert.equal(sniffVideo(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0])), null);
    assert.equal(sniffVideo(new Uint8Array(4)), null);
  });
});
