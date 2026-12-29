/**
 * Per-project Google Search Console property for codebase websites.
 * Workspace OAuth tokens stay on the server. Clients only see the selected property.
 */
import { and, eq } from "drizzle-orm";

import { db } from "../db/index.js";
import { projectSearchConsole } from "../db/schema.js";
import {
  GoogleSearchConsoleApiError,
  GoogleSearchConsoleClient,
  type GoogleSearchConsoleSite,
} from "../lib/google-search-console-client.js";
import {
  matchSearchConsoleSite,
  searchConsoleProjectDomain,
} from "../lib/search-console-match.js";
import {
  getGoogleSearchConsoleAccessToken,
  getGoogleSearchConsoleSettings,
} from "./google-search-console-settings.js";

export type ProjectSearchConsoleSettings = {
  configured: boolean;
  siteUrl: string | null;
  permissionLevel: string | null;
  suggestedSiteUrl: string | null;
  workspaceConnected: boolean;
  sites: GoogleSearchConsoleSite[] | null;
  sitesError: string | null;
};

export type ProjectSearchConsolePatch = {
  siteUrl?: string | null;
};

export class ProjectSearchConsoleSettingsError extends Error {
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
  name: string;
  healthCheckDomain: string | null;
};

function trimOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed ? trimmed : null;
}

export function normalizeSearchConsoleSiteUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500) {
    throw new ProjectSearchConsoleSettingsError(
      "Choose a Search Console property from the list.",
      400,
      "invalid_site",
    );
  }
  return trimmed;
}

function assertCodebase(project: ProjectRef) {
  if (project.type !== "codebase") {
    throw new ProjectSearchConsoleSettingsError(
      "Google Search Console is only available on codebase projects.",
      400,
      "not_codebase",
    );
  }
}

async function readRow(workspaceId: string, projectId: string) {
  const [row] = await db
    .select()
    .from(projectSearchConsole)
    .where(
      and(
        eq(projectSearchConsole.workspaceId, workspaceId),
        eq(projectSearchConsole.projectId, projectId),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function listWorkspaceSites(
  workspaceId: string,
): Promise<{ sites: GoogleSearchConsoleSite[] | null; error: string | null }> {
  try {
    const accessToken = await getGoogleSearchConsoleAccessToken(workspaceId);
    const client = new GoogleSearchConsoleClient(accessToken);
    return { sites: await client.listSites(), error: null };
  } catch (error) {
    return {
      sites: null,
      error:
        error instanceof GoogleSearchConsoleApiError || error instanceof Error
          ? error.message
          : "Could not list Search Console properties.",
    };
  }
}

function suggestedSite(
  project: ProjectRef,
  sites: GoogleSearchConsoleSite[] | null,
): string | null {
  if (!sites) return null;
  const domain = searchConsoleProjectDomain(
    project.healthCheckDomain,
    project.name,
  );
  if (!domain) return null;
  return matchSearchConsoleSite(sites, domain)?.siteUrl ?? null;
}

export async function getProjectSearchConsoleSettings(
  workspaceId: string,
  project: ProjectRef,
  options?: { includeSites?: boolean },
): Promise<ProjectSearchConsoleSettings> {
  assertCodebase(project);
  const row = await readRow(workspaceId, project.id);
  const siteUrl = trimOrNull(row?.siteUrl);
  const workspace = await getGoogleSearchConsoleSettings(workspaceId);
  let sites: GoogleSearchConsoleSite[] | null = null;
  let sitesError: string | null = null;
  if (options?.includeSites && workspace.connected) {
    const listed = await listWorkspaceSites(workspaceId);
    sites = listed.sites;
    sitesError = listed.error;
  }
  return {
    configured: Boolean(siteUrl),
    siteUrl,
    permissionLevel: trimOrNull(row?.permissionLevel),
    suggestedSiteUrl: suggestedSite(project, sites),
    workspaceConnected: workspace.connected,
    sites,
    sitesError,
  };
}

export async function updateProjectSearchConsoleSettings(
  workspaceId: string,
  project: ProjectRef,
  patch: ProjectSearchConsolePatch,
): Promise<ProjectSearchConsoleSettings> {
  assertCodebase(project);
  const existing = await readRow(workspaceId, project.id);

  if (patch.siteUrl === null || patch.siteUrl === "") {
    if (existing) {
      await db
        .delete(projectSearchConsole)
        .where(
          and(
            eq(projectSearchConsole.workspaceId, workspaceId),
            eq(projectSearchConsole.projectId, project.id),
          ),
        );
    }
    return getProjectSearchConsoleSettings(workspaceId, project);
  }

  if (patch.siteUrl === undefined) {
    return getProjectSearchConsoleSettings(workspaceId, project);
  }

  const siteUrl = normalizeSearchConsoleSiteUrl(patch.siteUrl);
  const workspace = await getGoogleSearchConsoleSettings(workspaceId);
  if (!workspace.connected) {
    throw new ProjectSearchConsoleSettingsError(
      "Connect Google Search Console in Settings, then choose a property.",
      409,
      "search_console_not_connected",
    );
  }

  const listed = await listWorkspaceSites(workspaceId);
  if (!listed.sites) {
    throw new ProjectSearchConsoleSettingsError(
      listed.error ?? "Could not list Search Console properties.",
      502,
      "search_console_list_failed",
    );
  }
  const match = listed.sites.find((item) => item.siteUrl === siteUrl);
  if (!match) {
    throw new ProjectSearchConsoleSettingsError(
      "That property is not available to the connected Search Console account.",
      400,
      "site_unavailable",
    );
  }

  const now = new Date();
  await db
    .insert(projectSearchConsole)
    .values({
      projectId: project.id,
      workspaceId,
      siteUrl: match.siteUrl,
      permissionLevel: match.permissionLevel,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: projectSearchConsole.projectId,
      set: {
        siteUrl: match.siteUrl,
        permissionLevel: match.permissionLevel,
        updatedAt: now,
      },
    });

  return getProjectSearchConsoleSettings(workspaceId, project);
}

/** Saved property when one exists. Otherwise the domain match, if the account can see it. */
export async function resolveProjectSearchConsoleSiteUrl(
  workspaceId: string,
  project: ProjectRef,
  sites: GoogleSearchConsoleSite[],
): Promise<string | null> {
  const row = await readRow(workspaceId, project.id);
  const saved = trimOrNull(row?.siteUrl);
  if (saved) {
    return sites.some((site) => site.siteUrl === saved) ? saved : null;
  }
  const domain = searchConsoleProjectDomain(
    project.healthCheckDomain,
    project.name,
  );
  if (!domain) return null;
  return matchSearchConsoleSite(sites, domain)?.siteUrl ?? null;
}
