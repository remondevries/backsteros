import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { gzipSync } from "node:zlib";

import { AGENT_API_KEY_SCOPES, AGENT_KEY_SCOPES, resolveCreateApiKeyFields } from "@backsteros/contracts";

import { sqlClient, db } from "../db/index.js";
import { POWERSYNC_PUBLICATION_TABLES } from "../db/powersync-tables.js";
import { apiKeys, contacts, projects } from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { REPLICATED_TABLES } from "../services/core-replication/constants.js";
import { DENNIS_HEALTH_API_KEY_ID, setHealthOwnerApiKeyIdsForTests } from "../services/health/access.js";
import { closeHealthDb, healthDatabaseName, healthDb, migrateHealthDb } from "../services/health/db.js";
import { RECOVERY } from "../services/health/recovery.js";
import { HEALTH_TABLES } from "../services/health/schema.js";
import { addDays } from "../services/health/time.js";
import { HK } from "../services/health/types.js";
import { createTestWorkspace, testId } from "./test-workspace.js";

process.env.BACKSTEROS_INTEGRATION_TEST = "1";

let ws: Awaited<ReturnType<typeof createTestWorkspace>>;
let owner = "";
let device = "";
let dennis = "";
let agent = "";

async function key(id: string, scopes: string[], contactId: string | null = null) {
  const secret = "sk_live_" + randomUUID().replaceAll("-", "");
  await db.insert(apiKeys).values({
    id,
    workspaceId: ws.workspaceId,
    userId: ws.userId,
    name: id,
    prefix: apiKeyLookupPrefix(secret),
    keyHash: hashApiKey(secret),
    scopes,
    contactId,
  });
  return secret;
}

async function wipe() {
  const sql = await healthDb();
  await sql.unsafe(
    "truncate samples, workouts, sleep_sessions, daily_statistics, daily_summary, deletions, ingest_batches, sync_state, read_audit, health_config",
  );
}

before(async () => {
  assert.notEqual(healthDatabaseName(), "health");
  ws = await createTestWorkspace("health");
  await wipe();
  const ownerId = testId("owner");
  owner = await key(ownerId, [...AGENT_API_KEY_SCOPES]);
  setHealthOwnerApiKeyIdsForTests([ownerId]);
  await db.insert(contacts).values({ id: "8nu0s9RctY97Vm9AbhLkK", workspaceId: ws.workspaceId, key: testId("d"), name: "Dennis", firstName: "Dennis" });
  const other = testId("contact");
  await db.insert(contacts).values({ id: other, workspaceId: ws.workspaceId, key: testId("o"), name: "Other", firstName: "Other" });
  dennis = await key(DENNIS_HEALTH_API_KEY_ID, [...AGENT_KEY_SCOPES], "8nu0s9RctY97Vm9AbhLkK");
  agent = await key(testId("agent"), [...AGENT_KEY_SCOPES], other);
  await sqlClient.unsafe(readFileSync(new URL("../../drizzle/0248_health_read_dennis.sql", import.meta.url), "utf8"));
  const minted = await req(owner, "POST", "/api/v1/health/device-keys", {});
  assert.equal(minted.status, 201);
  device = minted.body.secret;
});

