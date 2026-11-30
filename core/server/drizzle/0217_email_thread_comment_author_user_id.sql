-- OS-210: per-user ownership for email thread comments (PowerSync + REST).
ALTER TABLE "email_thread_comments"
  ADD COLUMN IF NOT EXISTS "author_user_id" text
  REFERENCES "users"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "email_thread_comments_author_user_id_idx"
  ON "email_thread_comments" ("author_user_id");
