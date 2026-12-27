-- Drop BacksterDEV-era project assignment fields. Firm webhooks are the
-- source of truth for which agent a project uses.
DROP INDEX IF EXISTS "projects_lead_agent_contact_id_idx";

ALTER TABLE "projects" DROP COLUMN IF EXISTS "lead_agent_contact_id";
ALTER TABLE "projects" DROP COLUMN IF EXISTS "channel";
ALTER TABLE "projects" DROP COLUMN IF EXISTS "channel_status";
ALTER TABLE "projects" DROP COLUMN IF EXISTS "channel_stage";
ALTER TABLE "projects" DROP COLUMN IF EXISTS "channel_pending_link";
ALTER TABLE "projects" DROP COLUMN IF EXISTS "channel_requested_at";
