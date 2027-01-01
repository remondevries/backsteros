import { createHash } from "node:crypto";

import { and, desc, eq, isNull } from "drizzle-orm";

import { db } from "../db/index.js";
import {
  chatConversations,
  chatMessages,
  contacts,
  workspaceIntegrationSecrets,
} from "../db/schema.js";
import { consumeApiKeyRateLimit } from "../lib/api-key-rate-limit.js";

/**
 * Tells a website visitor who handles their chat. There is no login, so the
 * visitor proves ownership with their Chatwoot contact key, which Chatwoot itself
 * checks against the conversation. Only a display name and photo ever leave here.
 */

export type ChatAssigneeRequest = {
  inbox: string;
  contactKey: string;
  conversationId: number;
};

export type ChatPerson = { contactId: string; name: string; hasPhoto: boolean };

export type ChatReplySender = { messageId: string; person: ChatPerson };

export type ChatAssigneeCandidate = {
  workspaceId: string;
  /** BacksterOS id of the conversation row. */
  conversationRowId: string;
  /** Chatwoot numeric inbox id. */
  inboxId: string | null;
  chatwootBaseUrl: string | null;
  assignee: ChatPerson | null;
};

export type ChatAssigneeResult =
  | {
      kind: "ok";
      workspaceId: string;
      assignee: ChatPerson | null;
      senders: ChatReplySender[];
    }
  | { kind: "not_found" }
  | { kind: "rate_limited"; retryAfterSec: number }
  | { kind: "unavailable" };

export type ChatAssigneeDeps = {
  findCandidates: (conversationId: number) => Promise<ChatAssigneeCandidate[]>;
  listSenders: (candidate: ChatAssigneeCandidate) => Promise<ChatReplySender[]>;
  fetch: typeof fetch;
  now: () => number;
};

const KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const PER_CHAT_RPM = 30;
/** Cap on ownership checks sent to Chatwoot, across all visitors. */
const CHATWOOT_CHECKS_RPM = 120;
const OWNERSHIP_TTL_MS = 10 * 60_000;
const OWNERSHIP_MAX_ENTRIES = 5_000;

const ownershipCache = new Map<string, number>();

export function resetChatAssigneeCacheForTests(): void {
  ownershipCache.clear();
}

export function parseChatAssigneeRequest(raw: string): ChatAssigneeRequest | null {
  if (raw.length > 1024) return null;
  try {
    const body = JSON.parse(raw) as Partial<ChatAssigneeRequest> | null;
    if (
      !body ||
      typeof body.inbox !== "string" ||
      !KEY_PATTERN.test(body.inbox) ||
      typeof body.contactKey !== "string" ||
      !KEY_PATTERN.test(body.contactKey) ||
      typeof body.conversationId !== "number" ||
      !Number.isSafeInteger(body.conversationId) ||
      body.conversationId <= 0
    ) {
      return null;
    }
    return {
      inbox: body.inbox,
      contactKey: body.contactKey,
      conversationId: body.conversationId,
    };
  } catch {
    return null;
  }
}

async function findCandidates(
  conversationId: number,
): Promise<ChatAssigneeCandidate[]> {
  const rows = await db
    .select({
      workspaceId: chatConversations.workspaceId,
      conversationRowId: chatConversations.id,
      inboxId: chatConversations.inboxId,
      chatwootBaseUrl: workspaceIntegrationSecrets.chatwootBaseUrl,
      contactId: contacts.id,
      name: contacts.name,
      portalAvatarStorageKey: contacts.portalAvatarStorageKey,
      avatarStorageKey: contacts.avatarStorageKey,
    })
    .from(chatConversations)
    .innerJoin(
      workspaceIntegrationSecrets,
      eq(workspaceIntegrationSecrets.workspaceId, chatConversations.workspaceId),
    )
    .leftJoin(
      contacts,
      and(
        eq(contacts.id, chatConversations.assigneeId),
        eq(contacts.workspaceId, chatConversations.workspaceId),
        isNull(contacts.deletedAt),
      ),
    )
    .where(
      and(
        eq(chatConversations.externalId, String(conversationId)),
        isNull(chatConversations.deletedAt),
      ),
    )
    .limit(5);
  return rows.map((row) => ({
    workspaceId: row.workspaceId,
    conversationRowId: row.conversationRowId,
    inboxId: row.inboxId,
    chatwootBaseUrl: row.chatwootBaseUrl,
    assignee:
      row.contactId && row.name?.trim()
        ? {
            contactId: row.contactId,
            name: row.name.trim(),
            hasPhoto: Boolean(
              row.portalAvatarStorageKey || row.avatarStorageKey,
            ),
          }
        : null,
  }));
}

