-- Label for calendar events without one of their own. It replaces
-- binarycocoa_meeting_activity_id, which is no longer read.
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_calendar_event_label_id" text;
--> statement-breakpoint
-- Start with the label that stands for the activity chosen before.
UPDATE "workspace_integration_secrets" s
SET "google_calendar_event_label_id" = (
  SELECT l."id" FROM "task_labels" l
  WHERE l."workspace_id" = s."workspace_id"
    AND l."deleted_at" IS NULL
    AND l."time_sync_activity_id" = s."binarycocoa_meeting_activity_id"
  ORDER BY l."name" = 'Meetings' DESC, l."created_at", l."id"
  LIMIT 1
)
WHERE s."binarycocoa_meeting_activity_id" IS NOT NULL
  AND s."google_calendar_event_label_id" IS NULL;
