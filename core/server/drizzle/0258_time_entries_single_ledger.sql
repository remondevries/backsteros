-- Tracked time lives only in time_entries; the activity feed derives its timer
-- events from it. Old timer_* rows stay in task_activities but are not read.
-- Runs on both cores: every step picks the same rows and ids on each.
ALTER TABLE "time_entries" ADD COLUMN IF NOT EXISTS "status" text;
--> statement-breakpoint
-- Keep the task status that was stamped on the old events.
UPDATE "time_entries" e
SET "status" = a."data"->>'status'
FROM "task_activities" a
WHERE a."id" = e."legacy_start_activity_id"
  AND e."status" IS NULL
  AND nullif(trim(a."data"->>'status'), '') IS NOT NULL;
--> statement-breakpoint
-- Tasks that show tracked time without any entry behind it: give them one.
INSERT INTO "time_entries" (
  "id", "workspace_id", "entity_type", "entity_id", "started_at", "ended_at",
  "duration_seconds", "source", "note", "project_id", "created_at", "updated_at"
)
SELECT
  left(md5('tracked-total:' || t."id"), 21), t."workspace_id", 'task', t."id",
  t."created_at", t."created_at" + t."tracked_duration_seconds" * interval '1 second',
  t."tracked_duration_seconds", 'migration', 'tracked-total', t."project_id",
  t."created_at", now()
FROM "tasks" t
WHERE t."deleted_at" IS NULL
  AND coalesce(t."tracked_duration_seconds", 0) > 0
  AND NOT EXISTS (
    SELECT 1 FROM "time_entries" e
    WHERE e."entity_type" = 'task' AND e."entity_id" = t."id"
  )
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- The November backfill ran on both cores and stored each correction twice.
UPDATE "time_entries" e
SET "deleted_at" = now(), "updated_at" = now()
FROM (
  SELECT "id", row_number() OVER (
    PARTITION BY "workspace_id", "entity_type", "entity_id", "note"
    ORDER BY "duration_seconds" DESC, "created_at", "id"
  ) AS n
  FROM "time_entries"
  WHERE "source" = 'adjustment'
    AND "note" LIKE 'migration-adjustment:%'
    AND "deleted_at" IS NULL
) d
WHERE e."id" = d."id" AND d.n > 1;
--> statement-breakpoint
-- Timers that were never stopped, counted by that backfill as running for weeks.
UPDATE "time_entries"
SET "deleted_at" = now(), "updated_at" = now()
WHERE "note" = 'abandoned-open' AND "deleted_at" IS NULL;
--> statement-breakpoint
-- Twelve sessions left running for more than a day (reviewed one by one), and
-- the copy of a manual entry created by posting its timer events by hand.
UPDATE "time_entries"
SET "deleted_at" = now(), "updated_at" = now()
WHERE "deleted_at" IS NULL AND "id" IN (
  'NVPPviuMrwet6kRwjyvbL', '7iCSILqmc3_lHWidHE-IJ', 'aBwqEH45jJSDKhm-YlVxK',
  'F6iukysLhgz0LXFaEhqm3', 'b8H--iXUkJk-9d0UdzeUg', 'jF3_iEiT-TkPH_Pj7OuhM',
  '0UHo_1YW1Zr2oy6i5sm3K', 'pKH5aKb3JaONe3R5_gG2Y', 'Pz7P_UVgmwxdSQotmZE9v',
  'zzcITkhj341zIOO9iFLwj', '_6ZaE6BqOWSBjLFPoIBja', 'FSWUJcTqUQcJWokdH2YHw',
  '8ec81dfab37b16f6a7bdc'
);
--> statement-breakpoint
-- Totals shown on tasks and meetings follow the entries again.
UPDATE "tasks" t
SET "tracked_duration_seconds" = nullif(s.total, 0),
    "tracked_minutes" = nullif(s.total / 60, 0)
FROM (
  SELECT "workspace_id", "entity_id",
    coalesce(sum("duration_seconds") FILTER (WHERE "deleted_at" IS NULL), 0)::int AS total
  FROM "time_entries" WHERE "entity_type" = 'task' GROUP BY 1, 2
) s
WHERE t."id" = s."entity_id" AND t."workspace_id" = s."workspace_id"
  AND coalesce(t."tracked_duration_seconds", 0) <> s.total;
--> statement-breakpoint
UPDATE "meetings" m
SET "tracked_duration_seconds" = nullif(s.total, 0),
    "tracked_minutes" = nullif(s.total / 60, 0)
FROM (
  SELECT "workspace_id", "entity_id",
    coalesce(sum("duration_seconds") FILTER (WHERE "deleted_at" IS NULL), 0)::int AS total
  FROM "time_entries" WHERE "entity_type" = 'meeting' GROUP BY 1, 2
) s
WHERE m."id" = s."entity_id" AND m."workspace_id" = s."workspace_id"
  AND coalesce(m."tracked_duration_seconds", 0) <> s.total;
