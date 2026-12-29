-- Per-project Google Analytics property for codebase websites.
-- REST-only: never PowerSync. Twinned between cores like other integration secrets.
CREATE TABLE IF NOT EXISTS "project_google_analytics" (
  "project_id" text PRIMARY KEY NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "property" text NOT NULL,
  "display_name" text,
  "account_display_name" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_google_analytics_workspace_id_idx" ON "project_google_analytics" USING btree ("workspace_id");
