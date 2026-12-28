-- Who a Firm chat message was sent to. Null on rows written before this.
-- Tier C: chat_thread_messages stays out of PowerSync.

ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "recipient_kind" text;

ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "recipient_id" text;

ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "recipient_name" text;

ALTER TABLE "chat_thread_messages"
  DROP CONSTRAINT IF EXISTS "chat_thread_messages_recipient_kind_check";

ALTER TABLE "chat_thread_messages"
  ADD CONSTRAINT "chat_thread_messages_recipient_kind_check"
  CHECK (
    "recipient_kind" IS NULL
    OR "recipient_kind" IN ('claude', 'webhook', 'user')
  );

CREATE INDEX IF NOT EXISTS "chat_thread_messages_thread_recipient_idx"
  ON "chat_thread_messages" ("thread_id", "recipient_kind", "recipient_id");
