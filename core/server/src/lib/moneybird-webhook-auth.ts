import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Moneybird webhooks we accept, each with its own token / secret pair:
 * - `invoice` — MONEYBIRD_WEBHOOK_TOKEN / _SECRET (portal emails + reminders)
 * - `finance` — MONEYBIRD_FINANCE_WEBHOOK_TOKEN / _SECRET
 *   (`financial_statement_*` → instant ledger sync)
 * Separate webhooks so the finance one can be recreated without touching the
 * invoice flow.
 */
export type MoneybirdWebhookKind = "invoice" | "finance";

type WebhookCredentials = {
  kind: MoneybirdWebhookKind;
  token: string | null;
  secret: string | null;
};

const ENV_BY_KIND: Record<MoneybirdWebhookKind, { token: string; secret: string }> = {
  invoice: { token: "MONEYBIRD_WEBHOOK_TOKEN", secret: "MONEYBIRD_WEBHOOK_SECRET" },
  finance: {
    token: "MONEYBIRD_FINANCE_WEBHOOK_TOKEN",
    secret: "MONEYBIRD_FINANCE_WEBHOOK_SECRET",
  },
};

function credentials(
  env: NodeJS.ProcessEnv = process.env,
): WebhookCredentials[] {
  return (Object.keys(ENV_BY_KIND) as MoneybirdWebhookKind[])
    .map((kind) => ({
      kind,
      token: env[ENV_BY_KIND[kind].token]?.trim() || null,
      secret: env[ENV_BY_KIND[kind].secret]?.trim() || null,
    }))
    .filter((entry) => entry.token || entry.secret);
}

export function isMoneybirdWebhookAuthConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return credentials(env).length > 0;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifyMoneybirdWebhookToken(
  requestToken: string | null | undefined,
  expected: string | null = process.env.MONEYBIRD_WEBHOOK_TOKEN?.trim() || null,
): boolean {
  if (!expected || !requestToken) return false;
  return safeEqual(requestToken, expected);
}

/**
 * Verify `Moneybird-Signature: t=…,v1=…` (HMAC-SHA256 of `t.body`, ≤5 min
 * old). Returns true when no secret is given (token-only mode).
 */
export function verifyMoneybirdWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string | null = process.env.MONEYBIRD_WEBHOOK_SECRET?.trim() || null,
): boolean {
  if (!secret) return true;
  if (!signatureHeader?.trim()) return false;

  let timestamp: string | null = null;
  const digests: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const [key, value] = part.trim().split("=", 2);
    if (!key || value == null) continue;
    if (key === "t") timestamp = value;
    if (key === "v1") digests.push(value);
  }
  if (!timestamp || digests.length === 0) return false;

  const ageSeconds = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(ageSeconds) || ageSeconds > 5 * 60) return false;

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return digests.some((digest) => safeEqual(digest, expected));
}

/**
 * Which configured webhook signed this request, or null.
 * Per pair: secret set → signature must verify (and the payload token too
 * when both are set and one is sent); token only → payload token must match.
 */
export function matchMoneybirdWebhook(
  input: {
    rawBody: string;
    signatureHeader: string | null | undefined;
    payloadToken: string | null | undefined;
  },
  env: NodeJS.ProcessEnv = process.env,
): MoneybirdWebhookKind | null {
  for (const entry of credentials(env)) {
    if (entry.secret) {
      if (!verifyMoneybirdWebhookSignature(input.rawBody, input.signatureHeader, entry.secret)) {
        continue;
      }
      if (entry.token && input.payloadToken) {
        if (verifyMoneybirdWebhookToken(input.payloadToken, entry.token)) return entry.kind;
        continue;
      }
      return entry.kind;
    }
    if (verifyMoneybirdWebhookToken(input.payloadToken, entry.token)) return entry.kind;
  }
  return null;
}

export function authorizeMoneybirdWebhook(
  input: {
    rawBody: string;
    signatureHeader: string | null | undefined;
    payloadToken: string | null | undefined;
  },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return matchMoneybirdWebhook(input, env) !== null;
}
