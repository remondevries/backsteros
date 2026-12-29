-- Google Analytics OAuth — never returned in full, never PowerSync.
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_analytics_client_id" text;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_analytics_client_secret" text;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_analytics_refresh_token" text;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_analytics_access_token" text;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_analytics_access_token_expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_analytics_account_email" text;
