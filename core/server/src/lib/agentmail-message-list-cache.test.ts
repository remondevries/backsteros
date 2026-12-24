import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";

import { AgentMailClient } from "./agentmail-client.js";
import { resolveEmailReplyTemplates } from "./email-reply-assembler.js";
import {
  clearAgentMailMessageListCache,
  getAgentMailMessageListCacheGeneration,
  invalidateAgentMailMessageListCache,
  listWithAgentMailMessageListCache,
  peekAgentMailMessageListCache,
  writeAgentMailMessageListCache,
} from "./agentmail-message-list-cache.js";
import {
  agentMailDraftLifecycleDeps,
  updateAgentMailDraft,
  upsertEmailComposeDraft,
} from "../services/agentmail-settings.js";

// Draft footer overrides live in Postgres; unit tests keep them in memory.
const draftSignOffs = new Map<string, string>();
beforeEach(() => {
  draftSignOffs.clear();
  mock.method(
    agentMailDraftLifecycleDeps,
    "loadDraftSignOff",
    async (_workspaceId: string, draftId: string) => draftSignOffs.get(draftId) ?? null,
  );
  mock.method(
    agentMailDraftLifecycleDeps,
    "saveDraftSignOff",
    async (_workspaceId: string, _inboxId: string, draftId: string, value: string | null) => {
      if (value === null) draftSignOffs.delete(draftId);
      else draftSignOffs.set(draftId, value);
    },
  );
});


const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..");

function readSrc(relativeFromSrc: string): string {
  return readFileSync(join(srcRoot, relativeFromSrc), "utf8");
}

