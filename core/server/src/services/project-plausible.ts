/**
 * Per-project Plausible Stats connection for codebase websites.
 * The API key stays on the server. Clients only see whether it is set.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { and, eq } from "drizzle-orm";

import { db } from "../db/index.js";
import { projectPlausible } from "../db/schema.js";
import { previewSecret } from "../lib/secret-preview.js";
import {
  previousStatsWindow,
  type StatsWindow,
} from "../lib/stats-window.js";

export const DEFAULT_PLAUSIBLE_API_URL = "https://analytics.lemo-design.com";

export type ProjectPlausibleSettings = {
  configured: boolean;
  apiKeyPreview: string | null;
  apiUrl: string;
  siteId: string | null;
  /** Site id that queries will use, including the health-check domain fallback. */
  resolvedSiteId: string | null;
};

export type ProjectPlausiblePatch = {
  apiKey?: string | null;
  apiUrl?: string | null;
  siteId?: string | null;
};

export type ProjectPlausibleVisitorDay = {
  date: string;
  visitors: number;
};

export type ProjectPlausibleBreakdownDay = ProjectPlausibleVisitorDay & {
  direct: number;
  google: number;
  desktop: number;
  mobile: number;
  tablet: number;
  otherDevice: number;
};

export type ProjectPlausibleStats = {
  siteId: string;
  from: string;
  to: string;
  rangeDays: number;
  visitors: number;
  previousVisitors: number;
  days: Array<ProjectPlausibleVisitorDay | ProjectPlausibleBreakdownDay>;
  previousDays: Array<ProjectPlausibleVisitorDay>;
};

export class ProjectPlausibleError extends Error {
  status: 400 | 404 | 409 | 502;
  code: string;

  constructor(message: string, status: 400 | 404 | 409 | 502, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type ProjectRef = {
  id: string;
  type: string;
  healthCheckDomain: string | null;
};

function trimOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed ? trimmed : null;
}

export function normalizePlausibleSiteId(value: string): string {
  const site = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/\.$/, "");
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(site) || site.includes("..")) {
    throw new ProjectPlausibleError(
      "Enter the Plausible site id, usually the domain, for example no-besitas.com.",
      400,
      "invalid_site_id",
    );
  }
  return site;
}

export function normalizePlausibleApiUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new ProjectPlausibleError(
      "Enter a full Plausible URL, for example https://analytics.lemo-design.com.",
      400,
      "invalid_api_url",
    );
  }
  if (parsed.protocol !== "https:") {
    throw new ProjectPlausibleError(
      "The Plausible URL must use https.",
      400,
      "invalid_api_url",
    );
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ProjectPlausibleError(
      "The Plausible URL must be an origin only, without a path, query, or credentials.",
      400,
      "invalid_api_url",
    );
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new ProjectPlausibleError(
      "The Plausible URL must be an origin only, without a path.",
      400,
      "invalid_api_url",
    );
  }
  return parsed.origin;
}

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const lower = address.toLowerCase();
  return (
    lower === "::1" ||
    lower === "::" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80:")
  );
}

export async function assertPublicPlausibleHost(apiUrl: string): Promise<void> {
  const host = new URL(apiUrl).hostname;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new ProjectPlausibleError(
      "The Plausible URL must be a public https host.",
      400,
      "invalid_api_url",
    );
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) {
      throw new ProjectPlausibleError(
        "The Plausible URL must be a public https host.",
        400,
        "invalid_api_url",
      );
    }
    return;
  }
  const records = await lookup(host, { all: true });
  if (records.length === 0 || records.some((record) => isPrivateAddress(record.address))) {
    throw new ProjectPlausibleError(
      "The Plausible URL must resolve to a public address.",
      400,
      "invalid_api_url",
    );
  }
}

function assertCodebase(project: ProjectRef) {
  if (project.type !== "codebase") {
    throw new ProjectPlausibleError(
      "Plausible is only available on codebase projects.",
      400,
      "not_codebase",
    );
  }
}

