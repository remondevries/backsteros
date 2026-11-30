-- OS-214: unlock Remon's existing task comments after OS-211 ownership.
-- Actor users:
--   - Contacts linked to a non-revoked API key (agent keys) → role=agent,
--     clerk_id agent:contact:*
--   - Other author contacts (real clients) → role=contact_author (no login),
--     clerk_id contact:author:*
--   - Workspace-owner contact (email match) → owner user id (no synthetic row)
-- Unauthored rows → workspace owner.
-- Idempotent; skips test owners (user-%). Never run on live without Remon's go.

-- Agent-role actors only for contacts that have an active API key binding
-- (and are not the workspace owner by email).
INSERT INTO "users" ("id", "clerk_id", "email", "display_name", "role", "created_at")
SELECT DISTINCT
  substring(
    encode(
      sha256(convert_to('agent:contact:' || tc."author_contact_id", 'UTF8')),
      'hex'
    ),
    1,
    21
  ),
  'agent:contact:' || tc."author_contact_id",
  NULL,
  coalesce(nullif(trim(c."name"), ''), 'Agent'),
  'agent',
  now()
FROM "task_comments" AS tc
INNER JOIN "contacts" AS c
  ON c."id" = tc."author_contact_id"
INNER JOIN "workspaces" AS w
  ON w."id" = tc."workspace_id"
LEFT JOIN "users" AS owner
  ON owner."id" = w."owner_user_id"
WHERE tc."author_user_id" IS NULL
  AND tc."author_contact_id" IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM "api_keys" AS k
    WHERE k."contact_id" = tc."author_contact_id"
      AND k."workspace_id" = tc."workspace_id"
      AND k."revoked_at" IS NULL
  )
  AND NOT (
    owner."email" IS NOT NULL
    AND c."email" IS NOT NULL
    AND lower(trim(owner."email")) = lower(trim(c."email"))
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "users" AS existing
    WHERE existing."clerk_id" = 'agent:contact:' || tc."author_contact_id"
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "users" AS existing
    WHERE existing."id" = substring(
      encode(
        sha256(convert_to('agent:contact:' || tc."author_contact_id", 'UTF8')),
        'hex'
      ),
      1,
      21
    )
  );

-- Non-agent contact authors (clients) — no-login contact_author role.
INSERT INTO "users" ("id", "clerk_id", "email", "display_name", "role", "created_at")
SELECT DISTINCT
  substring(
    encode(
      sha256(convert_to('contact:author:' || tc."author_contact_id", 'UTF8')),
      'hex'
    ),
    1,
    21
  ),
  'contact:author:' || tc."author_contact_id",
  NULL,
  coalesce(nullif(trim(c."name"), ''), 'Contact'),
  'contact_author',
  now()
FROM "task_comments" AS tc
INNER JOIN "contacts" AS c
  ON c."id" = tc."author_contact_id"
INNER JOIN "workspaces" AS w
  ON w."id" = tc."workspace_id"
LEFT JOIN "users" AS owner
  ON owner."id" = w."owner_user_id"
WHERE tc."author_user_id" IS NULL
  AND tc."author_contact_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "api_keys" AS k
    WHERE k."contact_id" = tc."author_contact_id"
      AND k."workspace_id" = tc."workspace_id"
      AND k."revoked_at" IS NULL
  )
  AND NOT (
    owner."email" IS NOT NULL
    AND c."email" IS NOT NULL
    AND lower(trim(owner."email")) = lower(trim(c."email"))
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "users" AS existing
    WHERE existing."clerk_id" = 'contact:author:' || tc."author_contact_id"
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "users" AS existing
    WHERE existing."id" = substring(
      encode(
        sha256(convert_to('contact:author:' || tc."author_contact_id", 'UTF8')),
        'hex'
      ),
      1,
      21
    )
  );

-- Remon / workspace-owner contact → owner user id.
UPDATE "task_comments" AS tc
SET "author_user_id" = w."owner_user_id"
FROM "workspaces" AS w,
     "users" AS owner,
     "contacts" AS c
WHERE tc."workspace_id" = w."id"
  AND owner."id" = w."owner_user_id"
  AND c."id" = tc."author_contact_id"
  AND c."workspace_id" = tc."workspace_id"
  AND tc."author_user_id" IS NULL
  AND tc."author_contact_id" IS NOT NULL
  AND w."owner_user_id" IS NOT NULL
  AND owner."email" IS NOT NULL
  AND c."email" IS NOT NULL
  AND lower(trim(owner."email")) = lower(trim(c."email"));

-- Agent-key contacts → agent actor.
UPDATE "task_comments" AS tc
SET "author_user_id" = coalesce(
  (
    SELECT u."id"
    FROM "users" AS u
    WHERE u."clerk_id" = 'agent:contact:' || tc."author_contact_id"
    LIMIT 1
  ),
  substring(
    encode(
      sha256(convert_to('agent:contact:' || tc."author_contact_id", 'UTF8')),
      'hex'
    ),
    1,
    21
  )
)
WHERE tc."author_user_id" IS NULL
  AND tc."author_contact_id" IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM "api_keys" AS k
    WHERE k."contact_id" = tc."author_contact_id"
      AND k."workspace_id" = tc."workspace_id"
      AND k."revoked_at" IS NULL
  );

-- Remaining contact-authored → contact_author actor.
UPDATE "task_comments" AS tc
SET "author_user_id" = coalesce(
  (
    SELECT u."id"
    FROM "users" AS u
    WHERE u."clerk_id" = 'contact:author:' || tc."author_contact_id"
    LIMIT 1
  ),
  substring(
    encode(
      sha256(convert_to('contact:author:' || tc."author_contact_id", 'UTF8')),
      'hex'
    ),
    1,
    21
  )
)
WHERE tc."author_user_id" IS NULL
  AND tc."author_contact_id" IS NOT NULL;

-- Unauthored comments → workspace owner.
UPDATE "task_comments" AS tc
SET "author_user_id" = w."owner_user_id"
FROM "workspaces" AS w
WHERE tc."workspace_id" = w."id"
  AND tc."author_user_id" IS NULL
  AND tc."author_contact_id" IS NULL
  AND w."owner_user_id" IS NOT NULL
  AND w."owner_user_id" NOT LIKE 'user-%';

-- Email comments: per-workspace owner (covers DBs that applied the old 0218).
UPDATE "email_thread_comments" AS etc
SET "author_user_id" = w."owner_user_id"
FROM "workspaces" AS w
WHERE etc."workspace_id" = w."id"
  AND etc."author_user_id" IS NULL
  AND w."owner_user_id" IS NOT NULL
  AND w."owner_user_id" NOT LIKE 'user-%'
  AND (
    etc."author" = 'user'
    OR etc."author" IS NULL
    OR trim(etc."author") = ''
  );
