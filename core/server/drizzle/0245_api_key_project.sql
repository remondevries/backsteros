-- Applications keys can belong to a project (Firm: Settings, API keys, Project).
-- A label only: it does not limit what the key can reach.
ALTER TABLE "api_keys"
  ADD COLUMN IF NOT EXISTS "project_id" text REFERENCES "projects"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_keys_project_id_idx" ON "api_keys" ("project_id");
