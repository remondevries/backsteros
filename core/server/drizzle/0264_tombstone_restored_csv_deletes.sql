-- Record deleted CSV fingerprints even when replication has already copied the
-- deleted row back. This does not delete or update financial_transactions.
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
ORDER BY payload->>'bank_account_id', payload->>'fingerprint', sync_events.created_at DESC
ON CONFLICT ("bank_account_id", "fingerprint") DO NOTHING;
