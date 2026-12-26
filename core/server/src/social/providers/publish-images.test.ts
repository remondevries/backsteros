import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decodePostImages, MAX_POST_IMAGE_BYTES, PostImageError } from "./publish-images.js";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000a49444154789c6300010000050001" + "0d0a2db40000000049454e44ae426082",
  "hex",
);

describe("decodePostImages", () => {
  it("decodes base64 and data URLs, typed by the bytes", () => {
    const [plain, dataUrl] = decodePostImages([
      { data: PNG.toString("base64"), contentType: "image/jpeg" },
      { data: `data:image/png;base64,${PNG.toString("base64")}`, filename: "logo.png", alt: " Logo " },
    ]);
    assert.equal(plain?.contentType, "image/png");
    assert.equal(plain?.filename, "image-1.png");
    assert.equal(dataUrl?.filename, "logo.png");
    assert.equal(dataUrl?.alt, "Logo");
    assert.equal(dataUrl?.bytes.byteLength, PNG.byteLength);
  });

  it("returns nothing when there are no uploads", () => {
    assert.deepEqual(decodePostImages(undefined), []);
  });

  it("refuses files that aren't images, too many, or too large", () => {
    assert.throws(() => decodePostImages([{ data: Buffer.from("%PDF-1.7").toString("base64") }]), PostImageError);
    assert.throws(
      () => decodePostImages(Array.from({ length: 5 }, () => ({ data: PNG.toString("base64") }))),
      /at most 4/,
    );
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_POST_IMAGE_BYTES)]);
    assert.throws(() => decodePostImages([{ data: big.toString("base64") }]), /8 MB/);
  });
});
