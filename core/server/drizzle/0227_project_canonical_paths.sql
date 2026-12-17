-- Canonical project path columns (local / development / production).
-- Structured development/production JSONB objects remain for agent metadata;
-- their `.path` fields mirror these columns. Legacy string columns are
-- dual-written as compat mirrors until clients finish migrating.

ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "local_path" text;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "development_path" text;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "production_path" text;

-- local_path: on-system Mac/agent cwd.
UPDATE "projects"
SET
  "local_path" = NULLIF(
    TRIM(
      COALESCE(
        NULLIF(TRIM("local_working_directory"), ''),
        NULLIF(TRIM("local_location"), ''),
        CASE
          WHEN "development" IS NOT NULL
            AND ("development"->>'kind') = 'local'
            AND COALESCE(TRIM("development"->>'path'), '') <> ''
          THEN TRIM("development"->>'path')
          ELSE NULL
        END
      )
    ),
    ''
  )
WHERE "local_path" IS NULL;

-- development_path: remote/dev checkout when distinct from local.
UPDATE "projects"
SET
  "development_path" = NULLIF(
    TRIM(
      CASE
        WHEN "development" IS NOT NULL
          AND ("development"->>'kind') = 'server'
          AND COALESCE(TRIM("development"->>'path'), '') <> ''
        THEN TRIM("development"->>'path')
        WHEN COALESCE(TRIM("development_location"), '') <> ''
          AND TRIM("development_location") IS DISTINCT FROM COALESCE(TRIM("local_path"), '')
        THEN TRIM("development_location")
        ELSE NULL
      END
    ),
    ''
  )
WHERE "development_path" IS NULL;

-- production_path: path on the production host.
UPDATE "projects"
SET
  "production_path" = NULLIF(
    TRIM(
      COALESCE(
        NULLIF(TRIM("production"->>'path'), ''),
        NULLIF(TRIM("production_location"), '')
      )
    ),
    ''
  )
WHERE "production_path" IS NULL;

-- Re-mirror object `.path` from canonical columns.
UPDATE "projects"
SET
  "development" = CASE
    WHEN COALESCE(TRIM("development_path"), '') <> '' THEN
      jsonb_build_object(
        'kind', 'server',
        'path', TRIM("development_path"),
        'host', COALESCE("development"->>'host', NULL)
      )
    WHEN COALESCE(TRIM("local_path"), '') <> '' THEN
      jsonb_build_object(
        'kind', 'local',
        'path', TRIM("local_path")
      )
    ELSE "development"
  END
WHERE
  "deleted_at" IS NULL
  AND "type" = 'codebase'
  AND (
    COALESCE(TRIM("local_path"), '') <> ''
    OR COALESCE(TRIM("development_path"), '') <> ''
  );

UPDATE "projects"
SET
  "production" = CASE
    WHEN "production" IS NULL AND COALESCE(TRIM("production_path"), '') <> '' THEN
      jsonb_build_object(
        'server', NULL,
        'url', NULL,
        'deployMethod', NULL,
        'branch', NULL,
        'path', TRIM("production_path")
      )
    WHEN "production" IS NOT NULL AND COALESCE(TRIM("production_path"), '') <> '' THEN
      "production" || jsonb_build_object('path', TRIM("production_path"))
    WHEN "production" IS NOT NULL AND COALESCE(TRIM("production_path"), '') = '' THEN
      ("production" - 'path') || jsonb_build_object('path', NULL)
    ELSE "production"
  END
WHERE
  "deleted_at" IS NULL
  AND "type" = 'codebase'
  AND (
    "production" IS NOT NULL
    OR COALESCE(TRIM("production_path"), '') <> ''
  );

-- Dual-write legacy mirrors from canonical paths.
UPDATE "projects"
SET
  "local_working_directory" = "local_path",
  "development_location" = COALESCE("development_path", "local_path"),
  "production_location" = "production_path",
  "local_location" = NULL,
  "updated_at" = NOW()
WHERE
  "deleted_at" IS NULL
  AND (
    "local_path" IS NOT NULL
    OR "development_path" IS NOT NULL
    OR "production_path" IS NOT NULL
  );
