/** Search Console performance for a codebase project. Tokens stay in core. */

import {
  GoogleSearchConsoleClient,
  type GoogleSearchAnalyticsRow,
} from "../lib/google-search-console-client.js";
import { searchConsoleProjectDomain } from "../lib/search-console-match.js";
import {
  previousStatsWindow,
  type StatsWindow,
} from "../lib/stats-window.js";
import { getGoogleSearchConsoleAccessToken } from "./google-search-console-settings.js";
import { resolveProjectSearchConsoleSiteUrl } from "./project-search-console.js";

export type SearchConsoleRangeDays = 7 | 28 | 90;

export type SearchConsoleDay = {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

export type SearchConsoleQueryRow = {
  query: string;
  clicks: number;
  impressions: number;
  position: number;
  /** Places gained against the previous period. Positive is better. */
  positionChange: number;
};

export type SearchConsolePageRow = {
  path: string;
  clicks: number;
  /** Click change against the previous period, in percent. */
  change: number;
};

export type ProjectSearchConsolePerformance = {
  siteUrl: string;
  rangeDays: number;
  startDate: string;
  endDate: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  previousClicks: number;
  previousImpressions: number;
  previousCtr: number;
  previousPosition: number;
  days: SearchConsoleDay[];
  previousDays: SearchConsoleDay[];
  queries: SearchConsoleQueryRow[];
  gainingPages: SearchConsolePageRow[];
  losingPages: SearchConsolePageRow[];
};

export class ProjectSearchConsoleError extends Error {
  status: 400 | 404 | 409 | 502;
  code: string;

  constructor(
    message: string,
    status: 400 | 404 | 409 | 502,
    code: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type ProjectRef = {
  id: string;
  type: string;
  name: string;
  healthCheckDomain: string | null;
};

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Same window as Plausible stats: the range ends yesterday UTC. */
export function searchConsoleRange(days: number, today = new Date()) {
  const end = new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()),
  );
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

function eachDate(start: string, end: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (cursor.getTime() <= last.getTime()) {
    dates.push(isoDate(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

function pagePath(value: string): string {
  try {
    const url = new URL(value);
    return `${url.pathname}${url.search}` || "/";
  } catch {
    return value.startsWith("/") ? value : `/${value}`;
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Top queries by clicks, with position change against the previous period. */
export function rankSearchConsoleQueries(
  current: GoogleSearchAnalyticsRow[],
  previous: GoogleSearchAnalyticsRow[],
  limit = 6,
): SearchConsoleQueryRow[] {
  const previousByQuery = new Map(
    previous.flatMap((row) => {
      const query = row.keys[0]?.trim();
      return query ? [[query, row] as const] : [];
    }),
  );
  return current
    .flatMap((row) => {
      const query = row.keys[0]?.trim();
      if (!query) return [];
      const prior = previousByQuery.get(query);
      return [
        {
          query,
          clicks: row.clicks,
          impressions: row.impressions,
          position: round1(row.position),
          positionChange: prior ? round1(prior.position - row.position) : 0,
        },
      ];
    })
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
    .slice(0, limit);
}

function pageChange(clicks: number, previousClicks: number): number {
  if (previousClicks > 0) return Math.round(((clicks - previousClicks) / previousClicks) * 100);
  return clicks > 0 ? 100 : 0;
}

/** Pages that gained or lost the most clicks against the previous period. */
export function rankSearchConsolePages(
  current: GoogleSearchAnalyticsRow[],
  previous: GoogleSearchAnalyticsRow[],
  limit = 3,
): { gainingPages: SearchConsolePageRow[]; losingPages: SearchConsolePageRow[] } {
  const previousByPath = new Map<string, number>();
  for (const row of previous) {
    const raw = row.keys[0]?.trim();
    if (!raw) continue;
    const path = pagePath(raw);
    previousByPath.set(path, (previousByPath.get(path) ?? 0) + row.clicks);
  }
  const currentByPath = new Map<string, number>();
  for (const row of current) {
    const raw = row.keys[0]?.trim();
    if (!raw) continue;
    const path = pagePath(raw);
    currentByPath.set(path, (currentByPath.get(path) ?? 0) + row.clicks);
  }
  // Google leaves out pages without impressions, so a page can be missing now.
  const paths = new Set([...currentByPath.keys(), ...previousByPath.keys()]);
  const rows = [...paths].map((path) => {
    const clicks = currentByPath.get(path) ?? 0;
    const before = previousByPath.get(path) ?? 0;
    return { path, clicks, change: pageChange(clicks, before), gained: clicks - before };
  });
  const row = ({ path, clicks, change }: (typeof rows)[number]) => ({ path, clicks, change });
  return {
    gainingPages: rows
      .filter((entry) => entry.gained > 0)
      .sort((a, b) => b.gained - a.gained || b.clicks - a.clicks)
      .slice(0, limit)
      .map(row),
    losingPages: rows
      .filter((entry) => entry.gained < 0)
      .sort((a, b) => a.gained - b.gained || b.clicks - a.clicks)
      .slice(0, limit)
      .map(row),
  };
}

function totals(rows: GoogleSearchAnalyticsRow[]) {
  const row = rows[0];
  return {
    clicks: row?.clicks ?? 0,
    impressions: row?.impressions ?? 0,
    ctr: row?.ctr ?? 0,
    position: row?.position ?? 0,
  };
}

export function fillSearchConsoleDays(
  start: string,
  end: string,
  rows: GoogleSearchAnalyticsRow[],
): SearchConsoleDay[] {
  const byDate = new Map(
    rows.flatMap((row) => {
      const date = row.keys[0]?.slice(0, 10);
      return date ? [[date, row] as const] : [];
    }),
  );
  return eachDate(start, end).map((date) => {
    const row = byDate.get(date);
    return {
      date,
      clicks: row?.clicks ?? 0,
      impressions: row?.impressions ?? 0,
      ctr: row?.ctr ?? 0,
      position: row?.position ?? 0,
    };
  });
}

export async function getProjectSearchConsolePerformance(
  workspaceId: string,
  project: ProjectRef,
  window: StatsWindow,
): Promise<ProjectSearchConsolePerformance> {
  if (project.type !== "codebase") {
    throw new ProjectSearchConsoleError(
      "Google Search Console is only available for codebase projects.",
      400,
      "not_codebase",
    );
  }
  let accessToken: string;
  try {
    accessToken = await getGoogleSearchConsoleAccessToken(workspaceId);
  } catch (error) {
    throw new ProjectSearchConsoleError(
      error instanceof Error
        ? error.message
        : "Google Search Console is not connected.",
      409,
      "search_console_not_connected",
    );
  }

  const client = new GoogleSearchConsoleClient(accessToken);
  let sites;
  try {
    sites = await client.listSites();
  } catch (error) {
    throw new ProjectSearchConsoleError(
      error instanceof Error
        ? error.message
        : "Google Search Console did not return properties.",
      502,
      "search_console_unavailable",
    );
  }
  const siteUrl = await resolveProjectSearchConsoleSiteUrl(
    workspaceId,
    project,
    sites,
  );
  if (!siteUrl) {
    const domain = searchConsoleProjectDomain(
      project.healthCheckDomain,
      project.name,
    );
    throw new ProjectSearchConsoleError(
      domain
        ? `No Search Console property matches ${domain}.`
        : "Choose a Search Console property on the codebase project.",
      409,
      "search_console_site_missing",
    );
  }
  const matched = { siteUrl };

  const previous = previousStatsWindow(window.from, window.to);
  try {
    const [
      current,
      previousTotalsRows,
      currentDays,
      previousDays,
      currentQueries,
      previousQueries,
      currentPages,
      previousPages,
    ] = await Promise.all([
        client.querySearchAnalytics(matched.siteUrl, {
          startDate: window.from,
          endDate: window.to,
        }),
        client.querySearchAnalytics(matched.siteUrl, {
          startDate: previous[0],
          endDate: previous[1],
        }),
        client.querySearchAnalytics(matched.siteUrl, {
          startDate: window.from,
          endDate: window.to,
          dimensions: ["date"],
        }),
        client.querySearchAnalytics(matched.siteUrl, {
          startDate: previous[0],
          endDate: previous[1],
          dimensions: ["date"],
        }),
        client.querySearchAnalytics(matched.siteUrl, {
          startDate: window.from,
          endDate: window.to,
          dimensions: ["query"],
        }),
        client.querySearchAnalytics(matched.siteUrl, {
          startDate: previous[0],
          endDate: previous[1],
          dimensions: ["query"],
        }),
        client.querySearchAnalytics(matched.siteUrl, {
          startDate: window.from,
          endDate: window.to,
          dimensions: ["page"],
        }),
        client.querySearchAnalytics(matched.siteUrl, {
          startDate: previous[0],
          endDate: previous[1],
          dimensions: ["page"],
        }),
      ]);
    const currentTotals = totals(current);
    const previousTotals = totals(previousTotalsRows);
    const pages = rankSearchConsolePages(currentPages, previousPages);
    return {
      siteUrl: matched.siteUrl,
      rangeDays: window.rangeDays,
      startDate: window.from,
      endDate: window.to,
      ...currentTotals,
      previousClicks: previousTotals.clicks,
      previousImpressions: previousTotals.impressions,
      previousCtr: previousTotals.ctr,
      previousPosition: previousTotals.position,
      days: fillSearchConsoleDays(window.from, window.to, currentDays),
      previousDays: fillSearchConsoleDays(
        previous[0],
        previous[1],
        previousDays,
      ),
      queries: rankSearchConsoleQueries(currentQueries, previousQueries),
      gainingPages: pages.gainingPages,
      losingPages: pages.losingPages,
    };
  } catch (error) {
    if (error instanceof ProjectSearchConsoleError) throw error;
    throw new ProjectSearchConsoleError(
      error instanceof Error
        ? error.message
        : "Google Search Console did not return search performance.",
      502,
      "search_console_unavailable",
    );
  }
}
