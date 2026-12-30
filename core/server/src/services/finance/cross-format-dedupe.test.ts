import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  chooseCrossFormatMatch,
  fingerprintFamily,
  normalizeIbanOrText,
} from "./cross-format-dedupe.js";

const csv = "a".repeat(64);

describe("cross-format dedupe", () => {
  it("classifies fingerprint formats", () => {
    assert.equal(fingerprintFamily("moneybird:123"), "moneybird");
    assert.equal(fingerprintFamily(csv), "csv");
    assert.equal(fingerprintFamily("bunq:9"), "bunq");
  });

  it("normalizes IBANs", () => {
    assert.equal(normalizeIbanOrText("nl80 ingb 0008 3048 84"), "NL80INGB0008304884");
  });

  it("skips one CSV row that matches one Moneybird copy", () => {
    const match = chooseCrossFormatMatch(
      {
        fingerprint: csv,
        counterparty: "NL85INGB0008523141",
        payee: "Hostnet",
        memo: "Factuur",
      },
      [
        {
          id: "mb1",
          fingerprint: "moneybird:1",
          counterparty: "NL85 INGB 0008 5231 41",
          payee: "Hostnet B.V.",
          memo: "other text",
        },
      ],
      new Map(),
    );
    assert.equal(match?.id, "mb1");
  });

  it("does not skip a second legitimate payment once the copy is consumed", () => {
    const match = chooseCrossFormatMatch(
      {
        fingerprint: "b".repeat(64),
        counterparty: "NL85INGB0008523141",
        payee: "Hostnet",
        memo: null,
      },
      [
        {
          id: "mb1",
          fingerprint: "moneybird:1",
          counterparty: "NL85INGB0008523141",
          payee: "Hostnet",
          memo: null,
        },
      ],
      new Map([["mb1", 1]]),
    );
    assert.equal(match, null);
  });

  it("uses description when several copies share counterparty", () => {
    const match = chooseCrossFormatMatch(
      {
        fingerprint: csv,
        counterparty: "NL85INGB0008523141",
        payee: "Hostnet B.V.",
        memo: "Factuur 1",
      },
      [
        {
          id: "mb1",
          fingerprint: "moneybird:1",
          counterparty: "NL85INGB0008523141",
          payee: "Other",
          memo: "Nope",
        },
        {
          id: "mb2",
          fingerprint: "moneybird:2",
          counterparty: "NL85INGB0008523141",
          payee: "Hostnet B.V.",
          memo: "Factuur 1",
        },
      ],
      new Map(),
    );
    assert.equal(match?.id, "mb2");
  });

  it("keeps an ambiguous insert when descriptions do not decide", () => {
    const match = chooseCrossFormatMatch(
      {
        fingerprint: csv,
        counterparty: "NL85INGB0008523141",
        payee: "ING csv name",
        memo: "csv memo",
      },
      [
        {
          id: "mb1",
          fingerprint: "moneybird:1",
          counterparty: "NL85INGB0008523141",
          payee: "Moneybird one",
          memo: "a",
        },
        {
          id: "mb2",
          fingerprint: "moneybird:2",
          counterparty: "NL85INGB0008523141",
          payee: "Moneybird two",
          memo: "b",
        },
      ],
      new Map(),
    );
    assert.equal(match, null);
  });

  it("does not treat the same fingerprint format as a cross-format duplicate", () => {
    const match = chooseCrossFormatMatch(
      {
        fingerprint: csv,
        counterparty: "NL85INGB0008523141",
        payee: "Hostnet",
        memo: null,
      },
      [
        {
          id: "csv1",
          fingerprint: "c".repeat(64),
          counterparty: "NL85INGB0008523141",
          payee: "Hostnet",
          memo: null,
        },
      ],
      new Map(),
    );
    assert.equal(match, null);
  });
});
