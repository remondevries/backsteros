-- Per-token APNs topic so Firm iPad (com.remondevries.firm.ipad) tokens are
-- delivered to their own app. Null keeps the APNS_BUNDLE_ID default (iPhone).

ALTER TABLE "device_push_tokens"
  ADD COLUMN IF NOT EXISTS "bundle_id" text;
