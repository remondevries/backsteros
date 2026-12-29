/**
 * Google PageSpeed scores for a codebase project's website (its health-check
 * domain), checked on request for mobile and desktop and kept per day.
 */
import { and, desc, eq } from "drizzle-orm";

import { db } from "../db/index.js";
import { projectPagespeedChecks } from "../db/schema.js";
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
};

export type PagespeedCheck = PagespeedScores & { checkedAt: string };

export type ProjectPagespeed = {
  /** False without a website address or a workspace PageSpeed key. */
  configured: boolean;
  url: string | null;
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

type PagespeedBody = GoogleErrorBody & {
  lighthouseResult?: {
    categories?: Record<string, { score?: number | null } | undefined>;
  };
};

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
  };
  return Object.values(scores).some((value) => value !== null) ? scores : null;
}

type RunResult = { ok: true; scores: PagespeedScores } | { ok: false; error: string };

async function runPagespeed(
  apiKey: string,
  url: string,
  device: PagespeedDevice,
): Promise<RunResult> {
  const params = new URLSearchParams({ url, strategy: device, key: apiKey });
  for (const category of ["performance", "accessibility", "best-practices", "seo"]) {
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
    const scores = parsePagespeedScores(body);
    return scores
      ? { ok: true, scores }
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
    checkedAt: row.checkedAt.toISOString(),
  };
}

export async function getProjectPagespeed(
  workspaceId: string,
  project: ProjectRef,
  error: string | null = null,
): Promise<ProjectPagespeed> {
  const url = project.type === "codebase" ? pagespeedUrl(project.healthCheckDomain) : null;
  if (!url || !(await getPagespeedApiKey(workspaceId))) {
    return { configured: false, url, mobile: null, desktop: null, stale: false, error: null };
  }
  const [mobile, desktop] = await Promise.all([
    latestCheck(workspaceId, project.id, url, "mobile"),
    latestCheck(workspaceId, project.id, url, "desktop"),
  ]);
  const stale = [mobile, desktop].some(
    (check) => !check || Date.now() - Date.parse(check.checkedAt) > STALE_AFTER_MS,
  );
  return { configured: true, url, mobile, desktop, stale, error };
}

async function runCheck(
  workspaceId: string,
  project: ProjectRef,
): Promise<ProjectPagespeed> {
  const url = project.type === "codebase" ? pagespeedUrl(project.healthCheckDomain) : null;
  if (!url) {
    throw new ProjectPagespeedError(
      "Set a website address on this project first.",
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
      const values = { ...result.scores, url, checkedAt };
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
export function checkProjectPagespeed(
  workspaceId: string,
  project: ProjectRef,
): Promise<ProjectPagespeed> {
  const key = `${workspaceId}:${project.id}:${project.healthCheckDomain ?? ""}`;
  const active = running.get(key);
  if (active) return active;
  const run = runCheck(workspaceId, project).finally(() => running.delete(key));
  running.set(key, run);
  return run;
}
