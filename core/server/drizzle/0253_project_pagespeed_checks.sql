-- Google PageSpeed scores per codebase website, one row per device per day.
-- Core-local: a derived result, never PowerSync and not twinned between cores.
CREATE TABLE IF NOT EXISTS "project_pagespeed_checks" (
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "device" text NOT NULL,
  "day" date NOT NULL,
  "url" text NOT NULL,
  "performance" integer,
  "accessibility" integer,
  "best_practices" integer,
  "seo" integer,
  "checked_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("project_id", "device", "day")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_pagespeed_checks_workspace_id_idx" ON "project_pagespeed_checks" USING btree ("workspace_id");
