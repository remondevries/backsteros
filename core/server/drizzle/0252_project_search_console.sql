-- Per-project Google Search Console property for codebase websites.
-- REST-only: never PowerSync. Twinned between cores like other integration secrets.
CREATE TABLE IF NOT EXISTS "project_search_console" (
  "project_id" text PRIMARY KEY NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "site_url" text NOT NULL,
  "permission_level" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_search_console_workspace_id_idx" ON "project_search_console" USING btree ("workspace_id");
