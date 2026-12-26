-- Sign-ins for direct social providers (Bluesky, …), one per workspace + provider + bundle.
CREATE TABLE IF NOT EXISTS "social_provider_credentials" (
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"account_kind" text NOT NULL,
	"identifier" text NOT NULL,
	"secret" text NOT NULL,
	"session" jsonb,
	"social_account_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "social_provider_credentials_workspace_id_provider_account_kind_pk" PRIMARY KEY("workspace_id","provider","account_kind")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "social_provider_credentials" ADD CONSTRAINT "social_provider_credentials_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
