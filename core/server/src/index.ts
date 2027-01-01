import { serve } from "@hono/node-server";

import { createApp } from "./app.js";
import { loadBacksterosR2Env } from "./lib/load-backsteros-r2-env.js";
import { assertPowerSyncSecrets } from "./lib/secrets.js";
import { describeLocalShellTokenStatus } from "./services/local-shell-auth-config.js";
import {
  ensureVaultStructure,
  setVaultPathCache,
} from "./lib/storage.js";
import {
  assertReplicationListenHost,
  getCoreReplicationConfig,
} from "./services/core-replication/config.js";
import { ensureLocalCoreControlToken } from "./services/core-replication/local-core-control-token.js";
import { startCoreReplicationWorker } from "./services/core-replication/worker.js";
import { startInvoiceReminderScheduler } from "./lib/moneybird-invoice-reminders.js";
import { startMeetingPortalReminderScheduler } from "./services/meeting-portal-emails.js";
import { startRecurringTaskRunner } from "./services/recurring-tasks.js";
import { startPlannedPostPublisher } from "./social/planned-publish.js";
import { startAutoReviewWebhookWorker } from "./services/auto-review-webhook.js";
import { startBunqPaymentSweeper } from "./services/bunq-payment-proposals.js";
import { startFirmChatHandoffSweeper } from "./services/firm-chat-handoffs.js";
import { startBunqTransactionSyncScheduler } from "./services/finance/bunq-transaction-sync-scheduler.js";
import { startMoneybirdTransactionSyncScheduler } from "./services/finance/moneybird-transaction-sync-scheduler.js";
import { meetingTimeSync } from "./services/meeting-time-entries.js";
import { timeEntryPush } from "./services/time-sync.js";
import { startGoogleCalendarSyncScheduler } from "./services/google-calendar-sync-scheduler.js";
import { startSyncEventsRetentionPruner } from "./services/sync/sync-events-retention.js";

loadBacksterosR2Env();
assertPowerSyncSecrets();

const localShellTokenWarning = describeLocalShellTokenStatus();
if (localShellTokenWarning) {
  console.warn(`[auth] ${localShellTokenWarning}`);
}

const envVault = process.env.BACKSTEROS_VAULT_PATH?.trim();
if (envVault) {
  setVaultPathCache(envVault);
  void ensureVaultStructure(envVault).catch((error) => {
    console.warn(
      `Could not bootstrap vault at ${envVault}:`,
      error instanceof Error ? error.message : error,
    );
  });
}

const port = Number(process.env.PORT ?? 8788);
const host = process.env.HOST?.trim() || "127.0.0.1";

try {
  assertReplicationListenHost(host);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const replicationConfig = getCoreReplicationConfig();
if (replicationConfig) {
  console.log(
    `Core replication enabled (${replicationConfig.role}) → peer ${replicationConfig.peerUrl}`,
  );
}
{
  const { shouldWarnReplicationRoleUnset } = await import(
    "./lib/api-key-admin-forward-auth.js"
  );
  if (shouldWarnReplicationRoleUnset()) {
    console.warn(
      "[core-replication] CORE_REPLICATION_PEER_URL is set but CORE_REPLICATION_ROLE is unset — API key minting stays Mac-only. Set CORE_REPLICATION_ROLE=local for hybrid cloud-forward minting.",
    );
  }
}

try {
  const controlTokenResult = await ensureLocalCoreControlToken();
  if (controlTokenResult === "written") {
    console.log(
      "Local-core control token ready (~/.config/backsteros/local-core-control.token)",
    );
  }
} catch (error) {
  console.error(
    "Failed to write local-core control token:",
    error instanceof Error ? error.message : error,
  );
}

const app = createApp();

serve(
  {
    fetch: app.fetch,
    port,
    hostname: host,
  },
  (info) => {
    console.log(`backsteros-server listening on http://${host}:${info.port}`);
    console.log(`OpenAPI: http://${host}:${info.port}/api/v1/openapi.json`);
    startRecurringTaskRunner();
    startMeetingPortalReminderScheduler();
    startPlannedPostPublisher();
    void startInvoiceReminderScheduler().catch((error) => {
      console.error(
        "invoice reminder scheduler failed to start",
        error instanceof Error ? error.message : error,
      );
    });
    startAutoReviewWebhookWorker();
    startCoreReplicationWorker();
    startSyncEventsRetentionPruner();
    startBunqPaymentSweeper();
    startFirmChatHandoffSweeper();
    startBunqTransactionSyncScheduler();
    void import("./services/finance/bunq-callbacks.js")
      .then(({ ensureBunqMutationCallbacks }) => ensureBunqMutationCallbacks())
      .then((result) => {
        if (result.registered > 0) {
          console.info(`[bunq-callback] registered MUTATION callback (${result.registered})`);
        }
      })
      .catch((error) => {
        console.warn(
          "[bunq-callback] registration failed:",
          error instanceof Error ? error.message : error,
        );
      });
    startMoneybirdTransactionSyncScheduler();
    startGoogleCalendarSyncScheduler();
    meetingTimeSync.start();
    timeEntryPush.start();
  },
);
