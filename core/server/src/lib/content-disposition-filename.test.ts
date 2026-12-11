import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  asciiFilenameForHeader,
  inlineContentDisposition,
} from "./content-disposition-filename.js";

describe("content-disposition-filename", () => {
  it("keeps ASCII names unchanged", () => {
    assert.equal(
      asciiFilenameForHeader("2024-01-24 - Payment Agreement.pdf"),
      "2024-01-24 - Payment Agreement.pdf",
    );
    assert.equal(
      inlineContentDisposition("letter.pdf"),
      'inline; filename="letter.pdf"',
    );
  });

  it("strips non-ASCII so undici Headers accept the value (OS-162)", () => {
    const euro = "Voorlopige aanslag IB 2025 (€ 21.409 te betalen).pdf";
    const emDash =
      "Welcome to bunq — personal account terms and pricing.pdf";
    assert.match(asciiFilenameForHeader(euro), /^[\x20-\x7E]+$/);
    assert.match(asciiFilenameForHeader(emDash), /^[\x20-\x7E]+$/);
    assert.doesNotMatch(asciiFilenameForHeader(euro), /€/);
    assert.doesNotMatch(asciiFilenameForHeader(emDash), /—/);

    const header = inlineContentDisposition(euro, "letter.pdf");
    assert.match(header, /^[\x20-\x7E]+$/);
    assert.match(header, /^inline; filename="/);
    assert.match(header, /filename\*=UTF-8''/);
    assert.ok(header.includes(encodeURIComponent(euro)));
  });
});
