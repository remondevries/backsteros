-- File Storage projects: R2 bucket + public hostname per project (REST-only).
CREATE TABLE IF NOT EXISTS "project_storage" (
  "project_id" text PRIMARY KEY NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "provider" text DEFAULT 'r2' NOT NULL,
  "account_id" text NOT NULL,
  "bucket" text NOT NULL,
  "location" text,
  "hostname" text NOT NULL,
  "zone_id" text NOT NULL,
  "zone_name" text NOT NULL,
  "quota_bytes" bigint,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_storage_workspace_id_idx" ON "project_storage" USING btree ("workspace_id");
