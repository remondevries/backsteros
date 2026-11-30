-- OS-214 review: early 0219 labelled real client contacts as role=agent.
-- Demote synthetic users that are NOT linked to an active API key contact
-- from agent → contact_author. Idempotent. Agent-key contacts stay agent.

UPDATE "users" AS u
SET "role" = 'contact_author'
WHERE u."role" = 'agent'
  AND u."clerk_id" LIKE 'agent:contact:%'
  AND NOT EXISTS (
    SELECT 1
    FROM "api_keys" AS k
    WHERE k."contact_id" = substring(u."clerk_id" FROM length('agent:contact:') + 1)
      AND k."revoked_at" IS NULL
  );

-- Prefer contact:author: clerk ids going forward; leave legacy agent:contact
-- rows that were demoted in place (author_user_id FKs already point at them).
