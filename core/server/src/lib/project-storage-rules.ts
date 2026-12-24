/**
 * Pure rules for File Storage setup: hostnames, bucket names, request classes
 * and the monthly cost estimate. Kept free of I/O so they are easy to test.
 */

import type { R2UsageDay } from "./cloudflare-r2.js";

/** Days of history shown in the storage panel. */
export const STORAGE_USAGE_WINDOW_DAYS = 30;

export type StorageUsageSummary = {
  days: R2UsageDay[];
  bytes: number;
  objects: number;
  /** Bytes added over the window (last day minus first day). */
  bytesChange: number;
  requests: {
    uploads: number;
    downloads: number;
    deletes: number;
    lists: number;
    other: number;
    classA: number;
    classB: number;
  };
  estimatedMonthlyCostUsd: number;
  windowDays: number;
};

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BUCKET_NAME = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;

/**
 * A subdomain as typed (`Files`, `files.eu`) → lowercase labels, or null when
 * it is not a valid DNS name. An empty value means the zone apex.
 */
export function normalizeStorageSubdomain(value: string): string | null {
  const trimmed = value.trim().toLowerCase().replace(/\.+$/, "");
  if (!trimmed) return "";
  const labels = trimmed.split(".");
  return labels.every((label) => DNS_LABEL.test(label)) ? labels.join(".") : null;
}

/** `files` + `example.com` → `files.example.com`; empty subdomain → the apex. */
export function buildStorageHostname(subdomain: string, zoneName: string): string {
  const zone = zoneName.trim().toLowerCase().replace(/\.+$/, "");
  return subdomain ? `${subdomain}.${zone}` : zone;
}

/** R2 bucket names: 3–63 lowercase letters, digits and hyphens, alphanumeric at both ends. */
export function isValidBucketName(name: string): boolean {
  return BUCKET_NAME.test(name);
}

/** A bucket name from a project name: `Schotpoort Assets` → `schotpoort-assets`. */
export function suggestBucketName(source: string): string {
  const slug = source
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  return slug.length >= 3 ? slug : `${slug || "files"}-storage`.slice(0, 63);
}

export type StorageActionKind = "upload" | "download" | "delete" | "list" | "other";

/** R2 request action (`PutObject`, `GetObject`, …) → what it means for the client. */
export function classifyStorageAction(action: string): StorageActionKind {
  if (/^(PutObject|CopyObject|UploadPart|UploadPartCopy|CompleteMultipartUpload|CreateMultipartUpload)$/.test(action)) {
    return "upload";
  }
  if (/^(GetObject|HeadObject)$/.test(action)) return "download";
  if (/^(DeleteObject|DeleteObjects|AbortMultipartUpload)$/.test(action)) return "delete";
  if (/^(ListObjects|ListObjectsV2|ListMultipartUploads|ListParts|ListBuckets)$/.test(action)) {
    return "list";
  }
  return "other";
}

/** R2 billing class: A (mutations and lists), B (reads), or free (deletes). */
export function storageActionClass(action: string): "A" | "B" | "free" {
  const kind = classifyStorageAction(action);
  if (kind === "delete") return "free";
  if (kind === "download" || /^(HeadBucket|GetBucket\w*)$/.test(action)) return "B";
  return "A";
}

/**
 * R2 Standard list prices in USD, without the account-wide free tier (that is
 * shared across every bucket, so a per-bucket figure ignores it).
 */
export const R2_PRICING = {
  storagePerGbMonth: 0.015,
  classAPerMillion: 4.5,
  classBPerMillion: 0.36,
} as const;

const BYTES_PER_GB = 1_000_000_000;

/** Estimated monthly cost for a bucket at its current size and 30-day request mix. */
export function estimateMonthlyStorageCost(input: {
  bytes: number;
  classARequests: number;
  classBRequests: number;
}): number {
  const storage = (input.bytes / BYTES_PER_GB) * R2_PRICING.storagePerGbMonth;
  const classA = (input.classARequests / 1_000_000) * R2_PRICING.classAPerMillion;
  const classB = (input.classBRequests / 1_000_000) * R2_PRICING.classBPerMillion;
  return Math.round((storage + classA + classB) * 100) / 100;
}

