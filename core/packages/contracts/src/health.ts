import { initContract } from "@ts-rest/core";
import { z } from "zod";

import { errorSchema } from "./schemas.js";

/** Apple Health storage (OS-225..OS-227, DOC-2229). */

export const HEALTH_MAX_BATCH_RECORDS = 5000;
export const HEALTH_MAX_BATCH_BYTES = 1024 * 1024;

const uuid = z.string().uuid();
const ts = z.string().datetime({ offset: true });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const num = z.number().finite();
const offset = z.number().int().min(-1080).max(1080).nullish();
const json = z.record(z.unknown()).nullish();
const label = z.string().max(256).nullish();
const typeId = z.string().min(1).max(128);

const source = {
  source_name: label,
  source_bundle_id: label,
};

export const healthSampleRecordSchema = z.object({
  kind: z.literal("sample"),
  hk_uuid: uuid,
  type: typeId,
  sample_kind: z.string().max(64).nullish(),
  value: num.nullish(),
  category_value: z.number().int().min(-2147483648).max(2147483647).nullish(),
  unit: z.string().max(64).nullish(),
  start_at: ts,
  end_at: ts.nullish(),
  utc_offset_minutes: offset,
  ...source,
  device: z.union([z.record(z.unknown()), z.string().max(256)]).nullish(),
  metadata: json,
  workout_hk_uuid: uuid.nullish(),
});

export const healthWorkoutRecordSchema = z.object({
  kind: z.literal("workout"),
  hk_uuid: uuid,
  activity_type: z.union([z.string().min(1).max(128), z.number().int()]),
  start_at: ts,
  end_at: ts,
  utc_offset_minutes: offset,
  duration_s: num.nonnegative().nullish(),
  total_energy_kcal: num.nullish(),
  total_distance_m: num.nullish(),
  ...source,
  device: z.union([z.record(z.unknown()), z.string().max(256)]).nullish(),
  metadata: json,
  events: z.array(z.unknown()).nullish(),
  statistics: json,
});

const seconds = num.nonnegative().nullish();

export const healthSleepRecordSchema = z.object({
  kind: z.literal("sleep"),
  hk_uuid: uuid,
  start_at: ts,
  end_at: ts,
  utc_offset_minutes: offset,
  in_bed_s: seconds,
  asleep_s: seconds,
  awake_s: seconds,
  core_s: seconds,
  deep_s: seconds,
  rem_s: seconds,
  unspecified_s: seconds,
  ...source,
  sample_uuids: z.array(uuid).max(2000).nullish(),
  metadata: json,
});

export const healthDailyStatRecordSchema = z.object({
  kind: z.literal("daily_stat"),
  type: typeId,
  local_date: day.nullish(),
  start_at: ts.nullish(),
  value: num,
  unit: z.string().max(64).nullish(),
  stat: z.enum(["sum", "average", "min", "max", "most_recent"]).nullish(),
  computed_at: ts.nullish(),
});

export const healthDeletionRecordSchema = z.object({
  kind: z.literal("deletion"),
  hk_uuid: uuid,
  type: typeId.nullish(),
});

export const healthBatchHeaderSchema = z.object({
  kind: z.literal("batch"),
  device_id: z.string().max(128).nullish(),
  backfill: z.boolean().nullish(),
  type: typeId.nullish(),
  month: z.string().regex(/^\d{4}-\d{2}$/).nullish(),
  backfill_complete: z.boolean().nullish(),
});

export const healthRecordSchema = z.discriminatedUnion("kind", [
  healthSampleRecordSchema,
  healthWorkoutRecordSchema,
  healthSleepRecordSchema,
  healthDailyStatRecordSchema,
  healthDeletionRecordSchema,
]);

export type HealthRecord = z.infer<typeof healthRecordSchema>;
export type HealthBatchHeader = z.infer<typeof healthBatchHeaderSchema>;

export const healthBatchBodySchema = healthBatchHeaderSchema
  .omit({ kind: true })
  .extend({ records: z.array(healthRecordSchema) });

export const healthBatchResultSchema = z.object({
  ack: z.literal(true),
  idempotencyKey: z.string(),
  records: z.number().int(),
  inserted: z.number().int(),
  duplicates: z.number().int(),
  deleted: z.number().int(),
  dailyStats: z.number().int(),
  affectedDays: z.array(z.string()),
});

