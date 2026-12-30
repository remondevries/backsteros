-- Where a project's hours go in the outside time tracker, and since when.
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "time_sync_project_id" text;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "time_sync_activity_id" text;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "time_sync_since" timestamp with time zone;
--> statement-breakpoint
-- What was sent for each time entry. Written by cloud-core only.
CREATE TABLE IF NOT EXISTS "time_entry_syncs" (
  "time_entry_id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "project_id" text,
  "provider" text NOT NULL,
  "external_id" text,
  "synced_entry_at" timestamp with time zone,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "time_entry_syncs_project_idx" ON "time_entry_syncs" ("workspace_id", "project_id");
--> statement-breakpoint
-- Every connection shares one row that both cores write. Remember when each
-- column last changed, so replication can keep the newest value per column
-- instead of letting one core's older copy of the row erase a connection.
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "column_changed_at" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "stamp_integration_secret_changes"() RETURNS trigger AS $$
DECLARE
  previous jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END;
  changed jsonb;
BEGIN
  -- Replication writes the merged stamps itself.
  IF current_setting('backsteros.replication_apply', true) = 'on' THEN
    RETURN NEW;
  END IF;
  SELECT coalesce(jsonb_object_agg(n.key, round(extract(epoch FROM clock_timestamp()) * 1000)), '{}'::jsonb)
  INTO changed
  FROM jsonb_each(to_jsonb(NEW)) n
  WHERE n.key NOT IN ('workspace_id', 'updated_at', 'column_changed_at')
    AND n.value IS DISTINCT FROM coalesce(previous -> n.key, 'null'::jsonb);
  NEW."column_changed_at" := coalesce(NEW."column_changed_at", '{}'::jsonb) || changed;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "workspace_integration_secrets_stamp" ON "workspace_integration_secrets";
--> statement-breakpoint
CREATE TRIGGER "workspace_integration_secrets_stamp" BEFORE INSERT OR UPDATE ON "workspace_integration_secrets"
FOR EACH ROW EXECUTE FUNCTION "stamp_integration_secret_changes"();
