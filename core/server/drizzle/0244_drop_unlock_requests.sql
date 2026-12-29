-- OS-223 retired: agents use their own credentials, so the 1Password
-- unlock request flow is removed.
DROP TABLE IF EXISTS "unlock_requests";
--> statement-breakpoint
ALTER TABLE "chat_thread_messages" DROP COLUMN IF EXISTS "unlock_request";
