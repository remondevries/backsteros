/**
 * Per-project Google Analytics property for codebase websites.
 * Workspace OAuth tokens stay on the server. Clients only see the selected property.
 */
import { and, eq } from "drizzle-orm";

import { db } from "../db/index.js";
import { projectGoogleAnalytics } from "../db/schema.js";
import {
  GoogleAnalyticsApiError,
  GoogleAnalyticsClient,
  bucketGoogleAnalyticsDevices,
  buildGoogleAnalyticsBreakdownDays,
  isDirectAnalyticsSource,
  isGoogleAnalyticsSource,
  parseGoogleAnalyticsDatedDimensionVisitors,
  parseGoogleAnalyticsDimensionVisitors,
  parseGoogleAnalyticsVisitorDays,
  parseGoogleAnalyticsVisitorTotal,
  type GoogleAnalyticsProperty,
} from "../lib/google-analytics-client.js";
import {
  previousStatsWindow,
  type StatsWindow,
} from "../lib/stats-window.js";
import {
  getGoogleAnalyticsAccessToken,
  getGoogleAnalyticsSettings,
} from "./google-analytics-settings.js";

export type ProjectGoogleAnalyticsSettings = {
  configured: boolean;
  property: string | null;
  displayName: string | null;
  accountDisplayName: string | null;
  workspaceConnected: boolean;
  properties: GoogleAnalyticsProperty[] | null;
  propertiesError: string | null;
};

export type ProjectGoogleAnalyticsPatch = {
  property?: string | null;
};

export class ProjectGoogleAnalyticsError extends Error {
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
};

function trimOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed ? trimmed : null;
}

export function normalizeGoogleAnalyticsProperty(value: string): string {
  const trimmed = value.trim();
  const id = trimmed.startsWith("properties/")
    ? trimmed.slice("properties/".length)
    : trimmed;
  if (!/^\d{1,20}$/.test(id)) {
    throw new ProjectGoogleAnalyticsError(
      "Choose a Google Analytics property from the list.",
      400,
      "invalid_property",
    );
  }
  return `properties/${id}`;
}

function assertCodebase(project: ProjectRef) {
  if (project.type !== "codebase") {
    throw new ProjectGoogleAnalyticsError(
      "Google Analytics is only available on codebase projects.",
      400,
      "not_codebase",
    );
  }
}

