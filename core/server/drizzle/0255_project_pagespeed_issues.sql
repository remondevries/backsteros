-- Failed checks per run, in plain text, most important first.
ALTER TABLE "project_pagespeed_checks" ADD COLUMN IF NOT EXISTS "issues" jsonb;
