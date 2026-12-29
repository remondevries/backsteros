/** Thin Google Analytics / OAuth HTTP client (no googleapis package). */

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

export const GoogleAnalyticsApiError = GoogleCalendarApiError;

/** Read-only Analytics access for property lists and reports. */
export const GOOGLE_ANALYTICS_READONLY_SCOPE =
  "https://www.googleapis.com/auth/analytics.readonly";

export const GOOGLE_ANALYTICS_OAUTH_SCOPES = GOOGLE_ANALYTICS_READONLY_SCOPE;

export const GOOGLE_ANALYTICS_ADMIN_API_BASE =
  "https://analyticsadmin.googleapis.com/v1beta";

export const GOOGLE_ANALYTICS_DATA_API_BASE =
  "https://analyticsdata.googleapis.com/v1beta";

const ANALYTICS_CALLBACK_PATH =
  "/api/v1/settings/google-analytics/oauth/callback";

const ACCOUNT_SUMMARY_PAGE_SIZE = 200;
const ACCOUNT_SUMMARY_PAGE_LIMIT = 20;

export function resolveGoogleAnalyticsOAuthRedirectUri(
  requestOrigin?: string | null,
): string {
  const fromEnv =
    process.env.GOOGLE_ANALYTICS_OAUTH_REDIRECT_URI?.trim() ||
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
  if (base.includes(ANALYTICS_CALLBACK_PATH)) {
    return base;
  }
  const origin = base
    .replace(/\/api\/v1\/settings\/google-calendar\/oauth\/callback$/, "")
    .replace(/\/api\/v1\/settings\/google-drive\/oauth\/callback$/, "")
    .replace(/\/api\/v1\/settings\/google-search-console\/oauth\/callback$/, "");
  return `${origin}${ANALYTICS_CALLBACK_PATH}`;
}

export type GoogleAnalyticsProperty = {
  property: string;
  displayName: string | null;
  accountDisplayName: string | null;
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
  return text.trim() || `Google Analytics API HTTP ${response.status}`;
}

export function buildGoogleAnalyticsAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  return buildGoogleAuthorizeUrl({
    ...input,
    scope: GOOGLE_ANALYTICS_OAUTH_SCOPES,
  });
}

/** Properties the connected Google account can read. */
export function parseGoogleAnalyticsAccountSummaries(
  body: unknown,
): GoogleAnalyticsProperty[] {
  const record = asRecord(body);
  const accounts = record?.accountSummaries;
  if (!Array.isArray(accounts)) return [];
  const properties: GoogleAnalyticsProperty[] = [];
  for (const account of accounts) {
    const row = asRecord(account);
    const accountDisplayName =
      typeof row?.displayName === "string" && row.displayName.trim()
        ? row.displayName.trim()
        : null;
    const summaries = row?.propertySummaries;
    if (!Array.isArray(summaries)) continue;
    for (const summary of summaries) {
      const propertyRow = asRecord(summary);
      const property =
        typeof propertyRow?.property === "string"
          ? propertyRow.property.trim()
          : "";
      if (!property) continue;
      const displayName =
        typeof propertyRow?.displayName === "string" &&
        propertyRow.displayName.trim()
          ? propertyRow.displayName.trim()
          : null;
      properties.push({
        property,
        displayName,
        accountDisplayName,
      });
    }
  }
  return properties;
}

export function googleAnalyticsReportPropertyPath(property: string): string {
  const trimmed = property.trim();
  if (trimmed.startsWith("properties/")) return trimmed;
  return `properties/${trimmed}`;
}

export class GoogleAnalyticsClient {
  constructor(private readonly accessToken: string) {}

