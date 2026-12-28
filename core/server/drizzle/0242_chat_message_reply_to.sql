-- Reply-to (quoted message) on Firm chat messages.
-- Tier C: chat_thread_messages stays out of PowerSync.

ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "reply_to_message_id" text;
