ALTER TABLE "firm_chat_handoffs" DROP CONSTRAINT IF EXISTS "firm_chat_handoffs_status_check";
--> statement-breakpoint
ALTER TABLE "firm_chat_handoffs"
  ADD CONSTRAINT "firm_chat_handoffs_status_check"
  CHECK ("status" IN ('pending', 'replied', 'delivered', 'persisted', 'closed', 'timed_out', 'not_delivered'));
--> statement-breakpoint
ALTER TABLE "firm_chat_handoffs" ADD COLUMN IF NOT EXISTS "request_message_id" text;
--> statement-breakpoint
ALTER TABLE "firm_chat_handoffs" ADD COLUMN IF NOT EXISTS "request_text" text;
--> statement-breakpoint
ALTER TABLE "firm_chat_handoffs" ADD COLUMN IF NOT EXISTS "webhook_id" text;
--> statement-breakpoint
ALTER TABLE "firm_chat_handoffs" ADD COLUMN IF NOT EXISTS "notice_message_id" text;
--> statement-breakpoint
ALTER TABLE "firm_chat_handoffs" ADD COLUMN IF NOT EXISTS "retry_of_id" text;
