import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readModuleSource } from "../lib/read-module-source.js";

import { SYNC_ENTITIES } from "../lib/sync-constants.js";
import { REPLICATED_TABLES } from "./core-replication/constants.js";

const here = dirname(fileURLToPath(import.meta.url));

function readSrc(relative: string): string {
  return readModuleSource(join(here, relative), "utf8");
}

/**
 * Hybrid write bar — regressions here mean invent-on-list / dual-core spawners
 * crept back. Intentional twin-only surfaces are listed in
 * docs/13-hybrid-cloud-local-core.md (do not add them here as "must be leader-first").
 */
describe("hybrid write bar", () => {
  it("keeps leader-clock entities in SYNC_ENTITIES", () => {
    for (const entity of [
      "email_thread",
      "email_thread_comment",
      "recurring_task",
      "mention",
      "crm_relationship_label",
      "financial_transaction",
      "task_activity",
      "document_property_type",
    ] as const) {
      assert.ok(
        (SYNC_ENTITIES as readonly string[]).includes(entity),
        `${entity} must stay on the ordered sync_events clock`,
      );
    }
  });

  it("uses hybrid scheduled-job leadership for recurring tasks", () => {
    const src = readSrc("recurring-tasks.ts");
    assert.ok(src.includes("shouldRunHybridScheduledJob"));
    assert.ok(src.includes("recordTaskRestSyncEvent"));
    assert.ok(src.includes("recordRecurringTaskRestSyncEvent"));
  });

  it("uses hybrid scheduled-job leadership for meeting portal reminders", () => {
    const src = readSrc("meeting-portal-emails.ts");
    assert.ok(src.includes("shouldRunHybridScheduledJob"));
    assert.ok(src.includes("sendMeetingPortalEmailToAttendee"));
    assert.ok(src.includes("recordMeetingRestSyncEvent"));
  });

  it("sends auto-review webhooks from cloud only (OS-92)", () => {
    const service = readSrc("auto-review-webhook.ts");
    assert.ok(service.includes("shouldDeliverAutoReviewWebhooks"));
    assert.ok(service.includes("enqueueAutoReviewDelivery"));
    assert.ok(service.includes("claimDueAutoReviewWebhookDeliveries"));
    const lib = readSrc("../lib/auto-review-webhook.ts");
    assert.ok(lib.includes("CORE_REPLICATION_PEER_URL"));
    assert.ok(lib.includes('=== "cloud"'));
    const index = readSrc("../index.ts");
    assert.ok(index.includes("startAutoReviewWebhookWorker"));
  });

  it("forwards email-agent wakes to cloud-core only (OS-100)", () => {
    const agentmail = readSrc("agentmail-settings.ts");
    assert.ok(agentmail.includes("shouldForwardEmailAgentWakeToCloud"));
    assert.ok(agentmail.includes("forwardEmailAgentDraftToCloud"));
    const forward = readSrc("email-agent-cloud-forward.ts");
    assert.ok(forward.includes('role === "local"'));
    assert.ok(
      forward.includes("/internal/core-replication/email-agent-draft"),
    );
    const callbacks = readSrc("email-agent-callbacks.ts");
    assert.ok(callbacks.includes("cloud-only"));
    const routes = readSrc("core-replication/routes.ts");
    assert.ok(routes.includes("/internal/core-replication/email-agent-draft"));
    assert.ok(
      routes.includes("/internal/core-replication/email-agent-draft-callbacks/"),
    );
  });

  it("registers and deletes email threads leader-first (not invent-on-list / hard-delete twin-only)", () => {
    const email = readSrc("email-threads.ts");
    assert.ok(email.includes("commitRestEntityWriteBatch"));
    assert.ok(email.includes("commitNewEmailThreadLeaderFirst"));
    assert.ok(email.includes("deleteEmailThreadLeaderAware"));
    assert.ok(email.includes("preferredNumber"));
    assert.ok(email.includes("patchEmailThreadMetadataLeaderAware"));
    assert.ok(
      email.includes("retriageEmailThreadOnInbound"),
      "inbound retriage must live on email-threads",
    );
    assert.ok(
      email.includes('status: "triage"') &&
        email.includes("patchEmailThreadMetadataLeaderAware"),
      "inbound retriage must patch leader-first",
    );
    assert.ok(
      email.includes("lastProcessedInboundMessageId") &&
        email.includes("lastProcessedInboundAt"),
      "inbound retriage must persist last processed inbound id + at",
    );
    assert.ok(
      email.includes("isNewerInboundMessage"),
      "inbound retriage must compare by timestamp, not id inequality alone",
    );

    const emailRoutes = readSrc("../app/email-routes.ts");
    assert.ok(
      emailRoutes.includes("retriageEmailThreadOnInbound"),
      "AgentMail message.received must retriage non-Triage threads",
    );
    assert.ok(
      emailRoutes.includes('source: "event"'),
      "webhook path must record inbound ids as event source",
    );
    assert.ok(
      emailRoutes.includes("getAgentMailThread") &&
        emailRoutes.includes("lastOutboundAt") &&
        emailRoutes.includes("latestAgentMailOutboundAt"),
      "webhook retriage must pass lastOutboundAt (not updatedAt-only cutoff)",
    );

    const messages = readSrc("agentmail-settings/messages.ts");
    assert.ok(
      messages.includes("retriageEmailThreadOnInbound") &&
        messages.includes('source: "poll"'),
      "list ingest must retriage on newer inbound ids only",
    );
    assert.ok(
      messages.includes("shouldForwardMutationsToLeader") &&
        messages.includes("if (!shouldForwardMutationsToLeader())"),
      "Mac/forwarding local-core must skip poll retriage (leader-only)",
    );
    assert.ok(
      messages.includes("syncLinkedTicketsForEmailMessage"),
      "list ingest must sync linked tickets when webhook is down (OS-187)",
    );
    assert.ok(
      email.includes("shouldBounceWaitingThreadOnInbound"),
      "Waiting must not bounce on inbound older than last outbound",
    );
    assert.ok(
      email.includes("isAutomatedMailSkipStatus"),
      "inbound retriage must skip out-of-office / auto-replies (OS-195)",
    );
    assert.ok(
      emailRoutes.includes("getAgentMailMessageForRetriage") &&
        emailRoutes.includes("from") &&
        emailRoutes.includes("headers"),
      "webhook retriage must pass from/headers (fetch when missing)",
    );
    assert.ok(
      messages.includes("getAgentMailMessageForRetriage") &&
        messages.includes("headers"),
      "poll retriage must fetch headers when list rows omit them",
    );
    assert.ok(
      emailRoutes.includes("getAgentMailMessageForRetriage"),
      "webhook without payload timestamp/headers must fetch the message",
    );
    assert.equal(
      emailRoutes.includes("new Date().toISOString()"),
      false,
      "webhook retriage must not fall back to now for messageAt",
    );

    const agentmail = readSrc("agentmail-settings.ts");
    assert.ok(agentmail.includes("deleteEmailThreadLeaderAware"));
    assert.equal(
      agentmail.includes("deleteEmailThreadLocal("),
      false,
      "AgentMail delete paths must not hard-delete without sync_events",
    );
  });

  it("seeds CRM relationship labels leader-first", () => {
    const src = readSrc("crm-relationship-labels.ts");
    assert.ok(src.includes("commitRestEntityWriteBatch"));
    assert.ok(src.includes("shouldForwardMutationsToLeader"));
  });

  it("creates financial_transactions via sync apply (CSV / Moneybird leader-first)", () => {
    const sync = readSrc("sync.ts");
    assert.ok(sync.includes("insertTransactionFromSync"));
    assert.ok(sync.includes("refreshTransactionLedgerFromSync"));
    const finance = readSrc("finance/finance.ts");
    assert.ok(finance.includes("commitFinancialTransactionCreates"));
    assert.ok(finance.includes("commitFinancialTransactionDeletes"));
    assert.ok(finance.includes("commitFinancialTransactionLedgerRefreshes"));
    assert.ok(finance.includes("financialTransactionCreateSyncPayload"));
    const moneybird = readSrc("finance/moneybird-sync.ts");
    assert.ok(moneybird.includes("commitFinancialTransactionCreates"));
    assert.ok(moneybird.includes("commitFinancialTransactionDeletes"));
    assert.ok(moneybird.includes("commitFinancialTransactionLedgerRefreshes"));
    assert.ok(
      (REPLICATED_TABLES as readonly string[]).includes(
        "financial_transactions",
      ),
    );
  });

  it("nudges peer after cloud REST writes for CRM circle entities", () => {
    // Agent API-key path writes on cloud without commitRestEntityWrite —
    // without these helpers local-core waits on the ~15s replication tick.
    const shared = readSrc("../app/route-shared.ts");
    const crm = readSrc("../app/crm-routes.ts");
    const tasks = readSrc("../app/task-document-routes.ts");
    assert.ok(shared.includes("function publishTaskLive("));
    assert.ok(shared.includes("function publishMeetingLive("));
    assert.ok(shared.includes("function nudgeCrmActivityLive("));
    assert.ok(shared.includes("function nudgeContactLive("));
    assert.ok(shared.includes("function nudgeOrganizationLive("));
    assert.ok(shared.includes("function nudgeContactRelationshipLive("));
    assert.ok(shared.includes("function nudgeCrmGroupMemberLive("));
    assert.ok(shared.includes("function nudgeCrmRelationshipLabelLive("));
    assert.ok(crm.includes("nudgeContactLive(auth,"));
    assert.ok(crm.includes("nudgeOrganizationLive(auth,"));
    assert.ok(crm.includes("nudgeContactRelationshipLive(auth,"));
    assert.ok(crm.includes("nudgeCrmGroupMemberLive(auth,"));
    assert.ok(crm.includes("nudgeCrmRelationshipLabelLive(auth,"));
    assert.ok(tasks.includes("publishTaskLive(auth,"));
    assert.ok(tasks.includes("publishMeetingLive(auth,"));
    assert.ok(crm.includes("nudgeCrmActivityLive(auth,"));
    const apiKeyRoutes = readSrc("../app/api-key-routes.ts");
    assert.ok(
      apiKeyRoutes.includes('entity: "api_key"'),
      "API key create/update/revoke must wake peer (api_keys twin)",
    );
    assert.ok(
      apiKeyRoutes.includes("/api/v1/api-keys/:id/rotate"),
      "API key rotate must exist and wake peer",
    );

    // Writer-side push + peer pull so contact/org updates are bidirectional.
    const nudge = readSrc("core-replication/nudge.ts");
    assert.ok(nudge.includes("scheduleTableReplicationPush"));
    assert.ok(
      nudge.includes("replicatedTablesForEntity"),
      "nudge must map entity → tables for contacts/organizations push+pull",
    );

    // Central choke-point: every record*RestSyncEvent wakes the peer so new
    // cloud REST routes cannot silently skip replication again — and publishes
    // workspace SSE on this core so open shells refresh without a hard reload.
    const syncLog = readSrc("sync-log.ts");
    assert.ok(syncLog.includes("notifyPeerOfEntityWrite"));
    assert.ok(syncLog.includes('reason: "rest-sync-event"'));
    assert.ok(
      syncLog.includes("publishWorkspaceUpdatedFromSyncEvent"),
      "recordRestEntitySyncEvent must publish workspace.updated for open shells",
    );

    const spaces = readSrc("../app/spaces-routes.ts");
    assert.ok(spaces.includes("wakeSpacesDocuments"));
    const spacesPublish = readSrc("../app/spaces-publish-routes.ts");
    assert.ok(spacesPublish.includes("wakeSpacePublish"));
  });
});
