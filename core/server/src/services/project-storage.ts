/**
 * File Storage projects: set up an R2 bucket served on a hostname in one of
 * the workspace's Cloudflare zones, then report its state and usage.
 *
 * Setup is check → complete. `checkProjectStorageSetup` never changes
 * anything; `completeProjectStorageSetup` re-runs the checks, creates the
 * bucket (or reuses an unlinked one), attaches the custom domain and stores
 * the link in `project_storage`.
 */
import { spawn } from "node:child_process";
import { resolve4 } from "node:dns/promises";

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
  buildProxySetupScript,
  hostnameSlug,
  PROXY_HOST_TAKEN_EXIT,
  buildStorageHostname,
  isValidBucketName,
  matchingZone,
  normalizeCustomHostname,
  normalizeStorageSubdomain,
  originHostnameFor,
  STORAGE_USAGE_WINDOW_DAYS,
  suggestBucketName,
  summarizeUsage,
  type StorageUsageSummary,
} from "../lib/project-storage-rules.js";
import { getWorkspaceOrEnvCloudflareToken } from "./cloudflare-settings.js";
import { patchProject } from "./cloudflare-zones-sync.js";
import { resolveLocationFsSshHost, resolveSshBinary } from "./location-fs.js";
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
  /**
   * `cloudflare`: serve on `subdomain`.`zone`. `custom`: serve on
   * `customHostname` (DNS elsewhere) through the production server, with the
   * bucket attached to an origin hostname on `zone`.
   */
  source: "cloudflare" | "custom";
  zoneId: string;
  /** Label(s) before the zone, e.g. `files`; empty for the zone apex. */
  subdomain: string;
  customHostname: string;
  bucket: string;
  location: R2Location | null;
};

export type StorageCheckStatus = "ok" | "warning" | "error";

export type StorageCheck = {
  id: "token" | "zone" | "hostname" | "origin" | "dns" | "r2" | "bucket" | "analytics" | "project";
  status: StorageCheckStatus;
  label: string;
  detail: string;
};

export type StorageSetupPlan = {
  ready: boolean;
  checks: StorageCheck[];
  mode: "cloudflare" | "proxy";
  hostname: string | null;
  /** Proxy mode: the R2 custom domain the server forwards to. */
  originHostname: string | null;
  publicUrl: string | null;
  /** Proxy mode: the DNS record to add at the domain's DNS host. */
  dnsRecord: { type: "A"; name: string; value: string } | null;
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
  /** Proxy mode: is the custom domain reaching the bucket yet? */
  proxy: {
    dnsRecord: { type: "A"; name: string; value: string };
    resolved: string[];
    dnsOk: boolean;
    /** The server answers on https://hostname/up (nginx site routed). */
    serverOk: boolean;
    setupScript: string;
  } | null;
};

/** Production server that fronts custom domains (kamal-proxy + nginx sites). */
export function storageProxyIpv4(): string {
  return process.env.BACKSTEROS_STORAGE_PROXY_IPV4?.trim() || "46.225.171.3";
}

async function resolveIpv4(hostname: string): Promise<string[]> {
  try {
    return await resolve4(hostname);
  } catch {
    return [];
  }
}

