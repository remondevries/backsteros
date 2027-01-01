ALTER TABLE "email_threads"
  ADD COLUMN IF NOT EXISTS "label_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
-- Null means never chosen: clients then show the people on the messages.
ALTER TABLE "email_threads"
  ADD COLUMN IF NOT EXISTS "related_contact_ids" jsonb;
