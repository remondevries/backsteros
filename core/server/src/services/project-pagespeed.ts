/**
 * Google PageSpeed scores for a page of a codebase project: the one chosen on
 * the project, or else the home page of its health-check domain. Checked on
 * request for mobile and desktop and kept per day.
 */
import { and, desc, eq } from "drizzle-orm";

import { db } from "../db/index.js";
import { projectPagespeed, projectPagespeedChecks } from "../db/schema.js";
import {
  describePagespeedError,
  PAGESPEED_ENDPOINT,
  type GoogleErrorBody,
} from "./pagespeed-env.js";
import { getPagespeedApiKey } from "./pagespeed-settings.js";

export const PAGESPEED_DEVICES = ["mobile", "desktop"] as const;
export type PagespeedDevice = (typeof PAGESPEED_DEVICES)[number];

/** Scores are 0–100; null when Google could not score that category. */
export type PagespeedScores = {
  performance: number | null;
  accessibility: number | null;
  bestPractices: number | null;
  seo: number | null;
  /** Checks passed for AI agents; null when Google did not run them. */
  agenticBrowsing: { passed: number; total: number } | null;
};

/** A check the page failed. */
export type PagespeedIssue = NonNullable<
  (typeof projectPagespeedChecks.$inferSelect)["issues"]
>[number];

export type PagespeedCheck = PagespeedScores & {
  issues: PagespeedIssue[];
  checkedAt: string;
};

export type ProjectPagespeed = {
  /** False without a website address or a workspace PageSpeed key. */
  configured: boolean;
  /** Whether the workspace has a PageSpeed key. */
  hasKey: boolean;
  /** Page that is checked. */
  url: string | null;
  /** The page chosen on the project; null when the default is used. */
  customUrl: string | null;
  /** Home page of the health-check domain. */
  defaultUrl: string | null;
  mobile: PagespeedCheck | null;
  desktop: PagespeedCheck | null;
  /** A device has no scores yet, or its last check is over a day old. */
  stale: boolean;
  /** Set after a check in which a device failed. */
  error: string | null;
};

export class ProjectPagespeedError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409,
    readonly code: string,
  ) {
    super(message);
  }
}

type ProjectRef = { id: string; type: string; healthCheckDomain: string | null };

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
/** A run usually takes 10–40 seconds. */
const CHECK_TIMEOUT_MS = 75_000;

/** Home page of the project's website, or null when no usable domain is set. */
export function pagespeedUrl(domain: string | null): string | null {
  const host = (domain ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/\.$/, "");
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ? `https://${host}/` : null;
}

/** Page address typed by a person: https is assumed, path and query are kept. */
export function normalizePagespeedUrl(value: string): string {
  const text = value.trim();
  let parsed: URL | null = null;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    // Reported below.
  }
  if (
    !parsed ||
    text.length > 2000 ||
    !["https:", "http:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(parsed.hostname)
  ) {
    throw new ProjectPagespeedError(
      "Enter a public page address, for example https://example.com/shop.",
      400,
      "invalid_url",
    );
  }
  parsed.hash = "";
  return parsed.href;
}

async function pagespeedTarget(workspaceId: string, project: ProjectRef) {
  if (project.type !== "codebase") return { url: null, customUrl: null, defaultUrl: null };
  const [row] = await db
    .select({ url: projectPagespeed.url })
    .from(projectPagespeed)
    .where(
      and(
        eq(projectPagespeed.workspaceId, workspaceId),
        eq(projectPagespeed.projectId, project.id),
      ),
    )
    .limit(1);
  const customUrl = row?.url ?? null;
  const defaultUrl = pagespeedUrl(project.healthCheckDomain);
  return { url: customUrl ?? defaultUrl, customUrl, defaultUrl };
}

type Audit = {
  score?: number | null;
  scoreDisplayMode?: string;
  title?: string;
  description?: string;
  displayValue?: string;
  details?: { items?: unknown };
};

export type PagespeedBody = GoogleErrorBody & {
  lighthouseResult?: {
    categories?: Record<
      string,
      | {
          score?: number | null;
          auditRefs?: Array<{ id: string; weight?: number; group?: string }>;
        }
      | undefined
    >;
    audits?: Record<string, Audit | undefined>;
  };
};

const UNCOUNTED = new Set(["notApplicable", "informative", "manual"]);

/** Counted like Google's report: skip checks that do not apply; 0.9 is a pass. */
function agenticResult(body: PagespeedBody | null): PagespeedScores["agenticBrowsing"] {
  const result = body?.lighthouseResult;
  const audits = (result?.categories?.["agentic-browsing"]?.auditRefs ?? []).flatMap(
    ({ id }) => {
      const audit = result?.audits?.[id];
      return audit && !UNCOUNTED.has(audit.scoreDisplayMode ?? "") ? [audit] : [];
    },
  );
  if (audits.length === 0) return null;
  return {
    passed: audits.filter((audit) => (audit.score ?? 0) >= 0.9).length,
    total: audits.length,
  };
}

