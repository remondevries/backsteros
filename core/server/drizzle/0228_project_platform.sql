-- Build platform for codebase projects (wordpress | nextjs | astro | ios | android).
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "platform" text;
