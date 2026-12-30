-- The activity in the outside time tracker follows from a task's label.
-- projects.time_sync_activity_id stays behind unused, for rollbacks.
ALTER TABLE "task_labels" ADD COLUMN IF NOT EXISTS "time_sync_activity_id" text;
--> statement-breakpoint
-- A project now links with a project alone; both cores hold the same updated_at.
UPDATE "projects" SET "time_sync_since" = "updated_at"
WHERE "time_sync_project_id" IS NOT NULL AND "time_sync_since" IS NULL;