export const healthSyncStateSchema = z.object({
  types: z.array(
    z.object({
      type: z.string(),
      lastSampleEndAt: z.string().nullable(),
      lastBatchAt: z.string(),
      backfillComplete: z.boolean(),
      lastBackfillMonth: z.string().nullable(),
      rowCount: z.number(),
      deletedCount: z.number(),
    }),
  ),
  lastBatchAt: z.string().nullable(),
  defaultPartitionRows: z.number(),
});

const n = z.number().nullable();

export const healthDailySummarySchema = z.object({
  date: z.string(),
  sleep: z.object({
    asleepS: n,
    inBedS: n,
    awakeS: n,
    coreS: n,
    deepS: n,
    remS: n,
    unspecifiedS: n,
    startAt: z.string().nullable(),
    endAt: z.string().nullable(),
    source: z.string().nullable(),
  }),
  restingHr: n,
  hrvMs: n,
  hrvSource: z.string().nullable(),
  hrvMethod: z.string().nullable(),
  steps: n,
  activeEnergyKcal: n,
  weightKg: n,
  dietaryEnergyKcal: n,
  proteinG: n,
  workoutCount: z.number(),
  workoutMinutes: z.number(),
  recoveryScore: n,
  scoreVersion: z.string().nullable(),
  recoveryBaselineDays: n,
  hrvBaseline30d: n,
  restingHrBaseline30d: n,
  basalEnergyKcal: n,
  walkingRunningDistanceM: n,
  exerciseMinutes: n,
  /** Energy of the day's workouts; part of activeEnergyKcal, not on top of it. */
  workoutEnergyKcal: n,
  /** The day's workouts added up per activity type. */
  workoutTypes: z.array(
    z.object({
      activityType: z.string(),
      /** HealthKit's own type number, when the phone sent it. */
      activityTypeRaw: n,
      minutes: z.number(),
    }),
  ),
  flightsClimbed: n,
  standMinutes: n,
  daylightMinutes: n,
  carbsG: n,
  fatG: n,
  fiberG: n,
  sugarG: n,
  sodiumMg: n,
  waterMl: n,
  caffeineMg: n,
  /** Averages of the day's readings from its dominant source. */
  walkingSpeedMps: n,
  walkingHr: n,
  respiratoryRate: n,
  oxygenSaturationPct: n,
  vo2Max: n,
  bodyFatPct: n,
  leanMassKg: n,
  /** Whole-day average of the dominant source; restingHr stays overnight only. */
  dayRestingHr: n,
  /** Whole-day SDNN average of the dominant source; hrvMs stays overnight only. */
  dayHrvMs: n,
  updatedAt: z.string(),
});

export const healthWorkoutSchema = z.object({
  hkUuid: z.string(),
  activityType: z.string(),
  startAt: z.string(),
  endAt: z.string(),
  utcOffsetMinutes: z.number(),
  durationS: z.number(),
  totalEnergyKcal: n,
  totalDistanceM: n,
  sourceName: z.string().nullable(),
  sourceBundleId: z.string().nullable(),
  device: z.unknown().nullable(),
  metadata: z.unknown().nullable(),
  events: z.unknown().nullable(),
  statistics: z.unknown().nullable(),
  heartRate: z.object({
    count: z.number(),
    avg: n,
    min: n,
    max: n,
    samples: z.array(z.object({ at: z.string(), bpm: z.number() })),
    truncated: z.boolean(),
  }),
});

export const healthSampleSchema = z.object({
  hkUuid: z.string(),
  type: z.string(),
  sampleKind: z.string(),
  value: n,
  categoryValue: n,
  unit: z.string().nullable(),
  startAt: z.string(),
  endAt: z.string(),
  utcOffsetMinutes: z.number(),
  sourceName: z.string().nullable(),
  sourceBundleId: z.string().nullable(),
  device: z.unknown().nullable(),
  metadata: z.unknown().nullable(),
  workoutHkUuid: z.string().nullable(),
});

const target = (max: number) => z.number().min(0).max(max).nullable().optional();

