-- Service kind for it_service projects (file_storage).
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "service" text;