/** Exported for tests: daily series + per-action counts → panel numbers. */
export function summarizeUsage(
  days: R2UsageDay[],
  operations: Array<{ action: string; requests: number }>,
): StorageUsageSummary {
  const first = days[0];
  const last = days.at(-1);
  const requests = { uploads: 0, downloads: 0, deletes: 0, lists: 0, other: 0, classA: 0, classB: 0 };
  for (const { action, requests: count } of operations) {
    const kind = classifyStorageAction(action);
    if (kind === "upload") requests.uploads += count;
    else if (kind === "download") requests.downloads += count;
    else if (kind === "delete") requests.deletes += count;
    else if (kind === "list") requests.lists += count;
    else requests.other += count;
    const billing = storageActionClass(action);
    if (billing === "A") requests.classA += count;
    else if (billing === "B") requests.classB += count;
  }
  const bytes = last?.bytes ?? 0;
  return {
    days,
    bytes,
    objects: last?.objects ?? 0,
    bytesChange: first && last ? last.bytes - first.bytes : 0,
    requests,
    estimatedMonthlyCostUsd: estimateMonthlyStorageCost({
      bytes,
      classARequests: requests.classA,
      classBRequests: requests.classB,
    }),
    windowDays: STORAGE_USAGE_WINDOW_DAYS,
  };
}

/* Custom domains --------------------------------------------------------- */

/**
 * A full hostname as typed (`https://Files.Client.nl/`) → `files.client.nl`,
 * or null when it is not a hostname with at least one dot.
 */
export function normalizeCustomHostname(value: string): string | null {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/\.+$/, "");
  const labels = host.split(".");
  if (labels.length < 2 || !/^[a-z]{2,63}$/.test(labels.at(-1) ?? "")) return null;
  return labels.every((label) => DNS_LABEL.test(label)) ? host : null;
}

/** `files.client.nl` → `files-client-nl`: one DNS label, ≤63 characters. */
export function hostnameSlug(hostname: string): string {
  return hostname.replace(/\./g, "-").slice(0, 63).replace(/-+$/g, "");
}

/** The hidden Cloudflare hostname the bucket is attached to for a custom domain. */
export function originHostnameFor(customHostname: string, zoneName: string): string {
  return buildStorageHostname(hostnameSlug(customHostname), zoneName);
}

/** The zone a custom hostname belongs to, when it is one of `zoneNames`. */
export function matchingZone(hostname: string, zoneNames: string[]): string | null {
  const matches = zoneNames
    .map((zone) => zone.toLowerCase())
    .filter((zone) => hostname === zone || hostname.endsWith(`.${zone}`))
    .sort((a, b) => b.length - a.length);
  return matches[0] ?? null;
}

/**
 * Shell for the production server: a small nginx site on the `kamal` network
 * that forwards the custom hostname to the bucket's origin hostname, routed
 * (with a Let's Encrypt certificate) by kamal-proxy. Same layout as the other
 * sites in /home/deploy/sites.
 */
/** kamal-proxy service name for a custom domain's proxy site. */
export function proxySiteSlug(hostname: string): string {
  return `storage-${hostnameSlug(hostname)}`;
}

/** Exit code the setup script uses when another site already serves the hostname. */
export const PROXY_HOST_TAKEN_EXIT = 3;

export function buildProxySetupScript(input: { hostname: string; originHostname: string }): string {
  const slug = proxySiteSlug(input.hostname);
  const container = `${slug}-nginx`;
  const dir = `/home/deploy/sites/${slug}`;
  const origin = input.originHostname;
  return `# ${input.hostname} → R2 bucket via ${origin}
# Run on the production server as deploy once the A record resolves.
set -euo pipefail
# Never take over a hostname another site on this server already serves.
existing="$(docker exec kamal-proxy kamal-proxy list 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g' | awk -v host='${input.hostname}' '{ n = split($2, hosts, ","); for (i = 1; i <= n; i++) if (hosts[i] == host) { print $1; exit } }')"
if [ -n "$existing" ] && [ "$existing" != "${slug}" ]; then
  echo "${input.hostname} is already served by '$existing' on this server; not replacing it." >&2
  exit 3
fi
mkdir -p ${dir}/nginx
cat > ${dir}/docker-compose.yml <<'YAML'
# ${input.hostname}: File Storage proxy to Cloudflare R2 (${origin})
services:
  nginx:
    image: nginx:1.27-alpine
    container_name: ${container}
    restart: unless-stopped
    volumes:
      - ./nginx/default.conf:/etc/nginx/conf.d/default.conf:ro
    networks: [kamal]
networks:
  kamal:
    external: true
    name: kamal
YAML
cat > ${dir}/nginx/default.conf <<'NGINX'
server {
    listen 80 default_server;
    server_name _;
    server_tokens off;
    client_max_body_size 0;
    resolver 1.1.1.1 1.0.0.1 valid=300s ipv6=off;
    set $origin ${origin};
    location = /up { access_log off; add_header Content-Type text/plain; return 200 "OK\\n"; }
    location / {
        limit_except GET HEAD OPTIONS { deny all; }
        proxy_pass https://$origin;
        proxy_set_header Host $origin;
        proxy_ssl_server_name on;
        proxy_ssl_name $origin;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
}
NGINX
cd ${dir} && docker compose up -d
docker exec kamal-proxy kamal-proxy deploy ${slug} --target=${container}:80 --host=${input.hostname} --tls --health-check-path=/up --forward-headers
`;
}
