import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  matchSettledReplacements,
  normalizeSettlementDescription,
  settlementCandidateFits,
  type SettlementMatchCandidate,
  type SettlementMatchLocalRow,
} from "./moneybird-settlement-match.js";

const local = (
  overrides: Partial<SettlementMatchLocalRow> = {},
): SettlementMatchLocalRow => ({
  id: "local-1",
  bookedOn: "2027-01-01",
  amountCents: -10888,
  currency: "EUR",
  payee: "GOOGLE*WORKSPACE LEMO-",
  memo: "GOOGLE*WORKSPACE LEMO- CC GOOGLE.COM IRELAND",
  ...overrides,
});

const settled = (
  overrides: Partial<SettlementMatchCandidate> = {},
): SettlementMatchCandidate => ({
  externalId: "settled-1",
  bookedOn: "2027-01-04",
  amountCents: -10888,
  currency: "EUR",
  payee: "GOOGLE*WORKSPACE LEMO-",
  memo: "GOOGLE*WORKSPACE LEMO- CC GOOGLE.COM IRELAND",
  settlementState: "settled",
  ...overrides,
});

describe("moneybird settlement replacement matching", () => {
  it("normalizes case and whitespace", () => {
    assert.equal(
      normalizeSettlementDescription("  LIDL   STORE 745 "),
      "lidl store 745",
    );
  });

  it("matches the same charge settled a few days later", () => {
    assert.equal(settlementCandidateFits(local(), settled()), true);
    const result = matchSettledReplacements([local()], [settled()]);
    assert.equal(result.matches.get("local-1"), "settled-1");
    assert.equal(result.ambiguous.size, 0);
  });

  it("does not match a different amount", () => {
    const result = matchSettledReplacements(
      [local()],
      [settled({ amountCents: -7590 })],
    );
    assert.equal(result.matches.size, 0);
    assert.equal(result.ambiguous.size, 0);
  });

  it("does not match a different description or currency", () => {
    assert.equal(
      settlementCandidateFits(local(), settled({ memo: "OTHER SHOP", payee: "OTHER SHOP" })),
      false,
    );
    assert.equal(settlementCandidateFits(local(), settled({ currency: "USD" })), false);
  });

  it("does not match outside the date window or non-settled candidates", () => {
    assert.equal(settlementCandidateFits(local(), settled({ bookedOn: "2027-01-20" })), false);
    assert.equal(settlementCandidateFits(local(), settled({ bookedOn: "2026-12-28" })), false);
    assert.equal(
      settlementCandidateFits(local(), settled({ settlementState: "authorised" })),
      false,
    );
  });

  it("separates two Google charges with the same description by amount", () => {
    const result = matchSettledReplacements(
      [local(), local({ id: "local-2", amountCents: -7590 })],
      [settled(), settled({ externalId: "settled-2", amountCents: -7590 })],
    );
    assert.equal(result.matches.get("local-1"), "settled-1");
    assert.equal(result.matches.get("local-2"), "settled-2");
    assert.equal(result.ambiguous.size, 0);
  });

  it("never matches when one row fits two identical settled charges", () => {
    const result = matchSettledReplacements(
      [local()],
      [settled(), settled({ externalId: "settled-2" })],
    );
    assert.equal(result.matches.size, 0);
    assert.deepEqual(result.ambiguous.get("local-1"), ["settled-1", "settled-2"]);
  });

  it("never matches when two rows fit the same settled charge", () => {
    const result = matchSettledReplacements(
      [local(), local({ id: "local-2" })],
      [settled()],
    );
    assert.equal(result.matches.size, 0);
    assert.equal(result.ambiguous.size, 2);
  });

  it("ignores zero-amount captured rows", () => {
    const result = matchSettledReplacements(
      [local({ amountCents: 0 })],
      [settled({ amountCents: 0 })],
    );
    assert.equal(result.matches.size, 0);
  });
});
