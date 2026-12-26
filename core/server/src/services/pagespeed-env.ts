import { previewSecret } from "../lib/secret-preview.js";

export const PAGESPEED_ENDPOINT =
  "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";

/** Env bootstrap (workspace secret is the source of truth). */
export function pagespeedApiKeyFromEnv(): string | null {
  const key = process.env.PAGESPEED_API_KEY?.trim() || "";
  return key || null;
}

export function previewPagespeedApiKey(key: string): string {
  return previewSecret(key);
}

export type GoogleErrorBody = {
  error?: { message?: string; errors?: Array<{ reason?: string }> };
};

/** Plain-language message for a failed PageSpeed call. */
export function describePagespeedError(
  status: number,
  body: GoogleErrorBody | null,
): string {
  const message = body?.error?.message ?? "";
  const reason = body?.error?.errors?.[0]?.reason ?? "";
  if (/api key not valid/i.test(message) || reason === "keyInvalid") {
    return "Google rejected this API key. Copy it again from Google Cloud → Credentials.";
  }
  if (status === 429 || reason === "rateLimitExceeded") {
    return "Google PageSpeed daily limit reached for this key. Try again tomorrow.";
  }
  if (status === 403) {
    return "This key may not use PageSpeed Insights. Enable the PageSpeed Insights API in the key's Google Cloud project and allow it under the key's API restrictions.";
  }
  return message || `PageSpeed request failed (${status}).`;
}
