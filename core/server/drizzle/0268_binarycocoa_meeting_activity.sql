-- Activity for calendar events without a label of their own.
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "binarycocoa_meeting_activity_id" text;
--> statement-breakpoint
-- Start with the activity of the "Meetings" label, where there is one.
UPDATE "workspace_integration_secrets" s
SET "binarycocoa_meeting_activity_id" = l."time_sync_activity_id"
FROM "task_labels" l
WHERE l."workspace_id" = s."workspace_id"
  AND l."name" = 'Meetings'
  AND l."deleted_at" IS NULL
  AND l."time_sync_activity_id" IS NOT NULL
  AND s."binarycocoa_api_token" IS NOT NULL
  AND s."binarycocoa_meeting_activity_id" IS NULL;
