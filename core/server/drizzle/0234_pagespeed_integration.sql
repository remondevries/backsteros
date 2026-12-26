-- Google PageSpeed Insights as a workspace integration (Brandfetch pattern).
-- Used for website & SEO checks (client sites and competitors).
ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "pagespeed_api_key" text;