async function readRow(workspaceId: string, projectId: string) {
  const [row] = await db
    .select()
    .from(projectGoogleAnalytics)
    .where(
      and(
        eq(projectGoogleAnalytics.workspaceId, workspaceId),
        eq(projectGoogleAnalytics.projectId, projectId),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function listWorkspaceProperties(
  workspaceId: string,
): Promise<{ properties: GoogleAnalyticsProperty[] | null; error: string | null }> {
  try {
    const accessToken = await getGoogleAnalyticsAccessToken(workspaceId);
    const client = new GoogleAnalyticsClient(accessToken);
    return { properties: await client.listProperties(), error: null };
  } catch (error) {
    return {
      properties: null,
      error:
        error instanceof GoogleAnalyticsApiError || error instanceof Error
          ? error.message
          : "Could not list Google Analytics properties.",
    };
  }
}

export async function getProjectGoogleAnalyticsSettings(
  workspaceId: string,
  project: ProjectRef,
  options?: { includeProperties?: boolean },
): Promise<ProjectGoogleAnalyticsSettings> {
  assertCodebase(project);
  const row = await readRow(workspaceId, project.id);
  const property = trimOrNull(row?.property);
  const workspace = await getGoogleAnalyticsSettings(workspaceId);
  let properties: GoogleAnalyticsProperty[] | null = null;
  let propertiesError: string | null = null;
  if (options?.includeProperties && workspace.connected) {
    const listed = await listWorkspaceProperties(workspaceId);
    properties = listed.properties;
    propertiesError = listed.error;
  }
  return {
    configured: Boolean(property),
    property,
    displayName: trimOrNull(row?.displayName),
    accountDisplayName: trimOrNull(row?.accountDisplayName),
    workspaceConnected: workspace.connected,
    properties,
    propertiesError,
  };
}

export async function updateProjectGoogleAnalyticsSettings(
  workspaceId: string,
  project: ProjectRef,
  patch: ProjectGoogleAnalyticsPatch,
): Promise<ProjectGoogleAnalyticsSettings> {
  assertCodebase(project);
  const existing = await readRow(workspaceId, project.id);

  if (patch.property === null || patch.property === "") {
    if (existing) {
      await db
        .delete(projectGoogleAnalytics)
        .where(
          and(
            eq(projectGoogleAnalytics.workspaceId, workspaceId),
            eq(projectGoogleAnalytics.projectId, project.id),
          ),
        );
    }
    return getProjectGoogleAnalyticsSettings(workspaceId, project);
  }

  if (patch.property === undefined) {
    return getProjectGoogleAnalyticsSettings(workspaceId, project);
  }

  const property = normalizeGoogleAnalyticsProperty(patch.property);
  const workspace = await getGoogleAnalyticsSettings(workspaceId);
  if (!workspace.connected) {
    throw new ProjectGoogleAnalyticsError(
      "Connect Google Analytics in Settings, then choose a property.",
      409,
      "google_analytics_not_connected",
    );
  }

  const listed = await listWorkspaceProperties(workspaceId);
  if (!listed.properties) {
    throw new ProjectGoogleAnalyticsError(
      listed.error ?? "Could not list Google Analytics properties.",
      502,
      "google_analytics_list_failed",
    );
  }
  const match = listed.properties.find((item) => item.property === property);
  if (!match) {
    throw new ProjectGoogleAnalyticsError(
      "That property is not available to the connected Google Analytics account.",
      400,
      "property_unavailable",
    );
  }

  try {
    const accessToken = await getGoogleAnalyticsAccessToken(workspaceId);
    await new GoogleAnalyticsClient(accessToken).checkReportAccess(property);
  } catch (error) {
    throw new ProjectGoogleAnalyticsError(
      error instanceof Error
        ? error.message
        : "Google Analytics did not accept that property.",
      502,
      "google_analytics_report_failed",
    );
  }

  const now = new Date();
  await db
    .insert(projectGoogleAnalytics)
    .values({
      projectId: project.id,
      workspaceId,
      property,
      displayName: match.displayName,
      accountDisplayName: match.accountDisplayName,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: projectGoogleAnalytics.projectId,
      set: {
        property,
        displayName: match.displayName,
        accountDisplayName: match.accountDisplayName,
        updatedAt: now,
      },
    });

  return getProjectGoogleAnalyticsSettings(workspaceId, project);
}

export type ProjectGoogleAnalyticsStats = {
  property: string;
  displayName: string | null;
  from: string;
  to: string;
  rangeDays: number;
  visitors: number;
  previousVisitors: number;
  days: Array<{
    date: string;
    visitors: number;
    direct: number;
    google: number;
    desktop: number;
    mobile: number;
    tablet: number;
    otherDevice: number;
  }>;
  previousDays: Array<{ date: string; visitors: number }>;
  directVisitors: number;
  googleVisitors: number;
  devices: Array<{
    device: "desktop" | "mobile" | "tablet" | "other";
    visitors: number;
  }>;
};

export async function getProjectGoogleAnalyticsStats(
  workspaceId: string,
  project: ProjectRef,
  window: StatsWindow,
): Promise<ProjectGoogleAnalyticsStats> {
  assertCodebase(project);
  const row = await readRow(workspaceId, project.id);
  const property = trimOrNull(row?.property);
  if (!property) {
    throw new ProjectGoogleAnalyticsError(
      "Choose a Google Analytics property on the codebase project.",
      409,
      "google_analytics_not_configured",
    );
  }

  let accessToken: string;
  try {
    accessToken = await getGoogleAnalyticsAccessToken(workspaceId);
  } catch (error) {
    throw new ProjectGoogleAnalyticsError(
      error instanceof Error ? error.message : "Google Analytics is not connected.",
      409,
      "google_analytics_not_connected",
    );
  }

  const client = new GoogleAnalyticsClient(accessToken);
  const current: [string, string] = [window.from, window.to];
  const previous = previousStatsWindow(window.from, window.to);
  const normalized = normalizeGoogleAnalyticsProperty(property);
  const total = (range: [string, string]) =>
    client.runReport(normalized, {
      dateRanges: [{ startDate: range[0], endDate: range[1] }],
      metrics: [{ name: "activeUsers" }],
    });
  const daily = (range: [string, string]) =>
    client.runReport(normalized, {
      dateRanges: [{ startDate: range[0], endDate: range[1] }],
      dimensions: [{ name: "date" }],
      metrics: [{ name: "activeUsers" }],
      orderBys: [{ dimension: { dimensionName: "date" } }],
      limit: window.rangeDays,
    });
  const byDimension = (dimension: string, limit: number) =>
    client.runReport(normalized, {
      dateRanges: [{ startDate: current[0], endDate: current[1] }],
      dimensions: [{ name: dimension }],
      metrics: [{ name: "activeUsers" }],
      limit,
    });
  const byDateAndDimension = (dimension: string, limit: number) =>
    client.runReport(normalized, {
      dateRanges: [{ startDate: current[0], endDate: current[1] }],
      dimensions: [{ name: "date" }, { name: dimension }],
      metrics: [{ name: "activeUsers" }],
      orderBys: [{ dimension: { dimensionName: "date" } }],
      limit,
    });

  try {
    const [
      currentTotal,
      previousTotal,
      currentDays,
      previousDays,
      sourceReport,
      deviceReport,
      dailySourceReport,
      dailyDeviceReport,
    ] = await Promise.all([
      total(current),
      total(previous),
      daily(current),
      daily(previous),
      byDimension("sessionSource", 1000),
      byDimension("deviceCategory", 20),
      byDateAndDimension("sessionSource", 20000),
      byDateAndDimension("deviceCategory", 5000),
    ]);
    const sources = parseGoogleAnalyticsDimensionVisitors(sourceReport);
    let directVisitors = 0;
    let googleVisitors = 0;
    for (const row of sources) {
      if (isDirectAnalyticsSource(row.name)) directVisitors += row.visitors;
      else if (isGoogleAnalyticsSource(row.name)) googleVisitors += row.visitors;
    }
    return {
      property: normalized,
      displayName: trimOrNull(row?.displayName),
      from: window.from,
      to: window.to,
      rangeDays: window.rangeDays,
      visitors: parseGoogleAnalyticsVisitorTotal(currentTotal),
      previousVisitors: parseGoogleAnalyticsVisitorTotal(previousTotal),
      days: buildGoogleAnalyticsBreakdownDays(
        parseGoogleAnalyticsVisitorDays(currentDays),
        parseGoogleAnalyticsDatedDimensionVisitors(dailySourceReport),
        parseGoogleAnalyticsDatedDimensionVisitors(dailyDeviceReport),
      ),
      previousDays: parseGoogleAnalyticsVisitorDays(previousDays),
      directVisitors,
      googleVisitors,
      devices: bucketGoogleAnalyticsDevices(
        parseGoogleAnalyticsDimensionVisitors(deviceReport),
      ),
    };
  } catch (error) {
    throw new ProjectGoogleAnalyticsError(
      error instanceof Error
        ? error.message
        : "Google Analytics did not return visitors.",
      502,
      "google_analytics_report_failed",
    );
  }
}

export async function testProjectGoogleAnalyticsConnection(
  workspaceId: string,
  project: ProjectRef,
): Promise<{ ok: boolean; error: string | null }> {
  try {
    assertCodebase(project);
    const row = await readRow(workspaceId, project.id);
    const property = trimOrNull(row?.property);
    if (!property) {
      throw new ProjectGoogleAnalyticsError(
        "Choose a Google Analytics property on the codebase project.",
        409,
        "google_analytics_not_configured",
      );
    }
    const accessToken = await getGoogleAnalyticsAccessToken(workspaceId);
    await new GoogleAnalyticsClient(accessToken).checkReportAccess(
      normalizeGoogleAnalyticsProperty(property),
    );
    return { ok: true, error: null };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "Google Analytics connection test failed.",
    };
  }
}
