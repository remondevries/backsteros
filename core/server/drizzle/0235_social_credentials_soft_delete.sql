-- Soft delete so a social disconnect replicates between local and cloud core.
ALTER TABLE "social_provider_credentials" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;