/** Google answers 0–1 per category. Null when it returned no scores at all. */
export function parsePagespeedScores(body: PagespeedBody | null): PagespeedScores | null {
  const categories = body?.lighthouseResult?.categories;
  const score = (key: string) => {
    const value = categories?.[key]?.score;
    return typeof value === "number" ? Math.round(value * 100) : null;
  };
  const scores = {
    performance: score("performance"),
    accessibility: score("accessibility"),
    bestPractices: score("best-practices"),
    seo: score("seo"),
    agenticBrowsing: agenticResult(body),
  };
  return Object.values(scores).some((value) => value !== null) ? scores : null;
}

const CATEGORIES = [
  ["performance", "performance"],
  ["accessibility", "accessibility"],
  ["best-practices", "bestPractices"],
  ["seo", "seo"],
  ["agentic-browsing", "agenticBrowsing"],
] as const;

/** Measurements (already in the score) and audits Google's own report hides. */
const SKIPPED_GROUPS = new Set(["metrics", "hidden"]);
const MAX_WHERE = 5;

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** Google writes Markdown: keep the sentences, and the last link as the help page. */
function plainExplanation(markdown: string): { explanation: string; helpUrl: string | null } {
  const links = [...markdown.matchAll(/\[[^\]]*\]\((https:\/\/[^)\s]+)\)/g)];
  return {
    explanation: clip(
      markdown
        .replace(/\s*\[Learn[^\]]*\]\([^)]*\)\.?/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replaceAll("`", "")
        .trim(),
      500,
    ),
    helpUrl: links.at(-1)?.[1] ?? null,
  };
}

/** The elements, files or messages an audit points at. Unknown shapes are skipped. */
function auditPlaces(items: unknown): string[] {
  const places = new Set<string>();
  const visit = (value: unknown, depth: number) => {
    if (places.size >= MAX_WHERE || depth > 4 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1);
      return;
    }
    const item = value as Record<string, unknown>;
    const place = [
      item.snippet,
      item.scriptUrl,
      item.url,
      item.description,
      item.message,
      item.issue,
    ].find(
      // Markdown here is general advice, not a place on the page.
      (entry): entry is string =>
        typeof entry === "string" && entry.trim() !== "" && !entry.includes("]("),
    );
    if (place) {
      places.add(clip(place.replace(/\s+/g, " ").trim(), 200));
      return;
    }
    for (const key of ["node", "source", "value", "items"]) visit(item[key], depth + 1);
  };
  visit(items, 0);
  return [...places];
}

/** Failed checks: those that lower a score first, heaviest first. */
export function parsePagespeedIssues(body: PagespeedBody | null): PagespeedIssue[] {
  const result = body?.lighthouseResult;
  const found = CATEGORIES.flatMap(([key, category]) =>
    (result?.categories?.[key]?.auditRefs ?? []).flatMap((ref) => {
      const audit = result?.audits?.[ref.id];
      if (!audit?.title || SKIPPED_GROUPS.has(ref.group ?? "")) return [];
      if (UNCOUNTED.has(audit.scoreDisplayMode ?? "")) return [];
      if (typeof audit.score !== "number" || audit.score >= 0.9) return [];
      const issue: PagespeedIssue = {
        id: ref.id,
        category,
        title: audit.title.replaceAll("`", "").replace(/\.$/, ""),
        severity: audit.score < 0.5 ? "high" : "medium",
        value: audit.displayValue?.trim() || null,
        ...plainExplanation(audit.description ?? ""),
        where: auditPlaces(audit.details?.items),
      };
      return [{ issue, weight: ref.weight ?? 0, score: audit.score }];
    }),
  );
  return found
    .sort((a, b) => b.weight - a.weight || a.score - b.score)
    .map(({ issue }) => issue);
}

/** Status of an error page Google was given instead of the site, e.g. `403`. */
function blockedStatus(body: PagespeedBody | null): string | null {
  const audit = body?.lighthouseResult?.audits?.["http-status-code"];
  return audit?.score === 0 ? audit.displayValue?.trim() || "error" : null;
}

type RunResult = { ok: true; scores: PagespeedScores; issues: PagespeedIssue[] } | { ok: false; error: string };

