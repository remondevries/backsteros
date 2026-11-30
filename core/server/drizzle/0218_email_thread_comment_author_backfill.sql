-- OS-211 / OS-214: backfill null author_user_id on user-authored email thread
-- comments to the workspace owner. Idempotent; no hard-coded contact id.
-- Agent-authored comments (author = 'agent') keep author_user_id NULL.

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
