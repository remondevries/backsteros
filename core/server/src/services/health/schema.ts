/**
 * Apple Health schema (OS-225, DOC-2229). Lives in its own Postgres database
 * ("health"), never in the Core database, so it is outside core-replication
 * and the PowerSync publication.
 */

export const HEALTH_TABLES = [
  "samples",
  "workouts",
  "sleep_sessions",
  "daily_statistics",
  "daily_summary",
  "deletions",
  "ingest_batches",
  "sync_state",
  "read_audit",
  "health_config",
  "health_migrations",
] as const;

/** First month that gets a pre-created partition (HealthKit shipped in 2014). */
export const HEALTH_PARTITION_START = "2014-01";
/** Partitions kept ahead of the current month. */
export const HEALTH_PARTITION_MONTHS_AHEAD = 3;

export const HEALTH_MIGRATIONS: ReadonlyArray<{ id: string; sql: string }> = [
  {
    id: "0001_health_init",
    sql: `
CREATE TABLE IF NOT EXISTS samples (
  id bigint GENERATED ALWAYS AS IDENTITY,
  hk_uuid uuid NOT NULL,
  type text NOT NULL,
  sample_kind text NOT NULL DEFAULT 'quantity',
  value double precision,
  category_value integer,
  unit text,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  utc_offset_minutes smallint NOT NULL,
  source_name text,
  source_bundle_id text,
  device jsonb,
  metadata jsonb,
  workout_hk_uuid uuid,
  ingested_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (hk_uuid, start_at)
) PARTITION BY RANGE (start_at);

CREATE INDEX IF NOT EXISTS samples_start_at_brin ON samples USING brin (start_at);
CREATE INDEX IF NOT EXISTS samples_type_start_at_idx ON samples (type, start_at);
CREATE INDEX IF NOT EXISTS samples_workout_idx ON samples (workout_hk_uuid) WHERE workout_hk_uuid IS NOT NULL;
CREATE TABLE IF NOT EXISTS samples_default PARTITION OF samples DEFAULT;

CREATE TABLE IF NOT EXISTS workouts (
  hk_uuid uuid PRIMARY KEY,
  activity_type text NOT NULL,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  utc_offset_minutes smallint NOT NULL,
  duration_s double precision NOT NULL,
  total_energy_kcal double precision,
  total_distance_m double precision,
  source_name text,
  source_bundle_id text,
  device jsonb,
  metadata jsonb,
  events jsonb,
  statistics jsonb,
  ingested_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS workouts_start_at_idx ON workouts (start_at);

CREATE TABLE IF NOT EXISTS sleep_sessions (
  id uuid PRIMARY KEY,
  hk_uuid uuid UNIQUE,
  origin text NOT NULL DEFAULT 'device',
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  utc_offset_minutes smallint NOT NULL,
  sleep_date date NOT NULL,
  in_bed_s double precision,
  asleep_s double precision,
  awake_s double precision,
  core_s double precision,
  deep_s double precision,
  rem_s double precision,
  unspecified_s double precision,
  source_name text,
  source_bundle_id text,
  sample_uuids uuid[] NOT NULL DEFAULT '{}',
  metadata jsonb,
  ingested_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS sleep_sessions_date_idx ON sleep_sessions (sleep_date);
CREATE INDEX IF NOT EXISTS sleep_sessions_start_idx ON sleep_sessions (start_at);

CREATE TABLE IF NOT EXISTS daily_statistics (
  type text NOT NULL,
  local_date date NOT NULL,
  stat text NOT NULL DEFAULT 'sum',
  value double precision NOT NULL,
  unit text,
  computed_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (type, local_date, stat)
);
CREATE INDEX IF NOT EXISTS daily_statistics_date_idx ON daily_statistics (local_date);

CREATE TABLE IF NOT EXISTS daily_summary (
  local_date date PRIMARY KEY,
  sleep_asleep_s double precision,
  sleep_in_bed_s double precision,
  sleep_awake_s double precision,
  sleep_core_s double precision,
  sleep_deep_s double precision,
  sleep_rem_s double precision,
  sleep_unspecified_s double precision,
  sleep_start_at timestamptz,
  sleep_end_at timestamptz,
  sleep_source text,
  resting_hr double precision,
  hrv_sdnn_ms double precision,
  hrv_source text,
  hrv_method text,
  steps double precision,
  active_energy_kcal double precision,
  weight_kg double precision,
  dietary_energy_kcal double precision,
  protein_g double precision,
  workout_count integer NOT NULL DEFAULT 0,
  workout_minutes double precision NOT NULL DEFAULT 0,
  recovery_score double precision,
  score_version text,
  recovery_baseline_days integer,
  hrv_baseline_30d double precision,
  resting_hr_baseline_30d double precision,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS deletions (
  hk_uuid uuid PRIMARY KEY,
  type text,
  deleted_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ingest_batches (
  idempotency_key text PRIMARY KEY,
  api_key_id text,
  device_id text,
  payload_hash text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  backfill boolean NOT NULL DEFAULT false,
  record_count integer NOT NULL,
  inserted integer NOT NULL,
  duplicates integer NOT NULL,
  deleted integer NOT NULL,
  status text NOT NULL DEFAULT 'applied',
  response jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS ingest_batches_received_idx ON ingest_batches (received_at);

CREATE TABLE IF NOT EXISTS sync_state (
  type text PRIMARY KEY,
  last_sample_end_at timestamptz,
  last_batch_at timestamptz NOT NULL DEFAULT now(),
  backfill_complete boolean NOT NULL DEFAULT false,
  last_backfill_month text,
  row_count bigint NOT NULL DEFAULT 0,
  deleted_count bigint NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS read_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  auth_kind text NOT NULL,
  api_key_id text,
  api_key_name text,
  route text NOT NULL,
  range_from text,
  range_to text,
  target text,
  row_count integer NOT NULL
);
CREATE INDEX IF NOT EXISTS read_audit_at_idx ON read_audit (at);

CREATE TABLE IF NOT EXISTS health_config (
  key text PRIMARY KEY,
  value text NOT NULL
);
`,
  },
];