async function readRow(workspaceId: string, projectId: string) {
  const [row] = await db
    .select()
    .from(projectPlausible)
    .where(
      and(
        eq(projectPlausible.workspaceId, workspaceId),
        eq(projectPlausible.projectId, projectId),
      ),
    )
    .limit(1);
  return row ?? null;
}

function resolvedSiteId(
  project: ProjectRef,
  storedSiteId: string | null,
): string | null {
  const candidate = storedSiteId ?? trimOrNull(project.healthCheckDomain);
  if (!candidate) return null;
  try {
    return normalizePlausibleSiteId(candidate);
  } catch {
    return null;
  }
}

export async function getProjectPlausibleSettings(
  workspaceId: string,
  project: ProjectRef,
): Promise<ProjectPlausibleSettings> {
  assertCodebase(project);
  const row = await readRow(workspaceId, project.id);
  const apiKey = trimOrNull(row?.apiKey);
  const siteId = trimOrNull(row?.siteId);
  return {
    configured: Boolean(apiKey),
    apiKeyPreview: apiKey ? previewSecret(apiKey) : null,
    apiUrl: trimOrNull(row?.apiUrl) ?? DEFAULT_PLAUSIBLE_API_URL,
    siteId,
    resolvedSiteId: resolvedSiteId(project, siteId),
  };
}

export async function updateProjectPlausibleSettings(
  workspaceId: string,
  project: ProjectRef,
  patch: ProjectPlausiblePatch,
): Promise<ProjectPlausibleSettings> {
  assertCodebase(project);
  const existing = await readRow(workspaceId, project.id);
  const nextKey =
    patch.apiKey === undefined ? trimOrNull(existing?.apiKey) : trimOrNull(patch.apiKey);
  const nextUrl =
    patch.apiUrl === undefined
      ? trimOrNull(existing?.apiUrl)
      : patch.apiUrl == null || patch.apiUrl.trim() === ""
        ? null
        : normalizePlausibleApiUrl(patch.apiUrl);
  const nextSite =
    patch.siteId === undefined
      ? trimOrNull(existing?.siteId)
      : patch.siteId == null || patch.siteId.trim() === ""
        ? null
        : normalizePlausibleSiteId(patch.siteId);

  if (nextUrl) await assertPublicPlausibleHost(nextUrl);

  if (!nextKey && !nextUrl && !nextSite) {
    if (existing) {
      await db
        .delete(projectPlausible)
        .where(
          and(
            eq(projectPlausible.workspaceId, workspaceId),
            eq(projectPlausible.projectId, project.id),
          ),
        );
    }
    return getProjectPlausibleSettings(workspaceId, project);
  }

  const now = new Date();
  await db
    .insert(projectPlausible)
    .values({
      projectId: project.id,
      workspaceId,
      apiUrl: nextUrl,
      siteId: nextSite,
      apiKey: nextKey,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: projectPlausible.projectId,
      set: {
        apiUrl: nextUrl,
        siteId: nextSite,
        apiKey: nextKey,
        updatedAt: now,
      },
    });

  return getProjectPlausibleSettings(workspaceId, project);
}

type QueryResponse = {
  results?: Array<{ metrics?: Array<number | null>; dimensions?: Array<string | null> }>;
  error?: string;
};