describe("agentmail-message-list-cache", () => {
  beforeEach(() => {
    clearAgentMailMessageListCache();
  });

  afterEach(() => {
    mock.restoreAll();
  });

  it("stores and peeks a list payload", () => {
    writeAgentMailMessageListCache("ws", "exclude", [{ id: "m1" }]);
    assert.deepEqual(peekAgentMailMessageListCache("ws", "exclude"), [
      { id: "m1" },
    ]);
    assert.equal(peekAgentMailMessageListCache("ws", "only"), null);
  });

  it("invalidates every mode for the workspace", () => {
    writeAgentMailMessageListCache("ws", "exclude", [1]);
    writeAgentMailMessageListCache("ws", "only", [2]);
    writeAgentMailMessageListCache("other", "exclude", [3]);
    invalidateAgentMailMessageListCache("ws");
    assert.equal(peekAgentMailMessageListCache("ws", "exclude"), null);
    assert.equal(peekAgentMailMessageListCache("ws", "only"), null);
    assert.deepEqual(peekAgentMailMessageListCache("other", "exclude"), [3]);
  });

  it("returns local cached list without waiting on AgentMail", async () => {
    writeAgentMailMessageListCache("ws", "exclude", [{ id: "cached" }]);

    let fetchStarted = false;
    let resolveFetch: ((value: { id: string }[]) => void) | null = null;
    const hangingFresh = new Promise<{ id: string }[]>((resolve) => {
      fetchStarted = true;
      resolveFetch = resolve;
    });

    const started = Date.now();
    const result = await listWithAgentMailMessageListCache({
      workspaceId: "ws",
      mode: "exclude",
      fetchFresh: () => hangingFresh,
    });
    const elapsedMs = Date.now() - started;

    assert.deepEqual(result, [{ id: "cached" }]);
    assert.ok(elapsedMs < 50, `expected instant cache hit, took ${elapsedMs}ms`);
    assert.equal(fetchStarted, true);

    resolveFetch?.([{ id: "fresh" }]);
    await hangingFresh;
  });

  it("awaits AgentMail on a cold cache, then serves the next call from local", async () => {
    let calls = 0;
    const fetchFresh = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 5));
      return [{ id: `n${calls}` }];
    };

    const first = await listWithAgentMailMessageListCache({
      workspaceId: "ws",
      mode: "exclude",
      fetchFresh,
    });
    assert.deepEqual(first, [{ id: "n1" }]);
    assert.equal(calls, 1);

    const second = await listWithAgentMailMessageListCache({
      workspaceId: "ws",
      mode: "exclude",
      fetchFresh,
    });
    assert.deepEqual(second, [{ id: "n1" }]);
    assert.ok(calls >= 1);
  });

  it("rejects a stale in-flight background refresh after invalidate", async () => {
    writeAgentMailMessageListCache("ws", "exclude", [{ id: "stale" }]);

    let resolveFetch: ((value: { id: string }[]) => void) | null = null;
    const hangingFresh = new Promise<{ id: string }[]>((resolve) => {
      resolveFetch = resolve;
    });

    const hit = await listWithAgentMailMessageListCache({
      workspaceId: "ws",
      mode: "exclude",
      fetchFresh: () => hangingFresh,
    });
    assert.deepEqual(hit, [{ id: "stale" }]);

    const genBefore = getAgentMailMessageListCacheGeneration("ws");
    invalidateAgentMailMessageListCache("ws");
    assert.equal(
      getAgentMailMessageListCacheGeneration("ws"),
      genBefore + 1,
    );
    assert.equal(peekAgentMailMessageListCache("ws", "exclude"), null);
    assert.equal(peekAgentMailMessageListCache("ws", "only"), null);

    resolveFetch?.([{ id: "from-before-mutation" }]);
    await hangingFresh;
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(
      peekAgentMailMessageListCache("ws", "exclude"),
      null,
      "stale in-flight refresh must not repopulate the cache",
    );

    const current = await listWithAgentMailMessageListCache({
      workspaceId: "ws",
      mode: "exclude",
      fetchFresh: async () => [{ id: "after-mutation" }],
    });
    assert.deepEqual(current, [{ id: "after-mutation" }]);
    assert.deepEqual(peekAgentMailMessageListCache("ws", "exclude"), [
      { id: "after-mutation" },
    ]);
  });

  const listMutations = [
    "read",
    "unread",
    "triage/status",
    "label change",
    "send",
    "reply",
    "forward",
    "inbound webhook",
    "delete",
  ] as const;

  for (const action of listMutations) {
    it(`${action}: next list call returns current data after invalidate`, async () => {
      writeAgentMailMessageListCache("ws", "exclude", [{ id: "stale-row" }]);
      writeAgentMailMessageListCache("ws", "only", [{ id: "stale-notif" }]);

      // Same invalidate every list-affecting write path calls.
      invalidateAgentMailMessageListCache("ws");

      assert.equal(peekAgentMailMessageListCache("ws", "exclude"), null);
      assert.equal(peekAgentMailMessageListCache("ws", "only"), null);

      let agentMailCalls = 0;
      const listed = await listWithAgentMailMessageListCache({
        workspaceId: "ws",
        mode: "exclude",
        fetchFresh: async () => {
          agentMailCalls += 1;
          return [{ id: `fresh-after-${action}` }];
        },
      });

      assert.equal(agentMailCalls, 1);
      assert.deepEqual(listed, [{ id: `fresh-after-${action}` }]);
      assert.deepEqual(peekAgentMailMessageListCache("ws", "exclude"), [
        { id: `fresh-after-${action}` },
      ]);
    });
  }

  it("wires invalidateAgentMailMessageListCache into every list-affecting write path", () => {
    const messages = readSrc("services/agentmail-settings/messages.ts");
    assert.match(
      messages,
      /export async function markAgentMailMessageRead[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      messages,
      /export async function markAgentMailMessageUnread[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      messages,
      /export async function syncAgentMailEmailStatusLabel[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      messages,
      /invalidateAgentMailMessageListCache\(workspaceId\)/,
    );

    const sendLifecycle = readSrc(
      "services/agentmail-settings/send-lifecycle.ts",
    );
    assert.match(
      sendLifecycle,
      /export async function sendAgentMailDraft[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      sendLifecycle,
      /export async function startEmailAgentDraft[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );

    const webhook = readSrc("lib/agentmail-webhook.ts");
    assert.match(
      webhook,
      /invalidateAgentMailMessageListCache\(matched\.workspaceId\)/,
    );

    const emailThreads = readSrc("services/email-threads.ts");
    assert.match(emailThreads, /invalidateAgentMailMessageListCache\(workspaceId\)/);
    assert.match(emailThreads, /emailThreadPatchAffectsList/);
    assert.match(
      emailThreads,
      /export async function deleteEmailThreadLocal[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      emailThreads,
      /export async function deleteEmailThreadLeaderAware[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );

    const drafts = readSrc("services/agentmail-settings/drafts.ts");
    assert.match(
      drafts,
      /export async function upsertEmailConceptReply[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      drafts,
      /export async function upsertEmailComposeDraft[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      drafts,
      /export async function updateAgentMailDraft[\s\S]*?Header-only PATCH[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)[\s\S]*?return mapDraftDetailForApi/,
    );
    assert.match(
      drafts,
      /export async function updateAgentMailDraft[\s\S]*?draftBodyPayload[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      drafts,
      /export async function addAgentMailDraftAttachment[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      drafts,
      /export async function removeAgentMailDraftAttachment[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );
    assert.match(
      drafts,
      /export async function deleteAgentMailDraft[\s\S]*?invalidateAgentMailMessageListCache\(workspaceId\)/,
    );

    const powersyncBatch = readSrc("services/sync/powersync-batch.ts");
    assert.match(
      powersyncBatch,
      /email_thread[\s\S]*?invalidateAgentMailMessageListCache/,
    );

    const emailRoutes = readSrc("app/email-routes.ts");
    assert.match(emailRoutes, /invalidateAgentMailMessageListCache/);
  });

  function stubComposeDraftUpdate(draft: {
    inboxId: string;
    draftId: string;
    subject: string;
    text: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
  }) {
    const templates = resolveEmailReplyTemplates({
      greetingTemplateEn: "Hi {firstName},",
      signOffTemplateEn: "Best,\n{name}",
      signOffName: "Remon",
    });
    let current = {
      inboxId: draft.inboxId,
      draftId: draft.draftId,
      subject: draft.subject,
      preview: null,
      text: draft.text,
      html: null as string | null,
      inReplyTo: null as string | null,
      clientId: "bsh-compose-cache",
      to: [...draft.to],
      cc: [...(draft.cc ?? [])],
      bcc: [...(draft.bcc ?? [])],
      attachments: [] as [],
      updatedAt: "2026-11-30T12:00:00.000Z",
      createdAt: "2026-11-30T12:00:00.000Z",
    };
    mock.method(agentMailDraftLifecycleDeps, "getCredentials", async () => ({
      apiKey: "am_test_fake_key",
      inboxId: draft.inboxId,
      inboxIds: [draft.inboxId],
    }));
    mock.method(agentMailDraftLifecycleDeps, "getTemplates", async () => templates);
    mock.method(agentMailDraftLifecycleDeps, "resolveSignOffAvatar", async () => null);
    mock.method(agentMailDraftLifecycleDeps, "resolveContactByEmail", async () => null);
    mock.method(agentMailDraftLifecycleDeps, "getOrCreateThread", async () => ({
      id: "meta",
      inboxId: draft.inboxId,
      threadKey: `draft:${draft.draftId}`,
      number: 1,
      displayId: "E-1",
      status: "concept",
      priority: 0,
      dueDate: null,
      organizationId: null,
      contactId: null,
      assigneeId: null,
      projectId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    mock.method(agentMailDraftLifecycleDeps, "patchThread", async () => null);
    mock.method(AgentMailClient.prototype, "listInboxes", async () => [
      { inboxId: draft.inboxId, email: "remon@example.com", displayName: null },
    ]);
    mock.method(AgentMailClient.prototype, "getDraft", async () => current);
    const updatePayloads: Record<string, unknown>[] = [];
    mock.method(
      AgentMailClient.prototype,
      "updateDraft",
      async (
        _inboxId: string,
        _draftId: string,
        body: Record<string, unknown>,
      ) => {
        updatePayloads.push(body);
        current = {
          ...current,
          ...(body.to ? { to: body.to as string[] } : {}),
          ...(body.cc ? { cc: body.cc as string[] } : {}),
          ...(body.bcc ? { bcc: body.bcc as string[] } : {}),
          ...(body.subject !== undefined
            ? { subject: String(body.subject) }
            : {}),
          ...(body.text !== undefined ? { text: String(body.text) } : {}),
          ...(body.html !== undefined
            ? { html: body.html == null ? null : String(body.html) }
            : {}),
        };
        return current;
      },
    );
    return { updatePayloads, getDraft: () => current };
  }

  async function assertListCacheMissAfterDraftWrite(workspaceId: string, freshId: string) {
    assert.equal(peekAgentMailMessageListCache(workspaceId, "exclude"), null);
    assert.equal(peekAgentMailMessageListCache(workspaceId, "only"), null);

    let agentMailCalls = 0;
    const listed = await listWithAgentMailMessageListCache({
      workspaceId,
      mode: "exclude",
      fetchFresh: async () => {
        agentMailCalls += 1;
        return [{ id: freshId }];
      },
    });
    assert.equal(agentMailCalls, 1, "next list after draft write must be a cache miss");
    assert.deepEqual(listed, [{ id: freshId }]);
  }

  it("upsertEmailComposeDraft invalidates list cache so the next list call fetches fresh data", async () => {
    const workspaceId = "ws_compose_cache";
    writeAgentMailMessageListCache(workspaceId, "exclude", [
      { id: "stale-before-draft" },
    ]);
    writeAgentMailMessageListCache(workspaceId, "only", [
      { id: "stale-notif" },
    ]);
    const genBefore = getAgentMailMessageListCacheGeneration(workspaceId);

    const templates = resolveEmailReplyTemplates({
      greetingTemplateEn: "Hi {firstName},",
      signOffTemplateEn: "Best,\n{name}",
      signOffName: "Remon",
    });
    mock.method(agentMailDraftLifecycleDeps, "getCredentials", async () => ({
      apiKey: "am_test_fake_key",
      inboxId: "inbox_1",
      inboxIds: ["inbox_1"],
    }));
    mock.method(agentMailDraftLifecycleDeps, "getTemplates", async () => templates);
    mock.method(agentMailDraftLifecycleDeps, "resolveSignOffAvatar", async () => null);
    mock.method(agentMailDraftLifecycleDeps, "resolveContactByEmail", async () => null);
    mock.method(agentMailDraftLifecycleDeps, "getOrCreateThread", async () => ({
      id: "meta",
      inboxId: "inbox_1",
      threadKey: "draft:draft_new",
      number: 1,
      displayId: "E-1",
      status: "concept",
      priority: 0,
      dueDate: null,
      organizationId: null,
      contactId: null,
      assigneeId: null,
      projectId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    mock.method(agentMailDraftLifecycleDeps, "patchThread", async () => null);
    mock.method(AgentMailClient.prototype, "listDrafts", async () => []);
    mock.method(
      AgentMailClient.prototype,
      "createDraft",
      async (_inboxId: string, payload: Record<string, unknown>) => ({
        inboxId: "inbox_1",
        draftId: "draft_new",
        subject: String(payload.subject ?? ""),
        preview: null,
        text: String(payload.text ?? ""),
        html: payload.html ? String(payload.html) : null,
        inReplyTo: null,
        clientId: String(payload.client_id ?? ""),
        to: (payload.to as string[]) ?? [],
        cc: (payload.cc as string[]) ?? [],
        bcc: (payload.bcc as string[]) ?? [],
        attachments: [],
        updatedAt: "2026-11-30T12:00:00.000Z",
        createdAt: "2026-11-30T12:00:00.000Z",
      }),
    );

    const saved = await upsertEmailComposeDraft(workspaceId, "inbox_1", {
      to: "ada@example.com",
      subject: "Hello Ada",
      body: "Quick note.",
      wrap: false,
    });
    assert.equal(saved.draftId, "draft_new");

    // Compose save must clear the workspace list cache (not wait for TTL).
    assert.equal(peekAgentMailMessageListCache(workspaceId, "exclude"), null);
    assert.equal(peekAgentMailMessageListCache(workspaceId, "only"), null);
    assert.ok(
      getAgentMailMessageListCacheGeneration(workspaceId) > genBefore,
      "generation should bump so stale in-flight refreshes cannot win",
    );

    let agentMailCalls = 0;
    const listed = await listWithAgentMailMessageListCache({
      workspaceId,
      mode: "exclude",
      fetchFresh: async () => {
        agentMailCalls += 1;
        return [{ id: "draft_new", subject: "Hello Ada" }];
      },
    });

    assert.equal(agentMailCalls, 1, "next list after compose save must be a cache miss");
    assert.deepEqual(listed, [{ id: "draft_new", subject: "Hello Ada" }]);
    assert.deepEqual(peekAgentMailMessageListCache(workspaceId, "exclude"), [
      { id: "draft_new", subject: "Hello Ada" },
    ]);
  });

  it("updateAgentMailDraft recipients-only (headers path) invalidates list cache", async () => {
    const workspaceId = "ws_headers_recipients";
    writeAgentMailMessageListCache(workspaceId, "exclude", [{ id: "stale" }]);
    writeAgentMailMessageListCache(workspaceId, "only", [{ id: "stale-notif" }]);
    const genBefore = getAgentMailMessageListCacheGeneration(workspaceId);

    const { updatePayloads } = stubComposeDraftUpdate({
      inboxId: "inbox_1",
      draftId: "draft_hdr",
      subject: "Hello Ada",
      text: "Quick note.",
      to: ["ada@example.com"],
      cc: [],
    });

    await updateAgentMailDraft(workspaceId, "inbox_1", "draft_hdr", {
      cc: ["bob@example.com"],
    });

    assert.equal(updatePayloads.length, 1);
    assert.deepEqual(updatePayloads[0]?.cc, ["bob@example.com"]);
    assert.equal(
      "text" in (updatePayloads[0] ?? {}),
      false,
      "recipients-only must stay on headers-only updateDraft",
    );
    assert.ok(
      getAgentMailMessageListCacheGeneration(workspaceId) > genBefore,
      "generation should bump after headers-only recipients save",
    );
    await assertListCacheMissAfterDraftWrite(workspaceId, "draft_hdr");
  });

  it("updateAgentMailDraft subject-only (headers path) invalidates list cache", async () => {
    const workspaceId = "ws_headers_subject";
    writeAgentMailMessageListCache(workspaceId, "exclude", [{ id: "stale" }]);
    writeAgentMailMessageListCache(workspaceId, "only", [{ id: "stale-notif" }]);
    const genBefore = getAgentMailMessageListCacheGeneration(workspaceId);

    const { updatePayloads } = stubComposeDraftUpdate({
      inboxId: "inbox_1",
      draftId: "draft_subj",
      subject: "Old subject",
      text: "Quick note.",
      to: ["ada@example.com"],
    });

    await updateAgentMailDraft(workspaceId, "inbox_1", "draft_subj", {
      subject: "New subject",
    });

    assert.equal(updatePayloads.length, 1);
    assert.equal(updatePayloads[0]?.subject, "New subject");
    assert.equal(
      "text" in (updatePayloads[0] ?? {}),
      false,
      "subject-only must stay on headers-only updateDraft",
    );
    assert.ok(
      getAgentMailMessageListCacheGeneration(workspaceId) > genBefore,
      "generation should bump after headers-only subject save",
    );
    await assertListCacheMissAfterDraftWrite(workspaceId, "draft_subj");
  });
});
