-- FIR-6: separate production and dev Firm chat on the same core.
-- Existing threads stay production. The default keeps older cores working.
ALTER TABLE "chat_threads"
  ADD COLUMN IF NOT EXISTS "environment" text DEFAULT 'production' NOT NULL;
--> statement-breakpoint
ALTER TABLE "chat_threads"
  DROP CONSTRAINT IF EXISTS "chat_threads_environment_check";
--> statement-breakpoint
ALTER TABLE "chat_threads"
  ADD CONSTRAINT "chat_threads_environment_check"
  CHECK ("environment" IN ('production', 'dev'));
--> statement-breakpoint
DROP INDEX IF EXISTS "chat_threads_workspace_agent_dm_uidx";
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'chat_threads'
      AND column_name = 'task_id'
  ) THEN
    CREATE UNIQUE INDEX "chat_threads_workspace_agent_dm_uidx"
      ON "chat_threads" ("workspace_id", "agent_id", "environment")
      WHERE "project_id" IS NULL
        AND "task_id" IS NULL
        AND "agent_id" IS NOT NULL
        AND "scope" = 'agent_dm';
    DROP INDEX IF EXISTS "chat_threads_workspace_task_brief_uidx";
    CREATE UNIQUE INDEX "chat_threads_workspace_task_brief_uidx"
      ON "chat_threads" ("workspace_id", "task_id", "environment")
      WHERE "task_id" IS NOT NULL;
  ELSE
    CREATE UNIQUE INDEX "chat_threads_workspace_agent_dm_uidx"
      ON "chat_threads" ("workspace_id", "agent_id", "environment")
      WHERE "project_id" IS NULL
        AND "agent_id" IS NOT NULL
        AND "scope" = 'agent_dm';
  END IF;
END $$;
--> statement-breakpoint
DROP INDEX IF EXISTS "chat_threads_workspace_project_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "chat_threads_workspace_project_uidx"
  ON "chat_threads" ("workspace_id", "project_id", "environment")
  WHERE "project_id" IS NOT NULL;
--> statement-breakpoint
DROP INDEX IF EXISTS "chat_threads_workspace_global_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "chat_threads_workspace_global_uidx"
  ON "chat_threads" ("workspace_id", "environment")
  WHERE "scope" = 'global' AND "project_id" IS NULL;
--> statement-breakpoint
-- Firm chat handoffs waiting for a bot reply. Survives Firm restarts.
CREATE TABLE IF NOT EXISTS "firm_chat_handoffs" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "environment" text DEFAULT 'production' NOT NULL,
  "thread_id" text REFERENCES "chat_threads"("id") ON DELETE CASCADE,
  "agent_name" text NOT NULL,
  "author_contact_id" text REFERENCES "contacts"("id") ON DELETE SET NULL,
  "token_hash" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "reply_text" text,
  "reply_cards" jsonb,
  "message_id" text,
  "lease_until" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "firm_chat_handoffs_environment_check" CHECK ("environment" IN ('production', 'dev')),
  CONSTRAINT "firm_chat_handoffs_status_check" CHECK ("status" IN ('pending', 'replied', 'delivered', 'persisted', 'closed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "firm_chat_handoffs_status_idx"
  ON "firm_chat_handoffs" ("status", "lease_until");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "firm_chat_handoffs_workspace_environment_idx"
  ON "firm_chat_handoffs" ("workspace_id", "environment");