async function plausibleQuery(
  apiUrl: string,
  apiKey: string,
  body: Record<string, unknown>,
): Promise<QueryResponse> {
  await assertPublicPlausibleHost(apiUrl);
  const response = await fetch(`${apiUrl}/api/v2/query`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let json: QueryResponse = {};
  try {
    json = text ? (JSON.parse(text) as QueryResponse) : {};
  } catch {
    throw new ProjectPlausibleError(
      `Plausible did not return JSON (${response.status}).`,
      502,
      "plausible_bad_response",
    );
  }
  if (!response.ok) {
    throw new ProjectPlausibleError(
      trimOrNull(json.error) ?? `Plausible request failed (${response.status}).`,
      response.status === 401 || response.status === 403 ? 400 : 502,
      "plausible_error",
    );
  }
  return json;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function rangeEndingYesterday(days: number, today = new Date()) {
  const end = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  end.setUTCDate(end.getUTCDate() - 1);
  const start = new Date(end);
  start.setUTCDate(end.getUTCDate() - (days - 1));
  const previousEnd = new Date(start);
  previousEnd.setUTCDate(start.getUTCDate() - 1);
  const previousStart = new Date(previousEnd);
  previousStart.setUTCDate(previousEnd.getUTCDate() - (days - 1));
  return {
    current: [isoDate(start), isoDate(end)] as [string, string],
    previous: [isoDate(previousStart), isoDate(previousEnd)] as [string, string],
  };
}

function dayRows(
  response: QueryResponse,
): Array<{ date: string; visitors: number }> {
  return (response.results ?? []).flatMap((row) => {
    const date = row.dimensions?.[0];
    if (!date) return [];
    return [{ date, visitors: Math.round(row.metrics?.[0] ?? 0) }];
  });
}

const PLAUSIBLE_PAGE = 10_000;
const PLAUSIBLE_MAX_PAGES = 20;

/** Plausible labels direct visits "Direct / None". Older responses use "(direct)". */
export function isDirectPlausibleSource(source: string): boolean {
  const value = source.trim().toLowerCase();
  return (
    value === "" ||
    value === "(direct)" ||
    value === "direct" ||
    value === "direct / none"
  );
}

/** Plausible source is "Google", or a Google host such as google.com. */
export function isGooglePlausibleSource(source: string): boolean {
  const value = source.trim().toLowerCase().replace(/^www\./, "");
  if (value === "google") return true;
  return /^(?:[a-z0-9-]+\.)*google\.[a-z]{2,}(?:\.[a-z]{2,})?$/.test(value);
}

function plausibleDeviceBucket(
  name: string,
): "desktop" | "mobile" | "tablet" | "otherDevice" {
  const key = name.trim().toLowerCase();
  if (key === "desktop" || key === "laptop") return "desktop";
  if (key === "mobile" || key === "tablet") return key;
  return "otherDevice";
}

function datedDimensionRows(
  response: QueryResponse,
): Array<{ date: string; name: string; visitors: number }> {
  return (response.results ?? []).flatMap((row) => {
    const rawDate = row.dimensions?.[0];
    const date = typeof rawDate === "string" ? rawDate.slice(0, 10) : "";
    if (!date) return [];
    const rawName = row.dimensions?.[1];
    const name = typeof rawName === "string" ? rawName.trim() : "";
    return [{ date, name, visitors: Math.round(row.metrics?.[0] ?? 0) }];
  });
}

/** Attach daily Direct, Google, and device visitors to the daily visitor rows. */
export function buildPlausibleBreakdownDays(
  days: Array<{ date: string; visitors: number }>,
  sources: Array<{ date: string; name: string; visitors: number }>,
  devices: Array<{ date: string; name: string; visitors: number }>,
): ProjectPlausibleBreakdownDay[] {
  const byDate = new Map<string, ProjectPlausibleBreakdownDay>();
  const ensure = (date: string, visitors = 0) => {
    const existing = byDate.get(date);
    if (existing) return existing;
    const created: ProjectPlausibleBreakdownDay = {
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
  for (const day of days) {
    ensure(day.date.slice(0, 10), day.visitors).visitors = day.visitors;
  }
  for (const row of sources) {
    const day = ensure(row.date.slice(0, 10));
    if (isDirectPlausibleSource(row.name)) day.direct += row.visitors;
    else if (isGooglePlausibleSource(row.name)) day.google += row.visitors;
  }
  for (const row of devices) {
    const day = ensure(row.date.slice(0, 10));
    day[plausibleDeviceBucket(row.name)] += row.visitors;
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function plausibleQueryAll(
  apiUrl: string,
  apiKey: string,
  body: Record<string, unknown>,
): Promise<QueryResponse> {
  const results: NonNullable<QueryResponse["results"]> = [];
  for (let page = 0; page < PLAUSIBLE_MAX_PAGES; page += 1) {
    const response = await plausibleQuery(apiUrl, apiKey, {
      ...body,
      pagination: { limit: PLAUSIBLE_PAGE, offset: page * PLAUSIBLE_PAGE },
    });
    const rows = response.results ?? [];
    results.push(...rows);
    if (rows.length < PLAUSIBLE_PAGE) break;
  }
  return { results };
}

async function loadConnection(workspaceId: string, project: ProjectRef) {
  assertCodebase(project);
  const row = await readRow(workspaceId, project.id);
  const apiKey = trimOrNull(row?.apiKey);
  const siteId = resolvedSiteId(project, trimOrNull(row?.siteId));
  const apiUrl = trimOrNull(row?.apiUrl) ?? DEFAULT_PLAUSIBLE_API_URL;
  if (!apiKey || !siteId) {
    throw new ProjectPlausibleError(
      "Paste a Plausible Stats API key on the codebase project, and set a site id or health-check domain.",
      409,
      "plausible_not_configured",
    );
  }
  return { apiKey, siteId, apiUrl: normalizePlausibleApiUrl(apiUrl) };
}

export async function testProjectPlausibleConnection(
  workspaceId: string,
  project: ProjectRef,
): Promise<{ ok: boolean; error: string | null }> {
  try {
    const connection = await loadConnection(workspaceId, project);
    const range = rangeEndingYesterday(7);
    await plausibleQuery(connection.apiUrl, connection.apiKey, {
      site_id: connection.siteId,
      metrics: ["visitors"],
      date_range: range.current,
    });
    return { ok: true, error: null };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Plausible connection test failed.",
    };
  }
}

export async function getProjectPlausibleStats(
  workspaceId: string,
  project: ProjectRef,
  window: StatsWindow,
  options?: { organicSearch?: boolean },
): Promise<ProjectPlausibleStats> {
  const connection = await loadConnection(workspaceId, project);
  const range = {
    current: [window.from, window.to] as [string, string],
    previous: previousStatsWindow(window.from, window.to),
  };
  const filters = options?.organicSearch
    ? [["is", "visit:channel", ["Organic Search"]]]
    : undefined;
  const query = (dateRange: [string, string], dimensions?: string[]) =>
    plausibleQuery(connection.apiUrl, connection.apiKey, {
      site_id: connection.siteId,
      metrics: ["visitors"],
      date_range: dateRange,
      ...(dimensions ? { dimensions } : {}),
      ...(filters ? { filters } : {}),
    });
  const breakdownQuery = (dimension: string) =>
    plausibleQueryAll(connection.apiUrl, connection.apiKey, {
      site_id: connection.siteId,
      metrics: ["visitors"],
      date_range: range.current,
      dimensions: ["time:day", dimension],
      ...(filters ? { filters } : {}),
    });

  const [current, previous, currentDays, previousDays, sourceDays, deviceDays] =
    await Promise.all([
      query(range.current),
      query(range.previous),
      query(range.current, ["time:day"]),
      query(range.previous, ["time:day"]),
      options?.organicSearch ? Promise.resolve(null) : breakdownQuery("visit:source"),
      options?.organicSearch ? Promise.resolve(null) : breakdownQuery("visit:device"),
    ]);

  const days = dayRows(currentDays);
  return {
    siteId: connection.siteId,
    from: window.from,
    to: window.to,
    rangeDays: window.rangeDays,
    visitors: Math.round(current.results?.[0]?.metrics?.[0] ?? 0),
    previousVisitors: Math.round(previous.results?.[0]?.metrics?.[0] ?? 0),
    days:
      sourceDays && deviceDays
        ? buildPlausibleBreakdownDays(
            days,
            datedDimensionRows(sourceDays),
            datedDimensionRows(deviceDays),
          )
        : days,
    previousDays: dayRows(previousDays),
  };
}
