-- BinaryCocoa time tracking (a Kimai server) as a workspace integration.
-- Foundation for pushing time entries; holds the connection only.
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "binarycocoa_base_url" text;
--> statement-breakpoint
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "binarycocoa_api_token" text;
