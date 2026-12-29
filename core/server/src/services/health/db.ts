import postgres from "postgres";

import {
  HEALTH_MIGRATIONS,
  HEALTH_PARTITION_MONTHS_AHEAD,
  HEALTH_PARTITION_START,
} from "./schema.js";

export type HealthSql = postgres.Sql;
export type HealthTx = postgres.TransactionSql;

function coreUrl(): URL {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is required");
  const url = new URL(raw);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

/**
 * Live Core database "backsteros" pairs with "health". Any other Core database
 * (tests, dev) gets "<name>_health" so it can never touch the live dataset.
 */
export function healthDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.HEALTH_DATABASE_URL?.trim();
  const core = coreUrl();
  const coreName = decodeURIComponent(core.pathname.replace(/^\//, ""));
  const url = explicit ? new URL(explicit) : new URL(core.toString());
  if (!explicit) {
    url.pathname = "/" + (coreName === "backsteros" ? "health" : coreName + "_health");
  }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  if (url.pathname === core.pathname && url.host === core.host) {
    throw new Error("HEALTH_DATABASE_URL must not point at the Core database");
  }
  return url.toString();
}

export function healthDatabaseName(): string {
  return decodeURIComponent(new URL(healthDatabaseUrl()).pathname.replace(/^\//, ""));
}

let client: HealthSql | null = null;
let ready: Promise<void> | null = null;
const knownPartitions = new Set<string>();

export function healthSql(): HealthSql {
  if (!client) {
    client = postgres(healthDatabaseUrl(), {
      max: 5,
      prepare: false,
      connect_timeout: 10,
      idle_timeout: 20,
      max_lifetime: 60 * 30,
      keep_alive: 60,
      onnotice: () => {},
      connection: { TimeZone: "UTC", application_name: "backsteros-health" },
    });
  }
  return client;
}

export async function closeHealthDb(): Promise<void> {
  const current = client;
  client = null;
  ready = null;
  knownPartitions.clear();
  if (current) await current.end({ timeout: 5 });
}

async function ensureDatabase(): Promise<void> {
  const name = healthDatabaseName();
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("Invalid health database name");
  const admin = postgres(coreUrl().toString(), { max: 1, prepare: false, onnotice: () => {} });
  try {
    const rows = await admin`select 1 from pg_database where datname = ${name}`;
    if (rows.length > 0) return;
    if (process.env.HEALTH_DB_AUTO_CREATE === "0") {
      throw new Error("Health database does not exist");
    }
    try {
      await admin.unsafe('CREATE DATABASE "' + name + '"');
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "42P04" && code !== "23505") throw error;
    }
  } finally {
    await admin.end({ timeout: 5 });
  }
}

export function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
}

export function partitionName(month: string): string {
  return "samples_" + month.replace("-", "_");
}

/** Create the monthly partitions for the given YYYY-MM keys if missing. */
export async function ensurePartitions(tx: HealthTx, months: Iterable<string>): Promise<string[]> {
  const created: string[] = [];
  for (const month of new Set(months)) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("Invalid partition month");
    if (knownPartitions.has(month)) continue;
    const name = partitionName(month);
    const exists = await tx`select to_regclass(${"public." + name}) is not null as ok`;
    if (exists[0]?.ok) continue;
    const from = month + "-01T00:00:00Z";
    const to = nextMonth(month) + "-01T00:00:00Z";
    // Move any rows that landed in the DEFAULT safety net for this month.
    const stray = await tx.unsafe(
      "select exists(select 1 from samples_default where start_at >= $1 and start_at < $2) as any",
      [from, to],
    );
    if (stray[0]?.any) {
      await tx.unsafe(
        "create temp table health_stray on commit drop as select * from samples_default where start_at >= $1 and start_at < $2",
        [from, to],
      );
      await tx.unsafe("delete from samples_default where start_at >= $1 and start_at < $2", [from, to]);
    }
    await tx.unsafe(
      "CREATE TABLE " + name + " PARTITION OF samples FOR VALUES FROM ('" + from + "') TO ('" + to + "')",
    );
    if (stray[0]?.any) {
      await tx.unsafe("insert into samples overriding system value select * from health_stray");
      await tx.unsafe("drop table health_stray");
    }
    created.push(month);
  }
  return created;
}

export function rememberPartitions(months: Iterable<string>): void {
  for (const m of months) knownPartitions.add(m);
}

export function defaultPartitionMonths(now = new Date()): string[] {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + HEALTH_PARTITION_MONTHS_AHEAD, 1));
  const out: string[] = [];
  for (let m = HEALTH_PARTITION_START; m <= monthKey(end); m = nextMonth(m)) out.push(m);
  return out;
}

/** Idempotent: creates the health database, applies pending migrations, ensures partitions. */
export async function migrateHealthDb(): Promise<void> {
  await ensureDatabase();
  const sql = healthSql();
  const months = defaultPartitionMonths();
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('backsteros-health-migrate'))`;
    await tx.unsafe(
      "CREATE TABLE IF NOT EXISTS health_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const applied = new Set((await tx`select id from health_migrations`).map((r) => String(r.id)));
    for (const migration of HEALTH_MIGRATIONS) {
      if (applied.has(migration.id)) continue;
      await tx.unsafe(migration.sql);
      await tx`insert into health_migrations (id) values (${migration.id})`;
    }
    await tx`select pg_advisory_xact_lock(hashtext('backsteros-health-ingest'))`;
    await ensurePartitions(tx, months);
  });
  rememberPartitions(months);
}

/** Lazily prepares the health database once per process. */
export async function healthDb(): Promise<HealthSql> {
  if (!ready) {
    ready = migrateHealthDb().catch((error) => {
      ready = null;
      throw error;
    });
  }
  await ready;
  return healthSql();
}
