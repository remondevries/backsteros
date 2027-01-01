-- Which time entry belongs to a calendar event, and the event times it was
-- last set to. Empty times: the event does not count (any more).
-- Written by cloud-core only.
CREATE TABLE IF NOT EXISTS "meeting_time_entries" (
  "meeting_id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "time_entry_id" text NOT NULL,
  "project_id" text,
  "start_at" timestamp with time zone,
  "end_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