async function serverAnswers(hostname: string): Promise<boolean> {
  try {
    const response = await fetch(`https://${hostname}/up`, {
      signal: AbortSignal.timeout(6000),
      redirect: "manual",
    });
    return response.ok;
  } catch {
    return false;
  }
}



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
    mode: input.source === "custom" ? "proxy" : "cloudflare",
    hostname: null,
    originHostname: null,
    publicUrl: null,
    dnsRecord: null,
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

  // Zone and hostname. In proxy mode the zone only holds the origin hostname.
  const zoneLabel = plan.mode === "proxy" ? "Origin domain" : "Domain";
  let zones: CloudflareZone[];
  try {
    zones = await new CloudflareClient({ apiToken: token }).listZones();
  } catch (error) {
    checks.push({ id: "zone", status: "error", label: zoneLabel, detail: errorMessage(error) });
    return plan;
  }
  const zone = zones.find((entry) => entry.id === input.zoneId.trim());
  if (!zone) {
    checks.push({ id: "zone", status: "error", label: zoneLabel, detail: "Choose a domain on your Cloudflare account." });
    return plan;
  }
  plan.zone = toStorageZone(zone);
  if (!zone.accountId) {
    checks.push({ id: "zone", status: "error", label: zoneLabel, detail: "Cloudflare did not return the zone's account." });
    return plan;
  }
  checks.push(
    zone.status === "active"
      ? { id: "zone", status: "ok", label: zoneLabel, detail: `${zone.name} is active on Cloudflare.` }
      : {
          id: "zone",
          status: "warning",
          label: zoneLabel,
          detail: `${zone.name} is ${zone.status ?? "not active"}; the hostname works once the zone is active.`,
        },
  );

  const dns = new CloudflareClient({ apiToken: token });
  const hostnameIsFree = async (id: "hostname" | "origin", label: string, hostname: string) => {
    try {
      const records = await dns.listDnsRecords(zone.id);
      const taken = records.find((record) => record.name.toLowerCase() === hostname);
      checks.push(
        taken
          ? { id, status: "error", label, detail: `${hostname} already has a ${taken.type} record on Cloudflare.` }
          : { id, status: "ok", label, detail: `${hostname} is free.` },
      );
    } catch (error) {
      checks.push({ id, status: "error", label, detail: errorMessage(error) });
    }
  };
  const hostnameUnused = async (hostname: string) => {
    const [other] = await db
      .select({ projectId: projectStorage.projectId })
      .from(projectStorage)
      .where(eq(projectStorage.hostname, hostname))
      .limit(1);
    if (other) {
      checks.push({ id: "hostname", status: "error", label: "Hostname", detail: `${hostname} already serves another project.` });
    }
  };

  if (plan.mode === "proxy") {
    const custom = normalizeCustomHostname(input.customHostname);
    if (!custom) {
      checks.push({ id: "hostname", status: "error", label: "Domain", detail: "Enter a hostname such as files.client.nl." });
    } else {
      const onCloudflare = matchingZone(custom, zones.map((entry) => entry.name));
      const ip = storageProxyIpv4();
      plan.hostname = custom;
      plan.publicUrl = `https://${custom}`;
      plan.originHostname = originHostnameFor(custom, zone.name);
      plan.dnsRecord = { type: "A", name: custom, value: ip };
      checks.push(
        onCloudflare
          ? {
              id: "hostname",
              status: "warning",
              label: "Domain",
              detail: `${onCloudflare} is on your Cloudflare account; Cloudflare mode serves it without the server in between.`,
            }
          : { id: "hostname", status: "ok", label: "Domain", detail: `${custom} is served through the production server.` },
      );
      await hostnameUnused(custom);
      await hostnameIsFree("origin", "Origin", plan.originHostname);
      const resolved = await resolveIpv4(custom);
      checks.push(
        resolved.includes(ip)
          ? { id: "dns", status: "ok", label: "DNS", detail: `${custom} points to ${ip}.` }
          : {
              id: "dns",
              status: "warning",
              label: "DNS",
              detail: resolved.length
                ? `${custom} points to ${resolved.join(", ")}. Change its A record to ${ip}.`
                : `Add an A record for ${custom} → ${ip} at the domain's DNS host. Setup can go ahead first.`,
            },
      );
    }
  } else {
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
      await hostnameUnused(hostname);
      await hostnameIsFree("hostname", "Hostname", hostname);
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

  /* The R2 custom domain: the public hostname, or the origin in proxy mode. */
  const r2Hostname = plan.originHostname ?? plan.hostname;
  const domain = await r2.getCustomDomain(accountId, plan.bucket, r2Hostname);
  if (!domain) {
    await r2.attachCustomDomain(accountId, plan.bucket, r2Hostname, plan.zone.id);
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
      mode: plan.mode,
      hostname: plan.hostname,
      originHostname: plan.originHostname,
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
    proxy: null,
  };

  if (storage.mode === "proxy" && storage.originHostname) {
    const ip = storageProxyIpv4();
    const [resolved, serverOk] = await Promise.all([
      resolveIpv4(storage.hostname),
      serverAnswers(storage.hostname),
    ]);
    overview.proxy = {
      dnsRecord: { type: "A", name: storage.hostname, value: ip },
      resolved,
      dnsOk: resolved.includes(ip),
      serverOk,
      setupScript: buildProxySetupScript({
        hostname: storage.hostname,
        originHostname: storage.originHostname,
      }),
    };
  }

  const token = await getWorkspaceOrEnvCloudflareToken(workspaceId);
  if (!token) {
    overview.liveError = "Cloudflare API token is not configured.";
    overview.usageError = overview.liveError;
    return overview;
  }
  const r2 = new CloudflareR2Client({ apiToken: token });

  const [bucketResult, domainResult, usageResult] = await Promise.allSettled([
    r2.getBucket(storage.accountId, storage.bucket),
    r2.getCustomDomain(storage.accountId, storage.bucket, storage.originHostname ?? storage.hostname),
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

/* Server setup for custom domains ---------------------------------------- */

export class StorageServerError extends Error {
  readonly status: 400 | 404 | 409 | 502;
  readonly code: string;
  constructor(status: 400 | 404 | 409 | 502, code: string, message: string) {
    super(message);
    this.name = "StorageServerError";
    this.status = status;
    this.code = code;
  }
}

const SERVER_SETUP_TIMEOUT_MS = 180_000;

/** Run a script on the production server over SSH (stdin → `bash -s`), like location-fs does. */
function runOnProductionServer(script: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      resolveSshBinary(),
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "ConnectTimeout=15",
        resolveLocationFsSshHost("production"),
        "bash -s",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new StorageServerError(502, "server_setup_timeout", "The server setup took too long."));
    }, SERVER_SETUP_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(
        new StorageServerError(
          502,
          "server_ssh_unavailable",
          `Could not start ssh (${error.message}). Server setup runs from the local core on your Mac.`,
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(script);
  });
}

/**
 * Custom domains: create the nginx site + kamal-proxy route on the production
 * server. Takes the hostname pair from the caller (the panel has it) so it runs
 * on the local core, which has SSH, whichever core holds the storage row.
 * Needs the A record in place (kamal-proxy issues the certificate over HTTP)
 * and refuses hostnames another site already serves.
 */
export async function setUpStorageServer(input: {
  hostname: string;
  originHostname: string;
}): Promise<{ hostname: string; serverOk: boolean }> {
  const hostname = normalizeCustomHostname(input.hostname);
  const origin = normalizeCustomHostname(input.originHostname);
  if (!hostname || !origin) {
    throw new StorageServerError(400, "bad_request", "A hostname and origin hostname are required.");
  }
  /* The origin is always `<hostname as one label>.<zone>`; nothing else is proxied. */
  if (!origin.startsWith(`${hostnameSlug(hostname)}.`)) {
    throw new StorageServerError(400, "origin_mismatch", "The origin does not belong to this hostname.");
  }
  const ip = storageProxyIpv4();
  const resolved = await resolveIpv4(hostname);
  if (!resolved.includes(ip)) {
    throw new StorageServerError(
      409,
      "dns_not_ready",
      resolved.length
        ? `${hostname} points to ${resolved.join(", ")}, not ${ip}. Update the A record first.`
        : `${hostname} has no A record yet. Add ${ip} at the domain's DNS host first.`,
    );
  }

  const result = await runOnProductionServer(
    buildProxySetupScript({ hostname, originHostname: origin }),
  );
  if (result.code === PROXY_HOST_TAKEN_EXIT) {
    throw new StorageServerError(
      409,
      "host_taken",
      result.stderr.trim() || `${hostname} is already served by another site on the server.`,
    );
  }
  if (result.code !== 0) {
    const tail = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-6).join("\n");
    throw new StorageServerError(502, "server_setup_failed", tail.slice(0, 800) || "Server setup failed.");
  }

  /* kamal-proxy fetches the certificate on first use; give it a few tries. */
  let serverOk = await serverAnswers(hostname);
  for (let attempt = 0; attempt < 5 && !serverOk; attempt += 1) {
    await new Promise((done) => setTimeout(done, 2000));
    serverOk = await serverAnswers(hostname);
  }
  return { hostname, serverOk };
}
