/**
 * File Storage projects: set up an R2 bucket served on a hostname in one of
 * the workspace's Cloudflare zones, then report its state and usage.
 *
 * Setup is check → complete. `checkProjectStorageSetup` never changes
 * anything; `completeProjectStorageSetup` re-runs the checks, creates the
 * bucket (or reuses an unlinked one), attaches the custom domain and stores
 * the link in `project_storage`.
 */
import { and, eq } from "drizzle-orm";

import { db } from "../db/index.js";
import { projectStorage } from "../db/schema.js";
import { CloudflareApiError, CloudflareClient, type CloudflareZone } from "../lib/cloudflare-client.js";
import {
  CloudflareR2Client,
  R2_LOCATIONS,
  type R2Bucket,
  type R2CustomDomainStatus,
  type R2Location,
} from "../lib/cloudflare-r2.js";
import {
  buildStorageHostname,
  isValidBucketName,
  normalizeStorageSubdomain,
  STORAGE_USAGE_WINDOW_DAYS,
  suggestBucketName,
  summarizeUsage,
  type StorageUsageSummary,
} from "../lib/project-storage-rules.js";
import { getWorkspaceOrEnvCloudflareToken } from "./cloudflare-settings.js";
import { patchProject } from "./cloudflare-zones-sync.js";
import * as taskProjectService from "./tasks-projects.js";

export type ProjectStorageRow = typeof projectStorage.$inferSelect;

export type StorageZone = {
  id: string;
  name: string;
  status: string | null;
  accountId: string | null;
  accountName: string | null;
};

export type StorageSetupInput = {
  zoneId: string;
  /** Label(s) before the zone, e.g. `files`; empty for the zone apex. */
  subdomain: string;
  bucket: string;
  location: R2Location | null;
};

export type StorageCheckStatus = "ok" | "warning" | "error";

export type StorageCheck = {
  id: "token" | "zone" | "hostname" | "r2" | "bucket" | "analytics" | "project";
  status: StorageCheckStatus;
  label: string;
  detail: string;
};

export type StorageSetupPlan = {
  ready: boolean;
  checks: StorageCheck[];
  hostname: string | null;
  publicUrl: string | null;
  zone: StorageZone | null;
  bucket: string;
  /** True when the bucket already exists and will be reused, not created. */
  bucketExists: boolean;
  location: R2Location | null;
};

export type ProjectStorageOverview = {
  storage: ProjectStorageRow;
  publicUrl: string;
  dashboardUrl: string;
  bucket: R2Bucket | null;
  domain: R2CustomDomainStatus | null;
  /** Bucket/domain lookups failed (token, permissions, network). */
  liveError: string | null;
  usage: StorageUsageSummary | null;
  /** Usage could not be read (usually Account Analytics: Read missing). */
  usageError: string | null;
};



function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Cloudflare request failed";
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function requireToken(workspaceId: string): Promise<string> {
  const token = await getWorkspaceOrEnvCloudflareToken(workspaceId);
  if (!token) {
    throw new CloudflareApiError(
      400,
      "cloudflare_token_missing",
      "Cloudflare API token is not configured. Paste a token in Settings → Integrations → Cloudflare.",
    );
  }
  return token;
}

function toStorageZone(zone: CloudflareZone): StorageZone {
  return {
    id: zone.id,
    name: zone.name,
    status: zone.status,
    accountId: zone.accountId ?? null,
    accountName: zone.accountName ?? null,
  };
}

