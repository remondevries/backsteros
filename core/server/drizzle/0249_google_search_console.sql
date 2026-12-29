-- Google Search Console OAuth — never returned in full, never PowerSync.
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_search_console_client_id" text;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_search_console_client_secret" text;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_search_console_refresh_token" text;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_search_console_access_token" text;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_search_console_access_token_expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_search_console_account_email" text;
