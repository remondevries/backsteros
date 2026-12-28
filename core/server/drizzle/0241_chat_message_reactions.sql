-- Emoji reactions on Firm chat messages.
-- Tier C: chat_thread_messages stays out of PowerSync.

ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "reactions" jsonb;
