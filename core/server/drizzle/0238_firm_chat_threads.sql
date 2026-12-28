-- OS-222: Firm unified persistent chat on Tier C chat_threads / messages.
-- Chat stays out of PowerSync. Existing DM and project unique indexes remain.

ALTER TABLE "chat_threads"
  ALTER COLUMN "agent_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "chat_threads"
  ADD COLUMN IF NOT EXISTS "scope" text;
--> statement-breakpoint
ALTER TABLE "chat_threads"
  ADD COLUMN IF NOT EXISTS "title" text;
--> statement-breakpoint
ALTER TABLE "chat_threads"
  ADD COLUMN IF NOT EXISTS "claude_session_id" text;
--> statement-breakpoint
UPDATE "chat_threads"
SET "scope" = CASE
  WHEN "project_id" IS NOT NULL THEN 'project'
  ELSE 'agent_dm'
END
WHERE "scope" IS NULL;
--> statement-breakpoint
ALTER TABLE "chat_threads"
  ALTER COLUMN "scope" SET DEFAULT 'agent_dm';
--> statement-breakpoint
ALTER TABLE "chat_threads"
  ALTER COLUMN "scope" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "chat_threads"
  DROP CONSTRAINT IF EXISTS "chat_threads_scope_check";
--> statement-breakpoint
ALTER TABLE "chat_threads"
  ADD CONSTRAINT "chat_threads_scope_check"
  CHECK ("scope" IN ('global', 'project', 'agent_dm'));
--> statement-breakpoint
ALTER TABLE "chat_threads"
  DROP CONSTRAINT IF EXISTS "chat_threads_scope_shape_check";
--> statement-breakpoint
ALTER TABLE "chat_threads"
  ADD CONSTRAINT "chat_threads_scope_shape_check"
  CHECK (
    ("scope" = 'global' AND "project_id" IS NULL)
    OR ("scope" = 'project' AND "project_id" IS NOT NULL)
    OR ("scope" = 'agent_dm' AND "project_id" IS NULL AND "agent_id" IS NOT NULL)
  );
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
      ON "chat_threads" ("workspace_id", "agent_id")
      WHERE "project_id" IS NULL
        AND "task_id" IS NULL
        AND "agent_id" IS NOT NULL
        AND "scope" = 'agent_dm';
  ELSE
    CREATE UNIQUE INDEX "chat_threads_workspace_agent_dm_uidx"
      ON "chat_threads" ("workspace_id", "agent_id")
      WHERE "project_id" IS NULL
        AND "agent_id" IS NOT NULL
        AND "scope" = 'agent_dm';
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "chat_threads_workspace_global_uidx"
  ON "chat_threads" ("workspace_id")
  WHERE "scope" = 'global' AND "project_id" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_threads_workspace_scope_idx"
  ON "chat_threads" ("workspace_id", "scope");
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "speaker_kind" text;
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "cards" jsonb;
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "source" text;
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "read_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "chat_thread_messages"
SET "speaker_kind" = CASE
  WHEN "role" = 'user' THEN 'user'
  ELSE 'agent'
END
WHERE "speaker_kind" IS NULL;
--> statement-breakpoint
UPDATE "chat_thread_messages"
SET "source" = 'firm_chat'
WHERE "source" IS NULL;
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ALTER COLUMN "speaker_kind" SET DEFAULT 'user';
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ALTER COLUMN "speaker_kind" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ALTER COLUMN "source" SET DEFAULT 'firm_chat';
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ALTER COLUMN "source" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  DROP CONSTRAINT IF EXISTS "chat_thread_messages_speaker_kind_check";
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ADD CONSTRAINT "chat_thread_messages_speaker_kind_check"
  CHECK ("speaker_kind" IN ('user', 'claude', 'agent'));
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  DROP CONSTRAINT IF EXISTS "chat_thread_messages_source_check";
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ADD CONSTRAINT "chat_thread_messages_source_check"
  CHECK ("source" IN ('firm_chat', 'grok_handoff', 'proactive_routine'));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_thread_messages_thread_unread_idx"
  ON "chat_thread_messages" ("thread_id", "read_at")
  WHERE "deleted_at" IS NULL AND "read_at" IS NULL;
