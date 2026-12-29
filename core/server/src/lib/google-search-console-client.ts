/** Thin Google Search Console / OAuth HTTP client (no googleapis package). */

import {
  buildGoogleAuthorizeUrl,
  exchangeGoogleAuthorizationCode,
  GoogleCalendarApiError,
  GOOGLE_USERINFO_URL,
  refreshGoogleAccessToken,
  type GoogleTokenResponse,
} from "./google-calendar-client.js";

export {
  buildGoogleAuthorizeUrl,
  exchangeGoogleAuthorizationCode,
  refreshGoogleAccessToken,
  type GoogleTokenResponse,
};

export const GoogleSearchConsoleApiError = GoogleCalendarApiError;

/** Read-only Search Console access for sites and search analytics. */
export const GOOGLE_SEARCH_CONSOLE_READONLY_SCOPE =
  "https://www.googleapis.com/auth/webmasters.readonly";

export const GOOGLE_SEARCH_CONSOLE_OAUTH_SCOPES =
  GOOGLE_SEARCH_CONSOLE_READONLY_SCOPE;

export const GOOGLE_SEARCH_CONSOLE_API_BASE =
  "https://www.googleapis.com/webmasters/v3";

const SEARCH_CONSOLE_CALLBACK_PATH =
  "/api/v1/settings/google-search-console/oauth/callback";

export function resolveGoogleSearchConsoleOAuthRedirectUri(
  requestOrigin?: string | null,
): string {
  const fromEnv =
    process.env.GOOGLE_SEARCH_CONSOLE_OAUTH_REDIRECT_URI?.trim() ||
    process.env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI?.trim() ||
    process.env.GOOGLE_CALENDAR_OAUTH_REDIRECT_URI?.trim() ||
    process.env.PUBLIC_API_URL?.trim() ||
    process.env.BACKSTEROS_PUBLIC_API_URL?.trim() ||
    "";
  const base = (fromEnv || requestOrigin?.trim() || "http://127.0.0.1:8788").replace(
    /\/$/,
    "",
  );
  if (base.includes(SEARCH_CONSOLE_CALLBACK_PATH)) {
    return base;
  }
  const origin = base
    .replace(/\/api\/v1\/settings\/google-calendar\/oauth\/callback$/, "")
    .replace(/\/api\/v1\/settings\/google-drive\/oauth\/callback$/, "");
  return `${origin}${SEARCH_CONSOLE_CALLBACK_PATH}`;
}

export type GoogleSearchConsoleSite = {
  siteUrl: string;
  permissionLevel: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const json = JSON.parse(text) as {
      error?: string | { message?: string };
      error_description?: string;
    };
    if (typeof json.error === "string") {
      return json.error_description
        ? `${json.error}: ${json.error_description}`
        : json.error;
    }
    if (json.error && typeof json.error === "object" && json.error.message) {
      return json.error.message;
    }
  } catch {
    // fall through
  }
  return text.trim() || `Google Search Console API HTTP ${response.status}`;
}

export function buildGoogleSearchConsoleAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  return buildGoogleAuthorizeUrl({
    ...input,
    scope: GOOGLE_SEARCH_CONSOLE_OAUTH_SCOPES,
  });
}

/** Sites the connected Google account can read. */
export function parseGoogleSearchConsoleSites(
  body: unknown,
): GoogleSearchConsoleSite[] {
  const record = asRecord(body);
  const entries = record?.siteEntry;
  if (!Array.isArray(entries)) return [];
  const sites: GoogleSearchConsoleSite[] = [];
  for (const entry of entries) {
    const row = asRecord(entry);
    const siteUrl = typeof row?.siteUrl === "string" ? row.siteUrl.trim() : "";
    if (!siteUrl) continue;
    const permission =
      typeof row?.permissionLevel === "string" ? row.permissionLevel.trim() : "";
    sites.push({
      siteUrl,
      permissionLevel: permission || null,
    });
  }
  return sites;
}

export class GoogleSearchConsoleClient {
  constructor(private readonly accessToken: string) {}

  private async requestJson<T>(
    path: string,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    const url = path.startsWith("http")
      ? path
      : `${GOOGLE_SEARCH_CONSOLE_API_BASE}${path}`;
    const response = await fetch(url, {
      method: init?.method ?? "GET",
      headers: {
        authorization: `Bearer ${this.accessToken}`,
        accept: "application/json",
        ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (!response.ok) {
      throw new GoogleSearchConsoleApiError(
        await readErrorMessage(response),
        response.status,
        "",
      );
    }
    return (await response.json()) as T;
  }

  async getAccountEmail(): Promise<string | null> {
    try {
      const response = await fetch(GOOGLE_USERINFO_URL, {
        headers: { authorization: `Bearer ${this.accessToken}` },
      });
      if (!response.ok) return null;
      const body = asRecord(await response.json());
      const email = body?.email;
      return typeof email === "string" && email.trim() ? email.trim() : null;
    } catch {
      return null;
    }
  }

  async listSites(): Promise<GoogleSearchConsoleSite[]> {
    const body = await this.requestJson<unknown>("/sites");
    return parseGoogleSearchConsoleSites(body);
  }

  /** Search analytics for one property. Dates are YYYY-MM-DD. */
  async querySearchAnalytics(
    siteUrl: string,
    input: {
      startDate: string;
      endDate: string;
      dimensions?: string[];
    },
  ): Promise<GoogleSearchAnalyticsRow[]> {
    const path = `/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
    const body = await this.requestJson<unknown>(path, {
      method: "POST",
      body: {
        startDate: input.startDate,
        endDate: input.endDate,
        dataState: "all",
        ...(input.dimensions?.length
          ? { dimensions: input.dimensions, rowLimit: 1000 }
          : {}),
      },
    });
    return parseGoogleSearchAnalytics(body);
  }
}

export type GoogleSearchAnalyticsRow = {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Rows from a Search Analytics query. Missing metrics count as zero. */
export function parseGoogleSearchAnalytics(
  body: unknown,
): GoogleSearchAnalyticsRow[] {
  const record = asRecord(body);
  const rows = record?.rows;
  if (!Array.isArray(rows)) return [];
  const parsed: GoogleSearchAnalyticsRow[] = [];
  for (const entry of rows) {
    const row = asRecord(entry);
    if (!row) continue;
    const keys = Array.isArray(row.keys)
      ? row.keys.filter((key): key is string => typeof key === "string")
      : [];
    parsed.push({
      keys,
      clicks: finiteNumber(row.clicks),
      impressions: finiteNumber(row.impressions),
      ctr: finiteNumber(row.ctr),
      position: finiteNumber(row.position),
    });
  }
  return parsed;
}
