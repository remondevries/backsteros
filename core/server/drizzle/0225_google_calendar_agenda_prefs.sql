ALTER TABLE "workspace_integration_secrets" ADD COLUMN IF NOT EXISTS "google_calendar_agenda_prefs" jsonb DEFAULT '{}'::jsonb NOT NULL;
