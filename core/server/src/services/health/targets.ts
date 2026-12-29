import { healthTargetsSchema, type HealthTargets } from "@backsteros/contracts";

import { healthDb } from "./db.js";

const KEY = "targets";

/** Stored as one JSON value in health_config, next to the data it is about. */
export async function getHealthTargets(): Promise<HealthTargets> {
  const sql = await healthDb();
  const [row] = await sql`select value from health_config where key = ${KEY}`;
  if (!row) return {};
  return healthTargetsSchema.parse(JSON.parse(String(row.value)));
}

export async function setHealthTargets(targets: HealthTargets): Promise<HealthTargets> {
  const sql = await healthDb();
  await sql`
    insert into health_config (key, value) values (${KEY}, ${JSON.stringify(targets)})
    on conflict (key) do update set value = excluded.value`;
  return targets;
}