after(async () => {
  setHealthOwnerApiKeyIdsForTests(null);
  await wipe();
  await closeHealthDb();
  await ws.cleanup();
  await sqlClient.end();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function req(secret: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await ws.app.request(path, {
    method,
    headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
}

async function batch(records: unknown[], idem: string = randomUUID(), gzip = true) {
  const nd = Buffer.from(records.map((r) => JSON.stringify(r)).join("\n"));
  const res = await ws.app.request("/api/v1/health/batches", {
    method: "POST",
    headers: {
      authorization: "Bearer " + device,
      "content-type": "application/x-ndjson",
      "idempotency-key": idem,
      ...(gzip ? { "content-encoding": "gzip" } : {}),
    },
    body: gzip ? gzipSync(nd) : nd,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as any };
}

async function ok(records: unknown[]) {
  const r = await batch(records);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

const src = { source_name: "Whoop", source_bundle_id: "com.whoop" };
const sample = (type: string, value: number, at: string, extra: Record<string, unknown> = {}) => ({
  kind: "sample",
  hk_uuid: randomUUID(),
  type,
  value,
  unit: "count/min",
  start_at: at,
  end_at: at,
  ...src,
  ...extra,
});
const stat = (type: string, day: string, value: number, unit = "count") => ({ kind: "daily_stat", type, local_date: day, value, unit });
const sleep = (day: string, s = src) => ({
  kind: "sleep",
  hk_uuid: randomUUID(),
  start_at: addDays(day, -1) + "T22:00:00Z",
  end_at: day + "T06:00:00Z",
  asleep_s: 7 * 3600,
  in_bed_s: 8 * 3600,
  ...s,
});

async function daily(from: string, to = from) {
  const r = await req(dennis, "GET", "/api/v1/health/daily?from=" + from + "&to=" + to);
  assert.equal(r.status, 200);
  return r.body.days;
}

test("health schema is a separate, unreplicated database and migrations re-run", async () => {
  await migrateHealthDb();
  const sql = await healthDb();
  const tables = (await sql`select tablename from pg_tables where schemaname = 'public'`).map((r) => r.tablename);
  for (const t of HEALTH_TABLES) {
    assert.ok(tables.includes(t), t);
    assert.ok(!(REPLICATED_TABLES as readonly string[]).includes(t));
    assert.ok(!(POWERSYNC_PUBLICATION_TABLES as readonly string[]).includes(t));
  }
  const core = await sqlClient`select to_regclass('public.samples') as t`;
  assert.equal(core[0]!.t, null);
  const idx = await sql`select indexdef from pg_indexes where tablename = 'samples_2016_05'`;
  assert.ok(idx.some((r) => String(r.indexdef).includes("USING brin (start_at)")));
  assert.ok(idx.some((r) => String(r.indexdef).includes("(type, start_at)")));
});

test("idempotent replay returns the original result", async () => {
  const recs = [sample(HK.heartRate, 70, "2025-01-10T10:00:00Z")];
  const k = randomUUID();
  const a = await batch(recs, k);
  const b = await batch(recs, k, false);
  assert.equal(a.status, 200);
  assert.equal(a.body.ack, true);
  assert.equal(a.body.inserted, 1);
  assert.equal(JSON.stringify(b.body), JSON.stringify(a.body));
  const c = await batch([sample(HK.heartRate, 71, "2025-01-10T10:00:00Z")], k);
  assert.equal(c.status, 409);
  const missing = await req(device, "POST", "/api/v1/health/batches", { records: recs });
  assert.equal(missing.status, 400);
});

test("UUID dedup and JSON bodies", async () => {
  const s = sample(HK.heartRate, 80, "2025-01-11T10:00:00Z");
  const r1 = await ok([s, s]);
  assert.equal(r1.inserted, 1);
  assert.equal(r1.duplicates, 1);
  const res = await ws.app.request("/api/v1/health/batches", {
    method: "POST",
    headers: { authorization: "Bearer " + device, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ records: [s] }),
  });
  const body = (await res.json()) as { duplicates: number };
  assert.equal(body.duplicates, 1);
});

test("deletions apply, including one that arrives first", async () => {
  const sql = await healthDb();
  const a = sample(HK.heartRate, 90, "2025-01-12T10:00:00Z");
  const b = sample(HK.heartRate, 91, "2025-01-12T10:01:00Z");
  await ok([a]);
  const d = await ok([{ kind: "deletion", hk_uuid: a.hk_uuid, type: HK.heartRate }, { kind: "deletion", hk_uuid: b.hk_uuid }]);
  assert.equal(d.deleted, 2);
  await ok([b]);
  const rows = await sql`select deleted_at from samples where hk_uuid in (${a.hk_uuid}, ${b.hk_uuid})`;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.deleted_at));
  const list = await req(dennis, "GET", "/api/v1/health/samples?type=" + HK.heartRate + "&from=2025-01-12&to=2025-01-12");
  assert.equal(list.body.samples.length, 0);
});

test("2016 samples land in their monthly partition", async () => {
  const s = sample(HK.heartRate, 60, "2016-05-20T12:00:00Z");
  await ok([s]);
  const sql = await healthDb();
  const [r] = await sql`select tableoid::regclass::text as t from samples where hk_uuid = ${s.hk_uuid}`;
  assert.equal(r!.t, "samples_2016_05");
  const state = await req(device, "GET", "/api/v1/health/sync-state");
  assert.equal(state.status, 200);
  assert.equal(state.body.defaultPartitionRows, 0);
  assert.ok(state.body.types.some((t: { type: string; rowCount: number }) => t.type === HK.heartRate && t.rowCount > 0));
});

test("daily_stat wins over raw sums", async () => {
  await ok([
    sample(HK.steps, 4000, "2025-02-01T10:00:00Z", { unit: "count" }),
    sample(HK.steps, 4000, "2025-02-01T10:00:00Z", { unit: "count", source_bundle_id: "com.apple" }),
    sample(HK.steps, 100, "2025-02-02T10:00:00Z", { unit: "count" }),
    stat(HK.steps, "2025-02-01", 4100),
    stat(HK.activeEnergy, "2025-02-01", 500, "kcal"),
    stat(HK.protein, "2025-02-02", 150, "g"),
  ]);
  const days = await daily("2025-02-01", "2025-02-02");
  assert.equal(days[0].steps, 4100);
  assert.equal(days[0].activeEnergyKcal, 500);
  assert.equal(days[1].steps, null);
  assert.equal(days[1].proteinG, 150);
});

test("daily extras: Apple totals and whole-day heart readings", async () => {
  await ok([
    stat(HK.basalEnergy, "2025-02-10", 1700, "kcal"),
    stat(HK.walkingRunningDistance, "2025-02-10", 6.5, "km"),
    stat(HK.exerciseTime, "2025-02-10", 42, "min"),
    sample(HK.hrv, 40, "2025-02-10T09:00:00Z", { unit: "ms" }),
    sample(HK.hrv, 60, "2025-02-10T15:00:00Z", { unit: "ms" }),
    sample(HK.hrv, 200, "2025-02-10T16:00:00Z", { unit: "ms", source_bundle_id: "com.other" }),
    sample(HK.restingHr, 58, "2025-02-10T08:00:00Z"),
    stat(HK.steps, "2025-02-11", 100),
  ]);
  const [a, b] = await daily("2025-02-10", "2025-02-11");
  assert.equal(a.basalEnergyKcal, 1700);
  assert.equal(a.walkingRunningDistanceM, 6500);
  assert.equal(a.exerciseMinutes, 42);
  assert.equal(a.dayHrvMs, 50);
  assert.equal(a.dayRestingHr, 58);
  // The overnight fields used for recovery are unchanged.
  assert.equal(a.hrvMs, null);
  assert.equal(a.restingHr, null);
  assert.equal(b.basalEnergyKcal, null);
  assert.equal(b.walkingRunningDistanceM, null);
  assert.equal(b.exerciseMinutes, null);
  assert.equal(b.dayHrvMs, null);
  assert.equal(b.dayRestingHr, null);
});

test("daily extras: food, activity and averaged readings", async () => {
  await ok([
    stat(HK.steps, "2025-02-20", 100),
    stat(HK.steps, "2025-02-21", 100),
    stat(HK.flights, "2025-02-20", 9),
    stat(HK.carbs, "2025-02-20", 210, "g"),
    stat(HK.caffeine, "2025-02-20", 0.18, "g"),
    stat(HK.water, "2025-02-20", 1.5, "L"),
    sample(HK.oxygenSaturation, 0.96, "2025-02-20T02:00:00Z", { unit: "%" }),
    sample(HK.oxygenSaturation, 0.98, "2025-02-20T03:00:00Z", { unit: "%" }),
    // Fewer readings from another source are ignored.
    sample(HK.oxygenSaturation, 0.5, "2025-02-20T04:00:00Z", { unit: "%", source_bundle_id: "com.other" }),
    // 23:30Z is already the next Amsterdam day.
    sample(HK.walkingSpeed, 1.4, "2025-02-20T23:30:00Z", { unit: "m/s" }),
  ]);
  const [a, b] = await daily("2025-02-20", "2025-02-21");
  assert.equal(a.flightsClimbed, 9);
  assert.equal(a.carbsG, 210);
  assert.equal(Math.round(a.caffeineMg), 180);
  assert.equal(a.waterMl, 1500);
  assert.equal(Math.round(a.oxygenSaturationPct * 10) / 10, 97);
  assert.equal(a.walkingSpeedMps, null);
  assert.equal(b.walkingSpeedMps, 1.4);
  assert.equal(b.flightsClimbed, null);
  assert.equal(b.vo2Max, null);
});

test("Amsterdam day boundaries across DST", async () => {
  const w = (at: string, kg: number) => sample(HK.weight, kg, at, { unit: "kg" });
  // CET (+1): 23:30Z is the next day. CEST (+2): 22:30Z is the next day.
  await ok([w("2025-03-29T22:30:00Z", 80), w("2025-03-30T22:30:00Z", 81), w("2025-10-26T22:30:00Z", 82), w("2025-10-25T22:30:00Z", 83)]);
  const spring = await daily("2025-03-29", "2025-03-31");
  assert.deepEqual(spring.map((d: { date: string; weightKg: number }) => [d.date, d.weightKg]), [["2025-03-29", 80], ["2025-03-31", 81]]);
  const autumn = await daily("2025-10-25", "2025-10-27");
  assert.deepEqual(autumn.map((d: { date: string; weightKg: number }) => [d.date, d.weightKg]), [["2025-10-26", 82]]);
});

test("sleep counts toward the morning it ended", async () => {
  await ok([sleep("2025-04-10")]);
  const days = await daily("2025-04-09", "2025-04-10");
  assert.equal(days.length, 1);
  assert.equal(days[0].date, "2025-04-10");
  assert.equal(days[0].sleep.asleepS, 7 * 3600);

  // Derived from raw sleep analysis samples.
  const seg = (cat: number, a: string, b: string) => sample(HK.sleep, cat, a, { category_value: cat, end_at: b, unit: null });
  await ok([seg(3, "2025-04-11T21:30:00Z", "2025-04-12T01:30:00Z"), seg(4, "2025-04-12T01:30:00Z", "2025-04-12T05:30:00Z")]);
  const derived = await daily("2025-04-11", "2025-04-12");
  assert.equal(derived.length, 1);
  assert.equal(derived[0].date, "2025-04-12");
  assert.equal(derived[0].sleep.asleepS, 8 * 3600);
  assert.equal(derived[0].sleep.deepS, 4 * 3600);
});

test("workouts include heart rate", async () => {
  const id = randomUUID();
  await ok([
    { kind: "workout", hk_uuid: id, activity_type: "traditionalStrengthTraining", start_at: "2025-05-01T10:00:00Z", end_at: "2025-05-01T11:00:00Z", total_energy_kcal: 310, ...src },
    sample(HK.heartRate, 100, "2025-05-01T10:10:00Z"),
    sample(HK.heartRate, 140, "2025-05-01T10:20:00Z"),
  ]);
  const r = await req(dennis, "GET", "/api/v1/health/workouts?from=2025-05-01&to=2025-05-01");
  assert.equal(r.body.workouts[0].heartRate.avg, 120);
  assert.equal(r.body.workouts[0].heartRate.samples.length, 2);
  const one = await req(dennis, "GET", "/api/v1/health/workouts/" + id);
  assert.equal(one.body.heartRate.max, 140);
  const [d] = await daily("2025-05-01");
  assert.equal(d.workoutCount, 1);
  assert.equal(d.workoutMinutes, 60);
  assert.equal(d.workoutEnergyKcal, 310);
  assert.deepEqual(d.workoutTypes, [{ activityType: "traditionalStrengthTraining", activityTypeRaw: null, minutes: 60 }]);
});

test("recovery score: warm-up, overnight only, source reset, version", async () => {
  const night = (day: string, i: number, s = src) => [
    sleep(day, s),
    sample(HK.hrv, 50 + (i % 3) * 5, day + "T03:00:00Z", { unit: "ms", ...s }),
    sample(HK.restingHr, 55 + (i % 2), day + "T06:10:00Z", s),
    // Daytime reading must be ignored.
    sample(HK.hrv, 200, day + "T14:00:00Z", { unit: "ms", ...s }),
  ];
  const start = "2025-06-01";
  const recs: unknown[] = [];
  for (let i = 0; i < 10; i++) recs.push(...night(addDays(start, i), i));
  const apple = { source_name: "Apple Watch", source_bundle_id: "com.apple.health" };
  for (let i = 10; i < 19; i++) recs.push(...night(addDays(start, i), i, apple));
  await ok(recs);
  const days = await daily(start, addDays(start, 18));
  assert.equal(days.length, 19);
  assert.equal(days[0].hrvMs, 50);
  for (let i = 0; i < 7; i++) assert.equal(days[i].recoveryScore, null);
  assert.ok(days[7].recoveryScore > 0 && days[7].recoveryScore < 100);
  assert.equal(days[7].scoreVersion, RECOVERY.SCORE_VERSION);
  for (let i = 10; i < 17; i++) assert.equal(days[i].recoveryScore, null);
  assert.equal(days[10].recoveryBaselineDays, 0);
  assert.ok(days[17].recoveryScore != null);
  assert.equal(days[17].hrvSource, "com.apple.health");
});

test("samples paging", async () => {
  await ok([1, 2, 3].map((i) => sample(HK.heartRate, 60 + i, "2025-07-01T10:0" + i + ":00Z")));
  const base = "/api/v1/health/samples?type=" + HK.heartRate + "&from=2025-07-01&to=2025-07-01&limit=2";
  const p1 = await req(owner, "GET", base);
  assert.equal(p1.body.samples.length, 2);
  const p2 = await req(owner, "GET", base + "&cursor=" + p1.body.nextCursor);
  assert.equal(p2.body.samples.length, 1);
  assert.equal(p2.body.nextCursor, null);
});

test("scope enforcement and audit", async () => {
  for (const path of ["daily", "daily-summary", "workouts", "samples?type=x"]) {
    assert.equal((await req(device, "GET", "/api/v1/health/" + path)).status, 403);
    assert.equal((await req(agent, "GET", "/api/v1/health/" + path)).status, 403);
    assert.equal((await ws.call("GET", "/api/v1/health/" + path)).status, 403);
    assert.equal((await req(dennis, "GET", "/api/v1/health/" + path)).status, 200);
  }
  assert.equal((await req(agent, "GET", "/api/v1/health/sync-state")).status, 403);
  assert.equal((await req(device, "GET", "/api/v1/tasks")).status, 403);
  assert.equal((await req(dennis, "POST", "/api/v1/health/batches", { records: [] })).status, 403);
  assert.equal((await req(owner, "POST", "/api/v1/health/batches", { records: [] })).status, 403);
  assert.equal((await req(dennis, "POST", "/api/v1/health/device-keys", {})).status, 403);
  assert.equal((await req(dennis, "GET", "/api/v1/health/audit")).status, 403);
  const audit = await req(owner, "GET", "/api/v1/health/audit");
  assert.ok(audit.body.entries.some((e: { apiKeyId: string }) => e.apiKeyId === DENNIS_HEALTH_API_KEY_ID));
  assert.deepEqual(
    resolveCreateApiKeyFields({ kind: "access", contactId: null, scopes: ["tasks:read", "health:read", "health:write"] }).scopes,
    ["tasks:read"],
  );
});

test("device keys can belong to a project and be revoked as API keys", async () => {
  const projectId = testId("project");
  await db.insert(projects).values({ id: projectId, workspaceId: ws.workspaceId, key: "BSH", name: "Firm (iPhone)" });
  assert.equal((await req(owner, "POST", "/api/v1/health/device-keys", { projectId: testId("missing") })).status, 404);
  assert.equal((await req(owner, "POST", "/api/v1/health/device-keys", { projectId: 7 })).status, 400);
  assert.equal((await req(dennis, "POST", "/api/v1/health/device-keys", { projectId })).status, 403);

  const minted = await req(owner, "POST", "/api/v1/health/device-keys", { name: "iPhone Health", projectId });
  assert.equal(minted.status, 201);
  const { apiKey, secret } = minted.body;
  assert.equal(apiKey.projectId, projectId);
  assert.deepEqual(apiKey.scopes, ["health:write"]);
  assert.equal(apiKey.contactId, null);
  assert.equal((await req(secret, "GET", "/api/v1/health/sync-state")).status, 200);
  assert.equal((await req(secret, "GET", "/api/v1/api-keys")).status, 403);

  const listed = await req(owner, "GET", "/api/v1/api-keys");
  assert.equal(listed.body.apiKeys.find((k: { id: string }) => k.id === apiKey.id)?.projectId, projectId);

  const revoked = await ws.app.request("/api/v1/api-keys/" + apiKey.id, {
    method: "DELETE",
    headers: { authorization: "Bearer " + owner },
  });
  assert.equal(revoked.status, 204);
  assert.equal((await req(secret, "GET", "/api/v1/health/sync-state")).status, 401);
  const after = await req(owner, "GET", "/api/v1/api-keys");
  assert.ok(!after.body.apiKeys.some((k: { id: string }) => k.id === apiKey.id));
});

test("targets are readable with health:read and only the owner sets them", async () => {
  const path = "/api/v1/health/targets";
  assert.deepEqual((await req(owner, "GET", path)).body, { targets: {} });
  const targets = { sleepAsleepS: 8 * 3600, bedtimeMin: 1380, wakeMin: null, weightKg: 70, proteinPct: 30, fatPct: 30, carbsPct: 40 };
  assert.equal((await req(dennis, "PUT", path, targets)).status, 403);
  assert.equal((await req(device, "PUT", path, targets)).status, 403);
  assert.equal((await req(owner, "PUT", path, { sleepAsleepS: -1 })).status, 400);
  assert.equal((await req(owner, "PUT", path, { nonsense: 1 })).status, 400);
  assert.deepEqual((await req(owner, "PUT", path, targets)).body, { targets });
  assert.deepEqual((await req(dennis, "GET", path)).body, { targets });
  // A save replaces the whole set.
  await req(owner, "PUT", path, { recoveryScore: 70 });
  assert.deepEqual((await req(owner, "GET", path)).body, { targets: { recoveryScore: 70 } });
});

test("limits and errors do not echo values", async () => {
  const r = await batch([{ ...sample(HK.heartRate, 1, "2025-01-01T00:00:00Z"), value: "secret-value" }]);
  assert.equal(r.status, 400);
  assert.ok(!JSON.stringify(r.body).includes("secret-value"));
  const many = Array.from({ length: 5001 }, () => ({ kind: "deletion", hk_uuid: randomUUID() }));
  assert.equal((await batch(many)).status, 413);
  const big = await ws.app.request("/api/v1/health/batches", {
    method: "POST",
    headers: { authorization: "Bearer " + device, "idempotency-key": randomUUID() },
    body: "x".repeat(1024 * 1024 + 1),
  });
  assert.equal(big.status, 413);
});
