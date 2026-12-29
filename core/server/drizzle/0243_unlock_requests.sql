-- OS-223: 1Password unlock requests approved from Firm.
-- Tier C: stays out of PowerSync. chat_thread_messages.unlock_request holds
-- the Core-owned card snapshot (never writable by chat posters).

CREATE TABLE IF NOT EXISTS "unlock_requests" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "requester" text NOT NULL,
  "requested_by" text,
  "requested_by_api_key_id" text REFERENCES "api_keys"("id") ON DELETE SET NULL,
  "reason" text NOT NULL,
  "machine" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "thread_id" text REFERENCES "chat_threads"("id") ON DELETE SET NULL,
  "message_id" text REFERENCES "chat_thread_messages"("id") ON DELETE SET NULL,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "approved_at" timestamp with time zone,
  "resolved_at" timestamp with time zone,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "unlock_requests_status_check"
    CHECK ("status" IN ('open', 'approved', 'unlocked', 'failed', 'expired'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "unlock_requests_workspace_machine_active_uidx"
  ON "unlock_requests" ("workspace_id", "machine")
  WHERE "status" IN ('open', 'approved');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "unlock_requests_workspace_status_idx"
  ON "unlock_requests" ("workspace_id", "status", "created_at");
--> statement-breakpoint
ALTER TABLE "chat_thread_messages"
  ADD COLUMN IF NOT EXISTS "unlock_request" jsonb;
