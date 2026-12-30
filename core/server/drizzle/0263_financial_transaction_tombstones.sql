-- Remember deleted bank fingerprints so a later CSV re-import or provider sync
-- cannot recreate a row the user removed. Also records a skipped cross-format
-- fingerprint so the same import line stays skipped.
CREATE TABLE IF NOT EXISTS "financial_transaction_tombstones" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "bank_account_id" text NOT NULL REFERENCES "bank_accounts"("id") ON DELETE cascade,
  "fingerprint" text NOT NULL,
  "reason" text NOT NULL,
  "matched_transaction_id" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "financial_transaction_tombstones_account_fingerprint_unique"
  ON "financial_transaction_tombstones" ("bank_account_id", "fingerprint");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "financial_transaction_tombstones_matched_idx"
  ON "financial_transaction_tombstones" ("matched_transaction_id");
--> statement-breakpoint
ALTER TABLE "financial_transactions" ADD COLUMN IF NOT EXISTS "user_edited_fields" jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
-- Backfill fingerprints of rows already deleted, from delete sync events.
-- Does not change financial_transactions. Skip a fingerprint that exists again.
INSERT INTO "financial_transaction_tombstones" (
  "id", "workspace_id", "bank_account_id", "fingerprint", "reason", "created_at"
)
SELECT DISTINCT ON (payload->>'bank_account_id', payload->>'fingerprint')
  'tomb_' || md5((payload->>'bank_account_id') || '|' || (payload->>'fingerprint')),
  sync_events.workspace_id,
  payload->>'bank_account_id',
  payload->>'fingerprint',
  'deleted',
  sync_events.created_at
FROM sync_events
WHERE entity = 'financial_transaction'
  AND operation = 'delete'
  AND coalesce(payload->>'fingerprint', '') ~ '^[0-9a-fA-F]{64}$'
  AND coalesce(payload->>'bank_account_id', '') <> ''
  AND EXISTS (
    SELECT 1 FROM bank_accounts
    WHERE bank_accounts.id = payload->>'bank_account_id'
  )
  AND NOT EXISTS (
    SELECT 1 FROM financial_transactions
    WHERE financial_transactions.bank_account_id = payload->>'bank_account_id'
      AND financial_transactions.fingerprint = payload->>'fingerprint'
  )
ORDER BY payload->>'bank_account_id', payload->>'fingerprint', sync_events.created_at DESC
ON CONFLICT ("bank_account_id", "fingerprint") DO NOTHING;
