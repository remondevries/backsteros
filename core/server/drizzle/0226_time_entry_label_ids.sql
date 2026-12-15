ALTER TABLE "time_entries"
  ADD COLUMN IF NOT EXISTS "label_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;
