/**
 * Google push requires a public HTTPS URL that Google can reach.
 * Hybrid: only cloud-core advertises / registers watches. Local-core
 * (CORE_REPLICATION_ROLE=local) always returns null so the Mac never
 * creates channels aimed at Tailscale / api.local.
 *
 * Prefer GOOGLE_CALENDAR_WEBHOOK_BASE_URL (e.g. https://agent.backsteros.com),
 * then any HTTPS public API URL. On cloud, fall back to the agents door.
 */

const CLOUD_WEBHOOK_FALLBACK_ORIGIN = "https://agent.backsteros.com";

export function isCloudCoreForGoogleCalendarWatches(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "cloud";
}

/** Local / Mac must never register or renew Google watch channels. */
export function shouldManageGoogleCalendarWatches(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isCloudCoreForGoogleCalendarWatches(env);
}

export function resolveGoogleCalendarWebhookBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "local") {
    return null;
  }

  const candidates = [
    env.GOOGLE_CALENDAR_WEBHOOK_BASE_URL?.trim(),
    env.BACKSTEROS_PUBLIC_API_URL?.trim(),
    env.CORE_PUBLIC_URL?.trim(),
    env.PUBLIC_API_URL?.trim(),
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const origin = httpsPublicOrigin(raw);
    if (origin) return origin;
  }

  if (isCloudCoreForGoogleCalendarWatches(env)) {
    return CLOUD_WEBHOOK_FALLBACK_ORIGIN;
  }
  return null;
}

function httpsPublicOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    if (
      url.hostname === "127.0.0.1" ||
      url.hostname === "localhost" ||
      url.hostname.endsWith(".local")
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function googleCalendarWebhookUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const base = resolveGoogleCalendarWebhookBaseUrl(env);
  return base ? `${base}/api/v1/webhooks/google-calendar` : null;
}
