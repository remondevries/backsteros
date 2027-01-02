/**
 * Postgres integration: Moneybird card authorisations that settle under a new
 * mutation id keep their Firm row id and user-set fields.
 *
 *   pnpm test:integration
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import {
  bankAccounts,
  financialCategories,
  financialTransactions,
  users,
  workspaceIntegrationSecrets,
  workspaces,
} from "../db/schema.js";
import { syncBankAccountFromMoneybird } from "../services/finance/moneybird-sync.js";

const id = (prefix: string) => prefix + "-" + randomUUID();
const MB_ACCOUNT = "497155704542463902";

after(async () => {
  await sqlClient.end();
});

type MbMutation = Record<string, unknown> & { id: string };

function mutation(input: {
  id: string;
  date: string;
  amount: string;
  settlement: string;
  message: string;
  payee: string;
  version?: number;
}): MbMutation {
  return {
    id: input.id,
    date: input.date,
    amount: input.amount,
    settlement_state: input.settlement,
    state: "unprocessed",
    message: input.message,
    contra_account_name: input.payee,
    contra_account_number: "",
    currency: "EUR",
    version: input.version ?? 1,
    financial_account_id: MB_ACCOUNT,
    code: null,
  };
}

/** Fake Moneybird: listed ids are in the synchronization list; byId is fetchable by id. */
function installMoneybird(listed: MbMutation[], byId: MbMutation[]) {
  const original = globalThis.fetch;
  const all = new Map<string, MbMutation>();
  for (const m of [...listed, ...byId]) all.set(m.id, m);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("moneybird.com")) return original(input, init);
    if (url.includes("/financial_mutations/synchronization.json")) {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { ids: string[] };
        return Response.json(body.ids.map((x) => all.get(x)).filter(Boolean));
      }
      return Response.json(listed.map((m) => ({ id: m.id, version: m.version })));
    }
    return Response.json([], { status: 404 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

async function seed() {
  const userId = id("user");
  const workspaceId = id("ws");
  const bankAccountId = id("acct");
  const categoryId = id("cat");
  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: userId + "@example.test",
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Moneybird settle",
    slug: id("mb-settle"),
    ownerUserId: userId,
  });
  await db.insert(workspaceIntegrationSecrets).values({
    workspaceId,
    moneybirdApiToken: "test-token",
    moneybirdAdministrationId: "123",
  });
  await db.insert(bankAccounts).values({
    id: bankAccountId,
    workspaceId,
    key: "MB",
    name: "Business Moneybird",
    moneybirdFinancialAccountId: MB_ACCOUNT,
  });
  await db.insert(financialCategories).values({
    id: categoryId,
    workspaceId,
    name: "Webhosting",
  } as typeof financialCategories.$inferInsert);
  return { userId, workspaceId, bankAccountId, categoryId };
}

async function cleanup(s: { userId: string; workspaceId: string }) {
  await db.delete(workspaces).where(eq(workspaces.id, s.workspaceId));
  await db.delete(users).where(eq(users.id, s.userId));
}

async function insertAuthorised(
  s: { workspaceId: string; bankAccountId: string },
  row: {
    id: string;
    externalId: string;
    amountCents: number;
    memo: string;
    payee: string;
    categoryId?: string | null;
    notes?: string | null;
    displayName?: string | null;
  },
) {
  await db.insert(financialTransactions).values({
    id: row.id,
    workspaceId: s.workspaceId,
    bankAccountId: s.bankAccountId,
    bookedOn: "2027-01-01",
    amountCents: row.amountCents,
    currency: "EUR",
    payee: row.payee,
    memo: row.memo,
    externalId: row.externalId,
    fingerprint: "moneybird:" + row.externalId,
    sourceCode: "moneybird",
    sourceType: "unprocessed",
    settlementState: "authorised",
    categoryId: row.categoryId ?? null,
    notes: row.notes ?? null,
    displayName: row.displayName ?? null,
    userEditedFields: ["categoryId", "notes"],
    raw: { id: row.externalId, version: 1, settlement_state: "authorised" },
  });
}

async function rowsFor(bankAccountId: string) {
  return db
    .select()
    .from(financialTransactions)
    .where(eq(financialTransactions.bankAccountId, bankAccountId));
}

const GOOGLE = "GOOGLE*WORKSPACE LEMO- CC GOOGLE.COM IRELAND";
const GOOGLE_PAYEE = "GOOGLE*WORKSPACE LEMO-";

