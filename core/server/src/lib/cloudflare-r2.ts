/**
 * Cloudflare R2 for File Storage projects: buckets, their public custom
 * domain, and per-bucket usage from the GraphQL Analytics API.
 *
 * Uses the workspace Cloudflare API token. It needs, besides zone DNS access:
 * - Account › Workers R2 Storage: Edit (buckets, custom domains)
 * - Account › Account Analytics: Read (usage; optional, the panel degrades)
 *
 * @see https://developers.cloudflare.com/api/resources/r2/
 * @see https://developers.cloudflare.com/r2/platform/metrics-analytics/
 */

import Cloudflare from "cloudflare";

import { CloudflareApiError, mapCloudflareError } from "./cloudflare-client.js";

const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";

export type R2Location = "weur" | "eeur" | "enam" | "wnam" | "apac" | "oc";
export const R2_LOCATIONS: readonly R2Location[] = [
  "weur",
  "eeur",
  "enam",
  "wnam",
  "apac",
  "oc",
];

export type R2Bucket = {
  name: string;
  location: string | null;
  createdAt: string | null;
  storageClass: string | null;
};

export type R2CustomDomainStatus = {
  domain: string;
  enabled: boolean;
  /** pending | active | deactivated | blocked | error | unknown */
  ownership: string;
  /** initializing | pending | active | deactivated | error | unknown */
  ssl: string;
};

export type R2UsageDay = {
  date: string;
  /** Bytes stored at the end of the day (payload + metadata). */
  bytes: number;
  objects: number;
};

export type R2OperationCount = { action: string; requests: number };

export type R2Usage = {
  days: R2UsageDay[];
  operations: R2OperationCount[];
};

function statusOf(error: unknown): number | null {
  return error &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status: unknown }).status === "number"
    ? (error as { status: number }).status
    : null;
}

function toBucket(raw: Cloudflare.R2.Bucket | undefined, fallback: string): R2Bucket {
  return {
    name: raw?.name?.trim() || fallback,
    location: raw?.location ?? null,
    createdAt: raw?.creation_date ?? null,
    storageClass: raw?.storage_class ?? null,
  };
}

export class CloudflareR2Client {
  private readonly client: Cloudflare;
  private readonly apiToken: string;

  constructor(options: { apiToken: string }) {
    const token = options.apiToken.trim();
    if (!token) {
      throw new CloudflareApiError(
        400,
        "cloudflare_token_missing",
        "Cloudflare API token is empty.",
      );
    }
    this.apiToken = token;
    this.client = new Cloudflare({ apiToken: token });
  }

  /** All buckets on the account; doubles as the R2 permission check. */
  async listBuckets(accountId: string): Promise<R2Bucket[]> {
    try {
      const response = await this.client.r2.buckets.list({ account_id: accountId });
      return (response.buckets ?? [])
        .filter((bucket) => bucket.name?.trim())
        .map((bucket) => toBucket(bucket, bucket.name ?? ""));
    } catch (error) {
      throw mapCloudflareError(error);
    }
  }

  /** The bucket, or null when it does not exist. */
  async getBucket(accountId: string, name: string): Promise<R2Bucket | null> {
    try {
      const bucket = await this.client.r2.buckets.get(name, { account_id: accountId });
      return toBucket(bucket, name);
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw mapCloudflareError(error);
    }
  }

  async createBucket(
    accountId: string,
    name: string,
    location: R2Location | null,
  ): Promise<R2Bucket> {
    try {
      const bucket = await this.client.r2.buckets.create({
        account_id: accountId,
        name,
        ...(location ? { locationHint: location } : {}),
      });
      return toBucket(bucket, name);
    } catch (error) {
      throw mapCloudflareError(error);
    }
  }

  /** Serve the bucket publicly on a hostname in one of the account's zones. */
  async attachCustomDomain(
    accountId: string,
    bucket: string,
    domain: string,
    zoneId: string,
  ): Promise<void> {
    try {
      await this.client.r2.buckets.domains.custom.create(bucket, {
        account_id: accountId,
        domain,
        zoneId,
        enabled: true,
        minTLS: "1.2",
      });
    } catch (error) {
      throw mapCloudflareError(error);
    }
  }

