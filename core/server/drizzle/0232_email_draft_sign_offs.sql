-- Per-draft email footer override (contact id or 'none'); no row = inbox owner.
CREATE TABLE IF NOT EXISTS "email_draft_sign_offs" (
	"workspace_id" text NOT NULL,
	"draft_id" text NOT NULL,
	"inbox_id" text NOT NULL,
	"sign_off_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_draft_sign_offs_workspace_id_draft_id_pk" PRIMARY KEY("workspace_id","draft_id")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "email_draft_sign_offs" ADD CONSTRAINT "email_draft_sign_offs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