async function runPagespeed(
  apiKey: string,
  url: string,
  device: PagespeedDevice,
): Promise<RunResult> {
  const params = new URLSearchParams({ url, strategy: device, key: apiKey });
  for (const category of [
    "performance",
    "accessibility",
    "best-practices",
    "seo",
    "agentic-browsing",
  ]) {
    params.append("category", category);
  }
  try {
    const response = await fetch(`${PAGESPEED_ENDPOINT}?${params}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => null)) as PagespeedBody | null;
    if (!response.ok) {
      return { ok: false, error: describePagespeedError(response.status, body) };
    }
    // Bot protection can hand Google an error page; its scores are not the site's.
    const blocked = blockedStatus(body);
    if (blocked) {
      return {
        ok: false,
        error: `The website answered Google with an error page (${blocked}), so this check was not saved. This can be bot protection reacting to several checks in a row.`,
      };
    }
    const scores = parsePagespeedScores(body);
    return scores
      ? { ok: true, scores, issues: parsePagespeedIssues(body) }
      : { ok: false, error: "Google PageSpeed returned no scores for this page." };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.name === "TimeoutError"
          ? "Google PageSpeed did not answer in time. Try again."
          : "Could not reach Google PageSpeed. Try again.",
    };
  }
}

async function latestCheck(
  workspaceId: string,
  projectId: string,
  url: string,
  device: PagespeedDevice,
): Promise<PagespeedCheck | null> {
  const table = projectPagespeedChecks;
  const [row] = await db
    .select()
    .from(table)
    .where(
      and(
        eq(table.workspaceId, workspaceId),
        eq(table.projectId, projectId),
        eq(table.device, device),
        // Scores of a previous domain say nothing about this one.
        eq(table.url, url),
      ),
    )
    .orderBy(desc(table.day))
    .limit(1);
  if (!row) return null;
  return {
    performance: row.performance,
    accessibility: row.accessibility,
    bestPractices: row.bestPractices,
    seo: row.seo,
    agenticBrowsing:
      row.agenticPassed !== null && row.agenticTotal !== null
        ? { passed: row.agenticPassed, total: row.agenticTotal }
        : null,
    issues: row.issues ?? [],
    checkedAt: row.checkedAt.toISOString(),
  };
}

export async function getProjectPagespeed(
  workspaceId: string,
  project: ProjectRef,
  error: string | null = null,
): Promise<ProjectPagespeed> {
  const [target, apiKey] = await Promise.all([
    pagespeedTarget(workspaceId, project),
    getPagespeedApiKey(workspaceId),
  ]);
  const { url } = target;
  const hasKey = Boolean(apiKey);
  if (!url || !hasKey) {
    return {
      ...target,
      configured: false,
      hasKey,
      mobile: null,
      desktop: null,
      stale: false,
      error: null,
    };
  }
  const [mobile, desktop] = await Promise.all([
    latestCheck(workspaceId, project.id, url, "mobile"),
    latestCheck(workspaceId, project.id, url, "desktop"),
  ]);
  const stale = [mobile, desktop].some(
    (check) => !check || Date.now() - Date.parse(check.checkedAt) > STALE_AFTER_MS,
  );
  return { ...target, configured: true, hasKey, mobile, desktop, stale, error };
}

/** Choose the page to check. Null or empty goes back to the website's home page. */
export async function updateProjectPagespeed(
  workspaceId: string,
  project: ProjectRef,
  value: string | null,
): Promise<ProjectPagespeed> {
  if (project.type !== "codebase") {
    throw new ProjectPagespeedError(
      "PageSpeed is only available on codebase projects.",
      400,
      "not_codebase",
    );
  }
  const url = value?.trim() ? normalizePagespeedUrl(value) : null;
  const now = new Date();
  await db
    .insert(projectPagespeed)
    .values({ projectId: project.id, workspaceId, url, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: projectPagespeed.projectId,
      set: { url, updatedAt: now },
    });
  return getProjectPagespeed(workspaceId, project);
}

async function runCheck(
  workspaceId: string,
  project: ProjectRef,
  url: string | null,
): Promise<ProjectPagespeed> {
  if (!url) {
    throw new ProjectPagespeedError(
      "Set a website or PageSpeed address on this project first.",
      400,
      "no_website",
    );
  }
  const apiKey = await getPagespeedApiKey(workspaceId);
  if (!apiKey) {
    throw new ProjectPagespeedError(
      "Add a Google PageSpeed key in Settings first.",
      409,
      "not_configured",
    );
  }
  const errors = await Promise.all(
    PAGESPEED_DEVICES.map(async (device) => {
      const result = await runPagespeed(apiKey, url, device);
      if (!result.ok) return result.error;
      const checkedAt = new Date();
      const { agenticBrowsing, ...scores } = result.scores;
      const values = {
        ...scores,
        issues: result.issues,
        agenticPassed: agenticBrowsing?.passed ?? null,
        agenticTotal: agenticBrowsing?.total ?? null,
        url,
        checkedAt,
      };
      await db
        .insert(projectPagespeedChecks)
        .values({
          projectId: project.id,
          workspaceId,
          device,
          day: checkedAt.toISOString().slice(0, 10),
          ...values,
        })
        .onConflictDoUpdate({
          target: [
            projectPagespeedChecks.projectId,
            projectPagespeedChecks.device,
            projectPagespeedChecks.day,
          ],
          set: values,
        });
      return null;
    }),
  );
  return getProjectPagespeed(
    workspaceId,
    project,
    errors.find((error) => error !== null) ?? null,
  );
}

const running = new Map<string, Promise<ProjectPagespeed>>();

/** Check both devices now. Callers during a run share that run. */
export async function checkProjectPagespeed(
  workspaceId: string,
  project: ProjectRef,
): Promise<ProjectPagespeed> {
  const { url } = await pagespeedTarget(workspaceId, project);
  const key = `${workspaceId}:${project.id}:${url ?? ""}`;
  const active = running.get(key);
  if (active) return active;
  const run = runCheck(workspaceId, project, url).finally(() => running.delete(key));
  running.set(key, run);
  return run;
}