test("settled card charge updates the authorised row in place and keeps user fields", async () => {
  const s = await seed();
  const rowId = id("tx");
  await insertAuthorised(s, {
    id: rowId,
    externalId: "auth-108",
    amountCents: -10888,
    memo: GOOGLE,
    payee: GOOGLE_PAYEE,
    categoryId: s.categoryId,
    notes: "January workspace",
    displayName: "Google Workspace",
  });
  const restore = installMoneybird(
    [
      mutation({ id: "settled-108", date: "2027-01-04", amount: "-108.88", settlement: "settled", message: GOOGLE, payee: GOOGLE_PAYEE, version: 5 }),
    ],
    [
      mutation({ id: "auth-108", date: "2027-01-01", amount: "0.0", settlement: "captured", message: GOOGLE, payee: GOOGLE_PAYEE, version: 3 }),
    ],
  );
  try {
    const result = await syncBankAccountFromMoneybird(s.workspaceId, s.bankAccountId, {
      period: "20260101..20271231",
    });
    assert.ok(result);
    const rows = await rowsFor(s.bankAccountId);
    assert.equal(rows.length, 1, "no delete + insert");
    const row = rows[0]!;
    assert.equal(row.id, rowId, "row identity kept");
    assert.equal(row.externalId, "settled-108");
    assert.equal(row.fingerprint, "moneybird:settled-108");
    assert.equal(row.settlementState, "settled");
    assert.equal(row.bookedOn, "2027-01-04");
    assert.equal(row.amountCents, -10888);
    assert.equal(row.categoryId, s.categoryId);
    assert.equal(row.notes, "January workspace");
    assert.equal(row.displayName, "Google Workspace");
    assert.deepEqual(row.userEditedFields, ["categoryId", "notes"]);

    // Normal re-sync of the settled row leaves user fields alone.
    const again = await syncBankAccountFromMoneybird(s.workspaceId, s.bankAccountId, {
      period: "20260101..20271231",
    });
    assert.ok(again);
    const after = await rowsFor(s.bankAccountId);
    assert.equal(after.length, 1);
    assert.equal(after[0]!.id, rowId);
    assert.equal(after[0]!.categoryId, s.categoryId);
    assert.equal(after[0]!.notes, "January workspace");
  } finally {
    restore();
    await cleanup(s);
  }
});

test("ambiguous settlement keeps the authorised row and logs it", async () => {
  const s = await seed();
  const rowId = id("tx");
  await insertAuthorised(s, {
    id: rowId,
    externalId: "auth-amb",
    amountCents: -500,
    memo: "COFFEE BAR",
    payee: "COFFEE BAR",
    categoryId: s.categoryId,
  });
  const restore = installMoneybird(
    [
      mutation({ id: "settled-a", date: "2027-01-02", amount: "-5.00", settlement: "settled", message: "COFFEE BAR", payee: "COFFEE BAR" }),
      mutation({ id: "settled-b", date: "2027-01-03", amount: "-5.00", settlement: "settled", message: "COFFEE BAR", payee: "COFFEE BAR" }),
    ],
    [
      mutation({ id: "auth-amb", date: "2027-01-01", amount: "0.0", settlement: "captured", message: "COFFEE BAR", payee: "COFFEE BAR" }),
    ],
  );
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    await syncBankAccountFromMoneybird(s.workspaceId, s.bankAccountId, {
      period: "20260101..20271231",
    });
    const rows = await rowsFor(s.bankAccountId);
    const kept = rows.find((r) => r.id === rowId);
    assert.ok(kept, "ambiguous authorised row is left in place");
    assert.equal(kept!.externalId, "auth-amb");
    assert.equal(kept!.categoryId, s.categoryId);
    assert.ok(
      warnings.some((w) => w.includes("ambiguous settled replacement")),
      "ambiguity is logged",
    );
  } finally {
    console.warn = originalWarn;
    restore();
    await cleanup(s);
  }
});

test("an orphan Moneybird really dropped is still deleted", async () => {
  const s = await seed();
  const rowId = id("tx");
  await insertAuthorised(s, {
    id: rowId,
    externalId: "gone-1",
    amountCents: -1234,
    memo: "GONE SHOP",
    payee: "GONE SHOP",
  });
  const restore = installMoneybird([], []);
  try {
    await syncBankAccountFromMoneybird(s.workspaceId, s.bankAccountId, {
      period: "20260101..20271231",
    });
    const rows = await rowsFor(s.bankAccountId);
    assert.equal(rows.find((r) => r.id === rowId), undefined);
  } finally {
    restore();
    await cleanup(s);
  }
});
