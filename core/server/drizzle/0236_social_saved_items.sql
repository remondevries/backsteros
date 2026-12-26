-- Network "Saved": posts (full copy), searches and accounts, the same on every device.
CREATE TABLE IF NOT EXISTS "social_saved_items" (
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "id" text NOT NULL,
  "kind" text NOT NULL,
  "platform" text NOT NULL,
  "account_kind" text NOT NULL,
  "data" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "deleted_at" timestamp with time zone,
  PRIMARY KEY ("workspace_id", "id")
);
CREATE INDEX IF NOT EXISTS "social_saved_items_workspace_kind_idx" ON "social_saved_items" ("workspace_id", "kind", "created_at");
