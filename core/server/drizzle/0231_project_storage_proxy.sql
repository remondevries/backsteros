-- File Storage custom domains: DNS elsewhere → production server → R2 origin hostname.
ALTER TABLE "project_storage" ADD COLUMN IF NOT EXISTS "mode" text DEFAULT 'cloudflare' NOT NULL;
--> statement-breakpoint
ALTER TABLE "project_storage" ADD COLUMN IF NOT EXISTS "origin_hostname" text;