  private async requestJson<T>(
    url: string,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    const response = await fetch(url, {
      method: init?.method ?? "GET",
      headers: {
        authorization: `Bearer ${this.accessToken}`,
        accept: "application/json",
        ...(init?.body ? { "content-type": "application/json" } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
    });
    if (!response.ok) {
      throw new GoogleAnalyticsApiError(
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

  async listProperties(): Promise<GoogleAnalyticsProperty[]> {
    const properties: GoogleAnalyticsProperty[] = [];
    let pageToken = "";
    for (let page = 0; page < ACCOUNT_SUMMARY_PAGE_LIMIT; page += 1) {
      const params = new URLSearchParams({
        pageSize: String(ACCOUNT_SUMMARY_PAGE_SIZE),
      });
      if (pageToken) params.set("pageToken", pageToken);
      const body = await this.requestJson<Record<string, unknown>>(
        `${GOOGLE_ANALYTICS_ADMIN_API_BASE}/accountSummaries?${params}`,
      );
      properties.push(...parseGoogleAnalyticsAccountSummaries(body));
      const next =
        typeof body.nextPageToken === "string" ? body.nextPageToken.trim() : "";
      if (!next) break;
      pageToken = next;
    }
    return properties;
  }

  /** Confirms the Data API can read a property. */
  async checkReportAccess(property: string): Promise<void> {
    await this.runReport(property, {
      dateRanges: [{ startDate: "yesterday", endDate: "yesterday" }],
      metrics: [{ name: "activeUsers" }],
      limit: 1,
    });
  }

  async runReport(
    property: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const path = googleAnalyticsReportPropertyPath(property);
    return this.requestJson(
      `${GOOGLE_ANALYTICS_DATA_API_BASE}/${path}:runReport`,
      { method: "POST", body },
    );
  }
}

function metricCount(value: unknown): number {
  const count = typeof value === "string" || typeof value === "number" ? Number(value) : 0;
  return Number.isFinite(count) ? Math.round(count) : 0;
}

function reportRows(body: unknown): Record<string, unknown>[] {
  const record = asRecord(body);
  if (!Array.isArray(record?.rows)) return [];
  return record.rows.flatMap((row) => {
    const parsed = asRecord(row);
    return parsed ? [parsed] : [];
  });
}

/** Unique users for a range with no date dimension. An empty report is zero. */
export function parseGoogleAnalyticsVisitorTotal(body: unknown): number {
  const row = reportRows(body)[0];
  const metrics = row?.metricValues;
  if (!Array.isArray(metrics)) return 0;
  return metricCount(asRecord(metrics[0])?.value);
}

export function formatGoogleAnalyticsDate(value: string): string | null {
  const trimmed = value.trim();
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  return null;
}

/** One dimension and active users. Google omits rows with no users. */
export function parseGoogleAnalyticsDimensionVisitors(
  body: unknown,
): Array<{ name: string; visitors: number }> {
  return reportRows(body).flatMap((row) => {
    const dimensions = row.dimensionValues;
    const metrics = row.metricValues;
    if (!Array.isArray(dimensions) || !Array.isArray(metrics)) return [];
    const raw = asRecord(dimensions[0])?.value;
    const name = typeof raw === "string" ? raw.trim() : "";
    if (!name) return [];
    return [{ name, visitors: metricCount(asRecord(metrics[0])?.value) }];
  });
}

export function isDirectAnalyticsSource(source: string): boolean {
  return source.trim().toLowerCase() === "(direct)";
}

/** sessionSource is "google", or a Google host such as google.com or google.nl. */
export function isGoogleAnalyticsSource(source: string): boolean {
  const value = source.trim().toLowerCase().replace(/^www\./, "");
  if (value === "google") return true;
  return /^(?:[a-z0-9-]+\.)*google\.[a-z]{2,}(?:\.[a-z]{2,})?$/.test(value);
}

const DEVICE_ORDER = ["desktop", "mobile", "tablet"] as const;

export function bucketGoogleAnalyticsDevices(
  rows: Array<{ name: string; visitors: number }>,
): Array<{ device: "desktop" | "mobile" | "tablet" | "other"; visitors: number }> {
  const totals = { desktop: 0, mobile: 0, tablet: 0, other: 0 };
  for (const row of rows) {
    const key = row.name.trim().toLowerCase();
    if (key === "desktop" || key === "mobile" || key === "tablet") {
      totals[key] += row.visitors;
    } else if (row.visitors > 0) {
      totals.other += row.visitors;
    }
  }
  const devices: Array<{
    device: "desktop" | "mobile" | "tablet" | "other";
    visitors: number;
  }> = DEVICE_ORDER.map((device) => ({ device, visitors: totals[device] }));
  if (totals.other > 0) devices.push({ device: "other", visitors: totals.other });
  return devices;
}

/** Date plus one dimension and active users. Google omits rows with no users. */
export function parseGoogleAnalyticsDatedDimensionVisitors(
  body: unknown,
): Array<{ date: string; name: string; visitors: number }> {
  return reportRows(body).flatMap((row) => {
    const dimensions = row.dimensionValues;
    const metrics = row.metricValues;
    if (!Array.isArray(dimensions) || !Array.isArray(metrics)) return [];
    const rawDate = asRecord(dimensions[0])?.value;
    const rawName = asRecord(dimensions[1])?.value;
    const date =
      typeof rawDate === "string" ? formatGoogleAnalyticsDate(rawDate) : null;
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!date || !name) return [];
    return [{ date, name, visitors: metricCount(asRecord(metrics[0])?.value) }];
  });
}

export type GoogleAnalyticsBreakdownDay = {
  date: string;
  visitors: number;
  direct: number;
  google: number;
  desktop: number;
  mobile: number;
  tablet: number;
  otherDevice: number;
};

function deviceBucket(
  name: string,
): "desktop" | "mobile" | "tablet" | "otherDevice" {
  const key = name.trim().toLowerCase();
  if (key === "desktop" || key === "mobile" || key === "tablet") return key;
  return "otherDevice";
}

/** Attach daily Direct, Google, and device visitors to the daily visitor rows. */
export function buildGoogleAnalyticsBreakdownDays(
  days: Array<{ date: string; visitors: number }>,
  sources: Array<{ date: string; name: string; visitors: number }>,
  devices: Array<{ date: string; name: string; visitors: number }>,
): GoogleAnalyticsBreakdownDay[] {
  const byDate = new Map<string, GoogleAnalyticsBreakdownDay>();
  const ensure = (date: string, visitors = 0) => {
    const existing = byDate.get(date);
    if (existing) return existing;
    const created: GoogleAnalyticsBreakdownDay = {
      date,
      visitors,
      direct: 0,
      google: 0,
      desktop: 0,
      mobile: 0,
      tablet: 0,
      otherDevice: 0,
    };
    byDate.set(date, created);
    return created;
  };
  for (const day of days) ensure(day.date, day.visitors).visitors = day.visitors;
  for (const row of sources) {
    const day = ensure(row.date);
    if (isDirectAnalyticsSource(row.name)) day.direct += row.visitors;
    else if (isGoogleAnalyticsSource(row.name)) day.google += row.visitors;
  }
  for (const row of devices) {
    const day = ensure(row.date);
    day[deviceBucket(row.name)] += row.visitors;
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Daily active users. Google omits days with no users. */
export function parseGoogleAnalyticsVisitorDays(
  body: unknown,
): Array<{ date: string; visitors: number }> {
  return reportRows(body).flatMap((row) => {
    const dimensions = row.dimensionValues;
    const metrics = row.metricValues;
    if (!Array.isArray(dimensions) || !Array.isArray(metrics)) return [];
    const raw = asRecord(dimensions[0])?.value;
    const date = typeof raw === "string" ? formatGoogleAnalyticsDate(raw) : null;
    if (!date) return [];
    return [{ date, visitors: metricCount(asRecord(metrics[0])?.value) }];
  });
}