/** Zones the workspace token can see, for the hostname step. */
export async function listStorageZones(workspaceId: string): Promise<StorageZone[]> {
  const token = await requireToken(workspaceId);
  const zones = await new CloudflareClient({ apiToken: token }).listZones();
  return zones
    .map(toStorageZone)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function getProjectStorageRow(
  workspaceId: string,
  projectId: string,
): Promise<ProjectStorageRow | null> {
  const [row] = await db
    .select()
    .from(projectStorage)
    .where(and(eq(projectStorage.workspaceId, workspaceId), eq(projectStorage.projectId, projectId)))
    .limit(1);
  return row ?? null;
}

/** Defaults for the setup form: a bucket name from the project. */
export async function getProjectStorageDefaults(
  workspaceId: string,
  projectId: string,
): Promise<{ bucket: string; locations: readonly R2Location[] }> {
  const project = await taskProjectService.getProjectById(workspaceId, projectId);
  if (!project) throw new CloudflareApiError(404, "not_found", "Project not found");
  return { bucket: suggestBucketName(project.name), locations: R2_LOCATIONS };
}

/** Every check the setup needs, without changing anything. */
export async function checkProjectStorageSetup(
  workspaceId: string,
  projectId: string,
  input: StorageSetupInput,
): Promise<StorageSetupPlan> {
  const checks: StorageCheck[] = [];
  const bucket = input.bucket.trim().toLowerCase();
  const location = input.location && R2_LOCATIONS.includes(input.location) ? input.location : null;
  const plan: StorageSetupPlan = {
    ready: false,
    checks,
    hostname: null,
    publicUrl: null,
    zone: null,
    bucket,
    bucketExists: false,
    location,
  };

  const project = await taskProjectService.getProjectById(workspaceId, projectId);
  if (!project) throw new CloudflareApiError(404, "not_found", "Project not found");
  const existing = await getProjectStorageRow(workspaceId, projectId);
  checks.push(
    existing
      ? { id: "project", status: "error", label: "Project", detail: `Already set up on ${existing.hostname}.` }
      : project.type !== "it_service"
        ? { id: "project", status: "error", label: "Project", detail: "Only IT Service projects can have File Storage." }
        : { id: "project", status: "ok", label: "Project", detail: `${project.name} is an IT Service project.` },
  );

  const token = await getWorkspaceOrEnvCloudflareToken(workspaceId);
  if (!token) {
    checks.push({
      id: "token",
      status: "error",
      label: "Cloudflare",
      detail: "No Cloudflare API token. Add one in Settings → Integrations → Cloudflare.",
    });
    return plan;
  }
  checks.push({ id: "token", status: "ok", label: "Cloudflare", detail: "API token configured." });

  // Zone and hostname.
  let zones: CloudflareZone[];
  try {
    zones = await new CloudflareClient({ apiToken: token }).listZones();
  } catch (error) {
    checks.push({ id: "zone", status: "error", label: "Domain", detail: errorMessage(error) });
    return plan;
  }
  const zone = zones.find((entry) => entry.id === input.zoneId.trim());
  if (!zone) {
    checks.push({ id: "zone", status: "error", label: "Domain", detail: "Choose a domain on your Cloudflare account." });
    return plan;
  }
  plan.zone = toStorageZone(zone);
  if (!zone.accountId) {
    checks.push({ id: "zone", status: "error", label: "Domain", detail: "Cloudflare did not return the zone's account." });
    return plan;
  }
  checks.push(
    zone.status === "active"
      ? { id: "zone", status: "ok", label: "Domain", detail: `${zone.name} is active on Cloudflare.` }
      : {
          id: "zone",
          status: "warning",
          label: "Domain",
          detail: `${zone.name} is ${zone.status ?? "not active"}; the hostname works once the zone is active.`,
        },
  );

  const subdomain = normalizeStorageSubdomain(input.subdomain);
  if (subdomain === null) {
    checks.push({
      id: "hostname",
      status: "error",
      label: "Hostname",
      detail: "Use letters, digits and hyphens, e.g. files or assets.",
    });
  } else {
    const hostname = buildStorageHostname(subdomain, zone.name);
    plan.hostname = hostname;
    plan.publicUrl = `https://${hostname}`;
    try {
      const records = await new CloudflareClient({ apiToken: token }).listDnsRecords(zone.id);
      const taken = records.find((record) => record.name.toLowerCase() === hostname);
      checks.push(
        taken
          ? {
              id: "hostname",
              status: "error",
              label: "Hostname",
              detail: `${hostname} already has a ${taken.type} record. Pick another subdomain.`,
            }
          : { id: "hostname", status: "ok", label: "Hostname", detail: `${hostname} is free.` },
      );
    } catch (error) {
      checks.push({ id: "hostname", status: "error", label: "Hostname", detail: errorMessage(error) });
    }
  }

  // R2 access and bucket.
  const r2 = new CloudflareR2Client({ apiToken: token });
  let buckets: R2Bucket[] = [];
  try {
    buckets = await r2.listBuckets(zone.accountId);
    checks.push({ id: "r2", status: "ok", label: "R2 access", detail: "The token can manage R2 buckets." });
  } catch (error) {
    const denied = error instanceof CloudflareApiError && (error.status === 401 || error.status === 403);
    checks.push({
      id: "r2",
      status: "error",
      label: "R2 access",
      detail: denied
        ? "The token cannot manage R2. Add Account › Workers R2 Storage: Edit to it in Cloudflare."
        : errorMessage(error),
    });
  }

  if (!isValidBucketName(bucket)) {
    checks.push({
      id: "bucket",
      status: "error",
      label: "Bucket",
      detail: "3–63 lowercase letters, digits and hyphens, starting and ending with a letter or digit.",
    });
  } else {
    const linked = await db
      .select({ projectId: projectStorage.projectId })
      .from(projectStorage)
      .where(and(eq(projectStorage.accountId, zone.accountId), eq(projectStorage.bucket, bucket)))
      .limit(1);
    plan.bucketExists = buckets.some((entry) => entry.name === bucket);
    checks.push(
      linked.length > 0
        ? { id: "bucket", status: "error", label: "Bucket", detail: `${bucket} already belongs to another project.` }
        : plan.bucketExists
          ? { id: "bucket", status: "warning", label: "Bucket", detail: `${bucket} already exists and will be reused.` }
          : { id: "bucket", status: "ok", label: "Bucket", detail: `${bucket} will be created.` },
    );
  }

  // Analytics is optional: the panel works without the usage chart.
  try {
    const today = isoDate(new Date());
    await r2.getUsage(zone.accountId, bucket || "probe", today, today);
    checks.push({ id: "analytics", status: "ok", label: "Usage", detail: "Storage usage can be read." });
  } catch {
    checks.push({
      id: "analytics",
      status: "warning",
      label: "Usage",
      detail: "Usage charts need Account › Account Analytics: Read on the token. Setup works without it.",
    });
  }

  plan.ready = checks.every((check) => check.status !== "error");
  return plan;
}

export class StorageSetupBlockedError extends Error {
  readonly plan: StorageSetupPlan;
  constructor(plan: StorageSetupPlan) {
    super("Storage setup is not ready");
    this.name = "StorageSetupBlockedError";
    this.plan = plan;
  }
}

/** Create (or reuse) the bucket, attach the hostname and link it to the project. */
export async function completeProjectStorageSetup(
  workspaceId: string,
  projectId: string,
  input: StorageSetupInput,
): Promise<ProjectStorageRow> {
  const plan = await checkProjectStorageSetup(workspaceId, projectId, input);
  if (!plan.ready || !plan.zone?.accountId || !plan.hostname) {
    throw new StorageSetupBlockedError(plan);
  }
  const token = await requireToken(workspaceId);
  const r2 = new CloudflareR2Client({ apiToken: token });
  const accountId = plan.zone.accountId;

  const bucket = plan.bucketExists
    ? await r2.getBucket(accountId, plan.bucket)
    : await r2.createBucket(accountId, plan.bucket, plan.location);

  const domain = await r2.getCustomDomain(accountId, plan.bucket, plan.hostname);
  if (!domain) {
    await r2.attachCustomDomain(accountId, plan.bucket, plan.hostname, plan.zone.id);
  }

  const [row] = await db
    .insert(projectStorage)
    .values({
      projectId,
      workspaceId,
      provider: "r2",
      accountId,
      bucket: plan.bucket,
      location: bucket?.location ?? plan.location,
      hostname: plan.hostname,
      zoneId: plan.zone.id,
      zoneName: plan.zone.name,
    })
    .returning();
  if (!row) throw new CloudflareApiError(500, "storage_save_failed", "Could not save the storage setup");

  const project = await taskProjectService.getProjectById(workspaceId, projectId);
  if (project && project.service !== "file_storage") {
    await patchProject(workspaceId, projectId, { service: "file_storage" });
  }
  return row;
}

/** Set or clear the client's quota (bytes) for the usage meter. */
export async function updateProjectStorageQuota(
  workspaceId: string,
  projectId: string,
  quotaBytes: number | null,
): Promise<ProjectStorageRow | null> {
  const [row] = await db
    .update(projectStorage)
    .set({ quotaBytes, updatedAt: new Date() })
    .where(and(eq(projectStorage.workspaceId, workspaceId), eq(projectStorage.projectId, projectId)))
    .returning();
  return row ?? null;
}

/** Unlink storage from the project. The bucket, its files and the hostname stay on Cloudflare. */
export async function disconnectProjectStorage(
  workspaceId: string,
  projectId: string,
): Promise<boolean> {
  const rows = await db
    .delete(projectStorage)
    .where(and(eq(projectStorage.workspaceId, workspaceId), eq(projectStorage.projectId, projectId)))
    .returning({ projectId: projectStorage.projectId });
  return rows.length > 0;
}

/** The control panel: link, live bucket/domain state and 30 days of usage. */
export async function getProjectStorageOverview(
  workspaceId: string,
  projectId: string,
  now: Date = new Date(),
): Promise<ProjectStorageOverview | null> {
  const storage = await getProjectStorageRow(workspaceId, projectId);
  if (!storage) return null;

  const overview: ProjectStorageOverview = {
    storage,
    publicUrl: `https://${storage.hostname}`,
    dashboardUrl: `https://dash.cloudflare.com/${encodeURIComponent(storage.accountId)}/r2/default/buckets/${encodeURIComponent(storage.bucket)}`,
    bucket: null,
    domain: null,
    liveError: null,
    usage: null,
    usageError: null,
  };

  const token = await getWorkspaceOrEnvCloudflareToken(workspaceId);
  if (!token) {
    overview.liveError = "Cloudflare API token is not configured.";
    overview.usageError = overview.liveError;
    return overview;
  }
  const r2 = new CloudflareR2Client({ apiToken: token });

  const [bucketResult, domainResult, usageResult] = await Promise.allSettled([
    r2.getBucket(storage.accountId, storage.bucket),
    r2.getCustomDomain(storage.accountId, storage.bucket, storage.hostname),
    r2.getUsage(
      storage.accountId,
      storage.bucket,
      isoDate(new Date(now.getTime() - (STORAGE_USAGE_WINDOW_DAYS - 1) * 86_400_000)),
      isoDate(now),
    ),
  ]);

  if (bucketResult.status === "fulfilled") overview.bucket = bucketResult.value;
  if (domainResult.status === "fulfilled") overview.domain = domainResult.value;
  const liveFailure = [bucketResult, domainResult].find((result) => result.status === "rejected");
  if (liveFailure?.status === "rejected") overview.liveError = errorMessage(liveFailure.reason);

  if (usageResult.status === "fulfilled") {
    overview.usage = summarizeUsage(usageResult.value.days, usageResult.value.operations);
  } else {
    overview.usageError = errorMessage(usageResult.reason);
  }
  return overview;
}