  /** Ownership and certificate state of the bucket's custom domain, or null if missing. */
  async getCustomDomain(
    accountId: string,
    bucket: string,
    domain: string,
  ): Promise<R2CustomDomainStatus | null> {
    try {
      const raw = await this.client.r2.buckets.domains.custom.get(bucket, domain, {
        account_id: accountId,
      });
      return {
        domain: raw.domain,
        enabled: raw.enabled,
        ownership: raw.status?.ownership ?? "unknown",
        ssl: raw.status?.ssl ?? "unknown",
      };
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw mapCloudflareError(error);
    }
  }

  /**
   * Daily stored bytes and object count, plus request counts by action, for
   * one bucket between two dates (inclusive, `YYYY-MM-DD`).
   */
  async getUsage(
    accountId: string,
    bucket: string,
    start: string,
    end: string,
  ): Promise<R2Usage> {
    const query = `query R2BucketUsage($accountTag: string!, $bucket: string!, $start: Date!, $end: Date!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      storage: r2StorageAdaptiveGroups(
        limit: 1000
        filter: { bucketName: $bucket, date_geq: $start, date_leq: $end }
        orderBy: [date_ASC]
      ) {
        max { objectCount payloadSize metadataSize }
        dimensions { date }
      }
      operations: r2OperationsAdaptiveGroups(
        limit: 1000
        filter: { bucketName: $bucket, date_geq: $start, date_leq: $end }
      ) {
        sum { requests }
        dimensions { actionType }
      }
    }
  }
}`;
    let response: Response;
    try {
      response = await fetch(GRAPHQL_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query,
          variables: { accountTag: accountId, bucket, start, end },
        }),
      });
    } catch (error) {
      throw new CloudflareApiError(
        502,
        "cloudflare_api_error",
        error instanceof Error ? error.message : "Cloudflare analytics request failed",
      );
    }
    const payload = (await response.json().catch(() => null)) as GraphqlUsagePayload | null;
    const firstError = payload?.errors?.find((entry) => entry?.message)?.message;
    if (!response.ok || firstError) {
      const status = response.status === 401 || response.status === 403 ? response.status : 502;
      throw new CloudflareApiError(
        status,
        status === 502 ? "cloudflare_api_error" : "cloudflare_auth_failed",
        firstError?.trim() || "Cloudflare analytics request failed",
      );
    }
    return mapUsagePayload(payload);
  }
}

type GraphqlUsagePayload = {
  errors?: Array<{ message?: string } | null> | null;
  data?: {
    viewer?: {
      accounts?: Array<{
        storage?: Array<{
          max?: { objectCount?: number; payloadSize?: number; metadataSize?: number };
          dimensions?: { date?: string };
        }>;
        operations?: Array<{
          sum?: { requests?: number };
          dimensions?: { actionType?: string };
        }>;
      }>;
    };
  };
};

/** Exported for tests: GraphQL rows → daily series and per-action totals. */
export function mapUsagePayload(payload: GraphqlUsagePayload | null): R2Usage {
  const account = payload?.data?.viewer?.accounts?.[0];
  const days: R2UsageDay[] = [];
  for (const row of account?.storage ?? []) {
    const date = row.dimensions?.date;
    if (!date) continue;
    days.push({
      date,
      bytes: (row.max?.payloadSize ?? 0) + (row.max?.metadataSize ?? 0),
      objects: row.max?.objectCount ?? 0,
    });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));

  const totals = new Map<string, number>();
  for (const row of account?.operations ?? []) {
    const action = row.dimensions?.actionType;
    if (!action) continue;
    totals.set(action, (totals.get(action) ?? 0) + (row.sum?.requests ?? 0));
  }
  const operations = [...totals.entries()]
    .map(([action, requests]) => ({ action, requests }))
    .sort((a, b) => b.requests - a.requests);

  return { days, operations };
}
