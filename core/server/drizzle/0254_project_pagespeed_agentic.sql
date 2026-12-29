-- Agentic Browsing has no 0-100 score: Google counts the checks a site passes.
ALTER TABLE "project_pagespeed_checks" ADD COLUMN IF NOT EXISTS "agentic_passed" integer;
--> statement-breakpoint
ALTER TABLE "project_pagespeed_checks" ADD COLUMN IF NOT EXISTS "agentic_total" integer;