/**
 * The owner's own sleep, recovery, weight and macro targets. A missing field was never set
 * (clients may suggest a default); null means no target on purpose.
 */
export const healthTargetsSchema = z
  .object({
    recoveryScore: target(100),
    sleepAsleepS: target(86_400),
    sleepInBedS: target(86_400),
    /** Percent. */
    sleepEfficiency: target(100),
    /** At most, unlike the others. */
    sleepAwakeS: target(86_400),
    sleepDeepS: target(86_400),
    sleepRemS: target(86_400),
    /** Minutes after midnight, Amsterdam time. */
    bedtimeMin: target(1439),
    wakeMin: target(1439),
    /** Goal weight. */
    weightKg: target(500),
    /** Share of calories per macro; clients keep the three at 100 together. */
    proteinPct: target(100),
    fatPct: target(100),
    carbsPct: target(100),
  })
  .strict();

export type HealthTargets = z.infer<typeof healthTargetsSchema>;

export const healthRangeQuerySchema = z.object({
  from: day.optional(),
  to: day.optional(),
});

export const healthSamplesQuerySchema = healthRangeQuerySchema.extend({
  type: typeId,
  cursor: z.string().max(256).optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
});

const c = initContract();
const errs = { 400: errorSchema, 401: errorSchema, 403: errorSchema };

export const healthContract = c.router({
  postHealthBatch: {
    method: "POST",
    path: "/api/v1/health/batches",
    headers: z.object({ "idempotency-key": z.string().min(1).max(200) }),
    body: healthBatchBodySchema,
    responses: { 200: healthBatchResultSchema, ...errs, 409: errorSchema, 413: errorSchema },
    summary:
      "Ingest an Apple Health batch (health:write device key). Accepts JSON or NDJSON, optionally gzip. Max 5000 records / 1 MiB.",
  },
  getHealthSyncState: {
    method: "GET",
    path: "/api/v1/health/sync-state",
    responses: { 200: healthSyncStateSchema, ...errs },
    summary: "Per-type Apple Health sync progress (health:read or health:write)",
  },
  getHealthDaily: {
    method: "GET",
    path: "/api/v1/health/daily",
    query: healthRangeQuerySchema,
    responses: { 200: z.object({ days: z.array(healthDailySummarySchema) }), ...errs },
    summary: "Daily Apple Health summaries per Amsterdam day (health:read)",
  },
  getHealthDailySummary: {
    method: "GET",
    path: "/api/v1/health/daily-summary",
    query: healthRangeQuerySchema,
    responses: { 200: z.object({ days: z.array(healthDailySummarySchema) }), ...errs },
    summary: "Alias of /api/v1/health/daily",
  },
  getHealthTargets: {
    method: "GET",
    path: "/api/v1/health/targets",
    responses: { 200: z.object({ targets: healthTargetsSchema }), ...errs },
    summary: "Sleep, recovery, weight and macro targets (health:read)",
  },
  putHealthTargets: {
    method: "PUT",
    path: "/api/v1/health/targets",
    body: healthTargetsSchema,
    responses: { 200: z.object({ targets: healthTargetsSchema }), ...errs },
    summary: "Replace the sleep, recovery, weight and macro targets (owner only)",
  },
  listHealthWorkouts: {
    method: "GET",
    path: "/api/v1/health/workouts",
    query: healthRangeQuerySchema,
    responses: { 200: z.object({ workouts: z.array(healthWorkoutSchema) }), ...errs },
    summary: "Workouts with per-session heart rate (health:read)",
  },
  getHealthWorkout: {
    method: "GET",
    path: "/api/v1/health/workouts/:hkUuid",
    pathParams: z.object({ hkUuid: uuid }),
    responses: { 200: healthWorkoutSchema, ...errs, 404: errorSchema },
    summary: "One workout with its heart rate samples (health:read)",
  },
  listHealthSamples: {
    method: "GET",
    path: "/api/v1/health/samples",
    query: healthSamplesQuerySchema,
    responses: {
      200: z.object({ samples: z.array(healthSampleSchema), nextCursor: z.string().nullable() }),
      ...errs,
    },
    summary: "Raw Apple Health samples of one type, paginated (health:read)",
  },
});
