/**
 * BinaryCocoa time tracking: a Kimai server, reached with a personal API
 * token. Time entries are sent by `time-sync.ts`.
 */
import { eq } from "drizzle-orm";

import type {
  BinarycocoaSettings,
  BinarycocoaTestConnectionResult,
  TimeSyncOptions,
  UpdateBinarycocoaSettingsInput,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import { workspaceIntegrationSecrets } from "../db/schema.js";
import {
  KimaiApiError,
  KimaiClient,
  normalizeKimaiBaseUrl,
  type KimaiCredentials,
} from "../lib/kimai-client.js";
import { previewSecret } from "../lib/secret-preview.js";
import { IntegrationSettingsInputError } from "./integration-secret-settings.js";

async function readConnection(workspaceId: string) {
  const [row] = await db
    .select({
      baseUrl: workspaceIntegrationSecrets.binarycocoaBaseUrl,
      apiToken: workspaceIntegrationSecrets.binarycocoaApiToken,
      meetingActivityId: workspaceIntegrationSecrets.binarycocoaMeetingActivityId,
    })
    .from(workspaceIntegrationSecrets)
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId))
    .limit(1);
  return {
    baseUrl: row?.baseUrl ?? null,
    apiToken: row?.apiToken ?? null,
    meetingActivityId: row?.meetingActivityId ?? null,
  };
}

/** Saved server and token, or null until both are set. */
export async function getBinarycocoaCredentials(
  workspaceId: string,
): Promise<KimaiCredentials | null> {
  const { baseUrl, apiToken } = await readConnection(workspaceId);
  return baseUrl && apiToken ? { baseUrl, apiToken } : null;
}

export async function getBinarycocoaSettings(
  workspaceId: string,
): Promise<BinarycocoaSettings> {
  const { baseUrl, apiToken, meetingActivityId } = await readConnection(workspaceId);
  return {
    baseUrl,
    apiTokenConfigured: Boolean(apiToken),
    apiTokenPreview: apiToken ? previewSecret(apiToken) : null,
    connected: Boolean(baseUrl && apiToken),
    meetingActivityId,
  };
}

export async function updateBinarycocoaSettings(
  workspaceId: string,
  patch: UpdateBinarycocoaSettingsInput,
): Promise<BinarycocoaSettings> {
  const changes: {
    binarycocoaBaseUrl?: string | null;
    binarycocoaApiToken?: string | null;
    binarycocoaMeetingActivityId?: string | null;
  } = {};
  if (patch.baseUrl !== undefined) {
    const baseUrl = patch.baseUrl.trim()
      ? normalizeKimaiBaseUrl(patch.baseUrl)
      : null;
    if (patch.baseUrl.trim() && !baseUrl) {
      throw new IntegrationSettingsInputError(
        "Enter the server URL as an https address, for example https://time.example.com.",
      );
    }
    changes.binarycocoaBaseUrl = baseUrl;
  }
  if (patch.apiToken !== undefined) {
    changes.binarycocoaApiToken = patch.apiToken.trim() || null;
  }
  if (patch.meetingActivityId !== undefined) {
    changes.binarycocoaMeetingActivityId = patch.meetingActivityId;
  }

  if (Object.keys(changes).length > 0) {
    await db
      .insert(workspaceIntegrationSecrets)
      .values({ workspaceId, ...changes })
      .onConflictDoUpdate({
        target: workspaceIntegrationSecrets.workspaceId,
        set: { ...changes, updatedAt: new Date() },
      });
  }
  return getBinarycocoaSettings(workspaceId);
}

/** Projects and activities a Firm project can link to. */
export async function listBinarycocoaTimeSyncOptions(
  workspaceId: string,
): Promise<TimeSyncOptions> {
  const credentials = await getBinarycocoaCredentials(workspaceId);
  if (!credentials) {
    throw new KimaiApiError(null, "Connect BinaryCocoa under Extensions first.");
  }
  const client = new KimaiClient(credentials);
  const [projects, activities] = await Promise.all([
    client.listProjects(),
    client.listActivities(),
  ]);
  return { projects, activities };
}

export async function testBinarycocoaConnection(
  workspaceId: string,
): Promise<BinarycocoaTestConnectionResult> {
  const credentials = await getBinarycocoaCredentials(workspaceId);
  if (!credentials) {
    return {
      ok: false,
      error: "Save both the server URL and an API token first.",
      login: null,
    };
  }
  try {
    const user = await new KimaiClient(credentials).getCurrentUser();
    return { ok: true, error: null, login: user.alias ?? user.username };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "BinaryCocoa connection test failed.",
      login: null,
    };
  }
}