/** Replies that were sent while someone was assigned, newest first. */
async function listSenders(
  candidate: ChatAssigneeCandidate,
): Promise<ChatReplySender[]> {
  const rows = await db
    .select({
      messageId: chatMessages.externalId,
      contactId: contacts.id,
      name: contacts.name,
      portalAvatarStorageKey: contacts.portalAvatarStorageKey,
      avatarStorageKey: contacts.avatarStorageKey,
    })
    .from(chatMessages)
    .innerJoin(
      contacts,
      and(
        eq(contacts.id, chatMessages.senderContactId),
        eq(contacts.workspaceId, chatMessages.workspaceId),
        isNull(contacts.deletedAt),
      ),
    )
    .where(
      and(
        eq(chatMessages.workspaceId, candidate.workspaceId),
        eq(chatMessages.conversationId, candidate.conversationRowId),
        eq(chatMessages.direction, "outgoing"),
        // Private notes are internal; never reveal that one exists.
        eq(chatMessages.private, false),
      ),
    )
    .orderBy(desc(chatMessages.createdAt))
    .limit(200);
  return rows
    .filter((row) => row.name.trim())
    .map((row) => ({
      messageId: row.messageId,
      person: {
        contactId: row.contactId,
        name: row.name.trim(),
        hasPhoto: Boolean(row.portalAvatarStorageKey || row.avatarStorageKey),
      },
    }));
}

const defaultDeps: ChatAssigneeDeps = {
  findCandidates,
  listSenders,
  fetch: (...args) => fetch(...args),
  now: () => Date.now(),
};

/** Remembers only successes, so a wrong key is never granted from cache. */
function rememberOwnership(key: string, now: number): void {
  if (ownershipCache.size >= OWNERSHIP_MAX_ENTRIES) {
    for (const [entry, expiresAt] of ownershipCache) {
      if (expiresAt <= now) ownershipCache.delete(entry);
    }
    if (ownershipCache.size >= OWNERSHIP_MAX_ENTRIES) ownershipCache.clear();
  }
  ownershipCache.set(key, now + OWNERSHIP_TTL_MS);
}

/** Chatwoot only returns the conversation when it belongs to this contact key. */
async function ownsConversation(
  request: ChatAssigneeRequest,
  candidate: ChatAssigneeCandidate,
  fetchImpl: typeof fetch,
): Promise<boolean | "unavailable"> {
  const baseUrl = candidate.chatwootBaseUrl?.trim().replace(/\/+$/, "");
  if (!baseUrl || !candidate.inboxId) return false;
  try {
    const response = await fetchImpl(
      `${baseUrl}/public/api/v1/inboxes/${encodeURIComponent(request.inbox)}/contacts/${encodeURIComponent(request.contactKey)}/conversations/${request.conversationId}`,
      {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (response.status >= 500 || response.status === 429) return "unavailable";
    if (!response.ok) return false;
    const body = (await response.json()) as {
      id?: unknown;
      inbox_id?: unknown;
    } | null;
    // Conversation numbers repeat between Chatwoot accounts; the inbox id does not.
    return (
      String(body?.id) === String(request.conversationId) &&
      String(body?.inbox_id) === candidate.inboxId
    );
  } catch {
    return "unavailable";
  }
}

export async function resolveChatAssignee(
  request: ChatAssigneeRequest,
  overrides: Partial<ChatAssigneeDeps> = {},
): Promise<ChatAssigneeResult> {
  const deps = { ...defaultDeps, ...overrides };
  const now = deps.now();
  const chatKey = createHash("sha256")
    .update(
      `${request.inbox}\n${request.contactKey}\n${request.conversationId}`,
    )
    .digest("hex");

  const perChat = consumeApiKeyRateLimit(
    `chat-assignee:${chatKey}`,
    { enabled: true, rpm: PER_CHAT_RPM, windowMs: 60_000 },
    now,
  );
  if (!perChat.ok) {
    return { kind: "rate_limited", retryAfterSec: perChat.retryAfterSec };
  }

  let unavailable = false;
  for (const candidate of await deps.findCandidates(request.conversationId)) {
    const cacheKey = `${candidate.workspaceId}:${chatKey}`;
    if ((ownershipCache.get(cacheKey) ?? 0) <= now) {
      const checks = consumeApiKeyRateLimit(
        "chat-assignee:chatwoot-checks",
        { enabled: true, rpm: CHATWOOT_CHECKS_RPM, windowMs: 60_000 },
        now,
      );
      if (!checks.ok) {
        return { kind: "rate_limited", retryAfterSec: checks.retryAfterSec };
      }
      const owned = await ownsConversation(request, candidate, deps.fetch);
      if (owned === "unavailable") unavailable = true;
      if (owned !== true) continue;
      rememberOwnership(cacheKey, now);
    }
    return {
      kind: "ok",
      workspaceId: candidate.workspaceId,
      assignee: candidate.assignee,
      senders: await deps.listSenders(candidate),
    };
  }
  return { kind: unavailable ? "unavailable" : "not_found" };
}
