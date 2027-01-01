import { and, asc, desc, eq, gte, isNull, ne } from "drizzle-orm";

import type {
  ChatConversation,
  ChatConversationDetail,
  ChatConversationsList,
  ChatMessage,
  ChatSyncResult,
  CreateChatMessageInput,
  ListChatConversationsQuery,
  UpdateChatConversationInput,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import {
  chatConversations,
  chatMessages,
  chatWebhookEvents,
  contacts,
  type DbChatConversation,
  type DbChatMessage,
} from "../db/schema.js";
import { publishChatTyping, publishChatUpdated } from "../lib/chat-events.js";
import { chatMessageIdFor, newId } from "../lib/crypto.js";
import {
  ChatwootApiError,
  type ChatwootContactSummary,
  type ChatwootConversationSummary,
  type ChatwootMessageSummary,
  chatwootAsRecord,
  chatwootAsString,
  chatwootUnixOrIsoToIso,
  mapChatwootMessageType,
  parseChatwootConversationFromWebhookPayload,
  parseChatwootMessagePayload,
  xUserIdFromChatwootFields,
} from "../lib/chatwoot-client.js";
import {
  extractChatwootDeliveryId,
  parseChatwootWebhookPayload,
  verifyChatwootWebhookSignature,
  type ChatwootWebhookHeaders,
} from "../lib/chatwoot-webhook.js";
import {
  mergeTelegramIdentityOnContact,
  normalizeTelegramChatId,
  resolveTelegramIdentityFromChatwoot,
} from "../lib/telegram-contact-identity.js";
import {
  createChatwootClient,
  getChatwootCredentials,
  listChatwootWebhookSecrets,
  type ChatwootWebhookSecretRow,
} from "./chatwoot-settings.js";
import { notifyPeerOfEntityWrite } from "./core-replication/nudge.js";

function nudgeChatTwin(
  workspaceId: string,
  conversationId: string,
  reason: string,
): void {
  notifyPeerOfEntityWrite({
    workspaceId,
    entity: "chat_conversation",
    entityId: conversationId,
    reason,
    operation: "upsert",
  });
}

const STATUS_SET = new Set(["open", "resolved", "pending", "snoozed"]);

function normalizeStatus(raw: string | null | undefined): string {
  const value = (raw ?? "open").trim().toLowerCase();
  return STATUS_SET.has(value) ? value : "open";
}

/**
 * Decide whether to copy a Chatwoot numeric X id onto a linked BacksterOS
 * contact. Never overwrites a differing existing value.
 */
export function resolveContactXUserIdFill(
  existingXUserId: string | null | undefined,
  chatwootContact: Pick<
    ChatwootContactSummary,
    "identifier" | "xUserId" | "customAttributes"
  >,
): { action: "set"; value: string } | { action: "skip" } {
  const incoming = xUserIdFromChatwootFields({
    identifier: chatwootContact.identifier,
    customAttributes: chatwootContact.customAttributes ?? null,
  }) ?? (chatwootContact.xUserId?.trim().match(/^\d{1,32}$/)
    ? chatwootContact.xUserId.trim()
    : null);
  if (!incoming) return { action: "skip" };
  const current = existingXUserId?.trim() ?? "";
  if (current && /^\d{1,32}$/.test(current) && current !== incoming) {
    return { action: "skip" };
  }
  if (current === incoming) return { action: "skip" };
  return { action: "set", value: incoming };
}

/**
 * When a conversation is linked to a BacksterOS contact, fill `x_user_id`
 * from Chatwoot custom_attributes / numeric identifier (never overwrite).
 */
export async function fillLinkedContactXUserIdFromChatwoot(
  workspaceId: string,
  conversation: Pick<DbChatConversation, "contactId">,
  chatwootContact: Pick<
    ChatwootContactSummary,
    "identifier" | "xUserId" | "customAttributes"
  >,
): Promise<boolean> {
  const contactId = conversation.contactId?.trim();
  if (!contactId) return false;
  const [row] = await db
    .select({ id: contacts.id, xUserId: contacts.xUserId })
    .from(contacts)
    .where(
      and(
        eq(contacts.workspaceId, workspaceId),
        eq(contacts.id, contactId),
        isNull(contacts.deletedAt),
      ),
    )
    .limit(1);
  if (!row) return false;
  const decision = resolveContactXUserIdFill(row.xUserId, chatwootContact);
  if (decision.action !== "set") return false;
  await db
    .update(contacts)
    .set({ xUserId: decision.value, updatedAt: new Date() })
    .where(
      and(
        eq(contacts.workspaceId, workspaceId),
        eq(contacts.id, contactId),
        isNull(contacts.deletedAt),
      ),
    );
  return true;
}

/**
 * When a Telegram inbound message lands on a linked contact, persist chat_id
 * + @username (t.me link) so later agent starts work after the conversation
 * row is deleted. Never overwrites a differing stored chat_id.
 */
export async function fillLinkedContactTelegramFromChatwoot(
  workspaceId: string,
  conversation: Pick<
    DbChatConversation,
    "contactId" | "channelType" | "contactUsername"
  >,
  chatwootContact: Pick<
    ChatwootContactSummary,
    "username" | "telegramChatId" | "identifier"
  >,
): Promise<boolean> {
  const channel = (conversation.channelType ?? "").toLowerCase();
  if (!channel.includes("telegram")) return false;
  const contactId = conversation.contactId?.trim();
  if (!contactId) return false;

  const identity = resolveTelegramIdentityFromChatwoot({
    username: chatwootContact.username,
    telegramChatId: chatwootContact.telegramChatId,
    inboxSourceId:
      chatwootContact.telegramChatId ||
      conversation.contactUsername ||
      chatwootContact.identifier,
  });
  // Prefer a numeric conversation username / identifier as chat_id when the
  // handle-preferring username field is an @name.
  const chatId =
    identity.chatId ||
    normalizeTelegramChatId(conversation.contactUsername);

  const [row] = await db
    .select({
      id: contacts.id,
      telegramChatId: contacts.telegramChatId,
      socialAccounts: contacts.socialAccounts,
    })
    .from(contacts)
    .where(
      and(
        eq(contacts.workspaceId, workspaceId),
        eq(contacts.id, contactId),
        isNull(contacts.deletedAt),
      ),
    )
    .limit(1);
  if (!row) return false;

  let chatIdTakenByOtherContact = false;
  if (chatId && !normalizeTelegramChatId(row.telegramChatId)) {
    const [other] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(
        and(
          eq(contacts.workspaceId, workspaceId),
          eq(contacts.telegramChatId, chatId),
          ne(contacts.id, contactId),
          isNull(contacts.deletedAt),
        ),
      )
      .limit(1);
    chatIdTakenByOtherContact = Boolean(other);
  }

  const merged = mergeTelegramIdentityOnContact({
    telegramChatId: row.telegramChatId,
    socialAccounts: row.socialAccounts,
    nextChatId: chatId,
    nextUsername: identity.username,
    chatIdTakenByOtherContact,
  });
  if (!merged.changed) return false;

  await db
    .update(contacts)
    .set({
      telegramChatId: merged.telegramChatId,
      socialAccounts: merged.socialAccounts,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(contacts.workspaceId, workspaceId),
        eq(contacts.id, contactId),
        isNull(contacts.deletedAt),
      ),
    );
  return true;
}

function toIso(value: Date | null | undefined): string | null {
  if (!value) return null;
  return value.toISOString();
}

function mapConversation(row: DbChatConversation): ChatConversation {
  const priority = Number.isFinite(row.priority)
    ? Math.min(4, Math.max(0, Math.trunc(row.priority)))
    : 0;
  return {
    id: row.id,
    externalId: row.externalId,
    inboxId: row.inboxId,
    inboxName: row.inboxName,
    channelType: row.channelType,
    status: normalizeStatus(row.status) as ChatConversation["status"],
    contactName: row.contactName,
    contactEmail: row.contactEmail,
    contactPhone: row.contactPhone,
    contactUsername: row.contactUsername ?? null,
    contactAvatarUrl: row.contactAvatarUrl,
    contactId: row.contactId ?? null,
    organizationId: row.organizationId ?? null,
    lastMessagePreview: row.lastMessagePreview,
    lastActivityAt: toIso(row.lastActivityAt),
    unread: row.unread,
    assigneeId: row.assigneeId ?? null,
    priority,
    dueDate: toIso(row.dueDate),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapMessage(row: DbChatMessage): ChatMessage {
  const direction =
    row.direction === "outgoing" || row.direction === "activity"
      ? row.direction
      : "incoming";
  return {
    id: row.id,
    conversationId: row.conversationId,
    externalId: row.externalId,
    direction,
    content: row.content,
    contentType: row.contentType,
    senderName: row.senderName,
    private: row.private,
    createdAt: row.createdAt.toISOString(),
  };
}

async function findConversationByExternalId(
  workspaceId: string,
  externalId: string,
): Promise<DbChatConversation | null> {
  // Include soft-deleted rows — unique (workspace, external_id) still holds,
  // and sync/webhooks must revive the row instead of inserting a duplicate.
  const [row] = await db
    .select()
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.workspaceId, workspaceId),
        eq(chatConversations.externalId, externalId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function upsertConversationFromChatwoot(
  workspaceId: string,
  summary: ChatwootConversationSummary,
  options?: {
    inboxName?: string | null;
    markUnread?: boolean;
    lastMessagePreview?: string | null;
    /** Clear soft-delete (e.g. new incoming message after local delete). */
    reviveDeleted?: boolean;
  },
): Promise<{ conversation: DbChatConversation; created: boolean }> {
  const existing = await findConversationByExternalId(workspaceId, summary.id);
  const now = new Date();
  const lastActivityAt = summary.lastActivityAt
    ? new Date(summary.lastActivityAt)
    : now;
  const unread =
    options?.markUnread === true
      ? true
      : options?.markUnread === false
        ? false
        : summary.unreadCount > 0;
  const preview =
    options?.lastMessagePreview ?? summary.lastMessagePreview ?? null;

  if (existing) {
    const [updated] = await db
      .update(chatConversations)
      .set({
        inboxId: summary.inboxId,
        inboxName: options?.inboxName ?? existing.inboxName,
        channelType: summary.channelType ?? existing.channelType,
        status: normalizeStatus(summary.status),
        contactName: summary.contact.name ?? existing.contactName,
        contactEmail: summary.contact.email ?? existing.contactEmail,
        contactPhone: summary.contact.phone ?? existing.contactPhone,
        // Thin webhooks often send username as "" — keep any stored handle.
        contactUsername:
          summary.contact.username?.trim() || existing.contactUsername,
        contactAvatarUrl:
          summary.contact.avatarUrl ?? existing.contactAvatarUrl,
        lastMessagePreview: preview ?? existing.lastMessagePreview,
        lastActivityAt,
        unread,
        updatedAt: now,
        // Keep local deletes until a new message explicitly revives the row.
        deletedAt: options?.reviveDeleted ? null : existing.deletedAt,
      })
      .where(eq(chatConversations.id, existing.id))
      .returning();
    return { conversation: updated!, created: false };
  }

  const id = newId();
  const [created] = await db
    .insert(chatConversations)
    .values({
      id,
      workspaceId,
      externalId: summary.id,
      inboxId: summary.inboxId,
      inboxName: options?.inboxName ?? null,
      channelType: summary.channelType,
      status: normalizeStatus(summary.status),
      contactName: summary.contact.name,
      contactEmail: summary.contact.email,
      contactPhone: summary.contact.phone,
      contactUsername: summary.contact.username,
      contactAvatarUrl: summary.contact.avatarUrl,
      lastMessagePreview: preview,
      lastActivityAt,
      unread,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return { conversation: created!, created: true };
}

export async function upsertMessageFromChatwoot(
  workspaceId: string,
  conversationId: string,
  summary: ChatwootMessageSummary,
  /** Omit when unknown (webhook, sync), so a stored sender is kept. */
  options?: { senderContactId?: string | null },
): Promise<{ message: DbChatMessage; created: boolean }> {
  const sender =
    options?.senderContactId === undefined
      ? {}
      : { senderContactId: options.senderContactId };
  const [existing] = await db
    .select()
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.workspaceId, workspaceId),
        eq(chatMessages.externalId, summary.id),
      ),
    )
    .limit(1);

  const createdAt = new Date(summary.createdAt);
  const direction = summary.messageType;
  if (existing) {
    // Always re-link conversationId — webhook bugs may have attached the
    // message to a wrong/deleted conversation; sync must move it.
    const [updated] = await db
      .update(chatMessages)
      .set({
        conversationId,
        content: summary.content,
        contentType: summary.contentType,
        direction,
        senderName: summary.senderName,
        ...sender,
        private: summary.private,
        updatedAt: new Date(),
      })
      .where(eq(chatMessages.id, existing.id))
      .returning();
    return { message: updated!, created: false };
  }

  const [created] = await db
    .insert(chatMessages)
    .values({
      // Stable per provider message: webhook (cloud) and sync (local) can
      // both ingest it; random ids forked it on chat_messages_workspace_external_uidx.
      id: chatMessageIdFor(workspaceId, summary.id),
      workspaceId,
      conversationId,
      externalId: summary.id,
      direction,
      content: summary.content,
      contentType: summary.contentType,
      senderName: summary.senderName,
      ...sender,
      private: summary.private,
      createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
      updatedAt: new Date(),
    })
    .returning();
  const message = created!;
  // OS-146: notify agent message webhooks for new inbound/outbound chat messages.
  if (direction === "incoming" || direction === "outgoing") {
    if (!summary.private) {
      void import("./agent-message-webhooks.js").then(
        ({ notifyAgentMessageWebhooks }) => {
          notifyAgentMessageWebhooks({
            event: "chat.message",
            direction: direction === "incoming" ? "inbound" : "outbound",
            workspaceId,
            conversationId,
            messageId: message.id,
            channel: null,
            contentPreview: summary.content?.slice(0, 280) ?? null,
            timestamp: new Date().toISOString(),
          });
        },
      );
    }
  }
  return { message, created: true };
}

export async function listChatConversations(
  workspaceId: string,
  query: ListChatConversationsQuery = {},
): Promise<ChatConversationsList> {
  const limit = query.limit ?? 50;
  const conditions = [
    eq(chatConversations.workspaceId, workspaceId),
    isNull(chatConversations.deletedAt),
  ];
  if (query.status) {
    conditions.push(eq(chatConversations.status, query.status));
  }
  if (query.updatedSince) {
    conditions.push(gte(chatConversations.lastActivityAt, query.updatedSince));
  }
  const rows = await db
    .select()
    .from(chatConversations)
    .where(and(...conditions))
    .orderBy(desc(chatConversations.lastActivityAt))
    .limit(limit);
  return { conversations: rows.map(mapConversation) };
}

export async function getChatConversation(
  workspaceId: string,
  conversationId: string,
): Promise<ChatConversationDetail | null> {
  const [row] = await db
    .select()
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.workspaceId, workspaceId),
        eq(chatConversations.id, conversationId),
        isNull(chatConversations.deletedAt),
      ),
    )
    .limit(1);
  if (!row) return null;

  const messages = await db
    .select()
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.workspaceId, workspaceId),
        eq(chatMessages.conversationId, conversationId),
      ),
    )
    .orderBy(asc(chatMessages.createdAt));

  // Opening a thread clears unread.
  if (row.unread) {
    await db
      .update(chatConversations)
      .set({ unread: false, updatedAt: new Date() })
      .where(eq(chatConversations.id, row.id));
    row.unread = false;
  }

  return {
    ...mapConversation(row),
    messages: messages.map(mapMessage),
  };
}

export type CreateChatMessageDeps = {
  getChatwootCredentials: typeof getChatwootCredentials;
  createChatwootClient: typeof createChatwootClient;
  loadConversation: (
    workspaceId: string,
    conversationId: string,
  ) => Promise<{
    id: string;
    externalId: string;
    assigneeId?: string | null;
  } | null>;
  upsertMessageFromChatwoot: typeof upsertMessageFromChatwoot;
  touchConversation: (
    conversationId: string,
    patch: {
      lastMessagePreview: string;
      lastActivityAt: Date;
    },
  ) => Promise<void>;
  publishChatUpdated: typeof publishChatUpdated;
  nudgeChatTwin: typeof nudgeChatTwin;
};

const defaultCreateChatMessageDeps: CreateChatMessageDeps = {
  getChatwootCredentials,
  createChatwootClient,
  loadConversation: async (workspaceId, conversationId) => {
    const [conversation] = await db
      .select({
        id: chatConversations.id,
        externalId: chatConversations.externalId,
        assigneeId: chatConversations.assigneeId,
      })
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.workspaceId, workspaceId),
          eq(chatConversations.id, conversationId),
          isNull(chatConversations.deletedAt),
        ),
      )
      .limit(1);
    return conversation ?? null;
  },
  upsertMessageFromChatwoot,
  touchConversation: async (conversationId, patch) => {
    await db
      .update(chatConversations)
      .set({
        lastMessagePreview: patch.lastMessagePreview,
        lastActivityAt: patch.lastActivityAt,
        unread: false,
        updatedAt: new Date(),
      })
      .where(eq(chatConversations.id, conversationId));
  },
  publishChatUpdated,
  nudgeChatTwin,
};

export async function createChatMessage(
  workspaceId: string,
  conversationId: string,
  input: CreateChatMessageInput,
  deps: CreateChatMessageDeps = defaultCreateChatMessageDeps,
): Promise<ChatMessage> {
  const credentials = await deps.getChatwootCredentials(workspaceId);
  if (!credentials) {
    throw new Error("Chatwoot is not configured.");
  }
  const conversation = await deps.loadConversation(workspaceId, conversationId);
  if (!conversation) {
    throw Object.assign(new Error("Conversation not found"), { status: 404 });
  }

  const client = deps.createChatwootClient(credentials);
  const remote = await client.createMessage(conversation.externalId, {
    content: input.content,
    private: input.private,
  });
  const { message } = await deps.upsertMessageFromChatwoot(
    workspaceId,
    conversation.id,
    remote,
    { senderContactId: conversation.assigneeId ?? null },
  );
  await deps.touchConversation(conversation.id, {
    lastMessagePreview: remote.content.slice(0, 280),
    lastActivityAt: new Date(remote.createdAt),
  });

  deps.publishChatUpdated({
    workspaceId,
    conversationId: conversation.id,
    messageId: message.id,
    kind: "message",
  });
  deps.nudgeChatTwin(workspaceId, conversation.id, "chat.message.create");

  return mapMessage(message);
}

export async function toggleChatTyping(
  workspaceId: string,
  conversationId: string,
  typing: boolean,
): Promise<{ ok: boolean }> {
  const credentials = await getChatwootCredentials(workspaceId);
  if (!credentials) {
    throw new Error("Chatwoot is not configured.");
  }
  const [conversation] = await db
    .select()
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.workspaceId, workspaceId),
        eq(chatConversations.id, conversationId),
        isNull(chatConversations.deletedAt),
      ),
    )
    .limit(1);
  if (!conversation) {
    throw Object.assign(new Error("Conversation not found"), { status: 404 });
  }

  const client = createChatwootClient(credentials);
  await client.toggleTypingStatus(conversation.externalId, typing);
  return { ok: true };
}

export async function deleteChatConversation(
  workspaceId: string,
  conversationId: string,
): Promise<{ ok: true }> {
  const [conversation] = await db
    .select()
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.workspaceId, workspaceId),
        eq(chatConversations.id, conversationId),
        isNull(chatConversations.deletedAt),
      ),
    )
    .limit(1);
  if (!conversation) {
    throw Object.assign(new Error("Conversation not found"), { status: 404 });
  }

  // Resolve in Chatwoot first. Sync imports open conversations with
  // reviveDeleted, so a local soft-delete alone comes back on the next sync.
  const credentials = await getChatwootCredentials(workspaceId);
  if (credentials && conversation.externalId?.trim()) {
    const alreadyResolved =
      normalizeStatus(conversation.status) === "resolved";
    if (!alreadyResolved) {
      const client = createChatwootClient(credentials);
      try {
        await client.toggleConversationStatus(
          conversation.externalId,
          "resolved",
        );
      } catch (error) {
        if (!(error instanceof ChatwootApiError && error.status === 404)) {
          throw error;
        }
        // Remote already gone — still soft-delete locally.
      }
    }
  }

  const now = new Date();
  await db
    .update(chatConversations)
    .set({
      deletedAt: now,
      updatedAt: now,
      status: "resolved",
    })
    .where(eq(chatConversations.id, conversation.id));

  publishChatUpdated({
    workspaceId,
    conversationId: conversation.id,
    messageId: null,
    kind: "conversation",
  });
  nudgeChatTwin(workspaceId, conversation.id, "chat.delete");
  return { ok: true };
}

export async function updateChatConversation(
  workspaceId: string,
  conversationId: string,
  input: UpdateChatConversationInput,
): Promise<ChatConversation> {
  const [conversation] = await db
    .select()
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.workspaceId, workspaceId),
        eq(chatConversations.id, conversationId),
        isNull(chatConversations.deletedAt),
      ),
    )
    .limit(1);
  if (!conversation) {
    throw Object.assign(new Error("Conversation not found"), { status: 404 });
  }

  const patch: {
    status?: string;
    contactId?: string | null;
    organizationId?: string | null;
    assigneeId?: string | null;
    priority?: number;
    dueDate?: Date | null;
    updatedAt: Date;
  } = { updatedAt: new Date() };
  let touched = false;

  if (input.status) {
    const credentials = await getChatwootCredentials(workspaceId);
    if (!credentials) {
      throw new Error("Chatwoot is not configured.");
    }
    const client = createChatwootClient(credentials);
    const remote = await client.toggleConversationStatus(
      conversation.externalId,
      input.status,
    );
    patch.status = normalizeStatus(remote?.status ?? input.status);
    touched = true;
  }
  if (input.contactId !== undefined) {
    patch.contactId = input.contactId;
    touched = true;
  }
  if (input.organizationId !== undefined) {
    patch.organizationId = input.organizationId;
    touched = true;
  }
  if (input.assigneeId !== undefined) {
    patch.assigneeId = input.assigneeId;
    touched = true;
  }
  if (input.priority !== undefined) {
    patch.priority = input.priority;
    touched = true;
  }
  if (input.dueDate !== undefined) {
    patch.dueDate = input.dueDate ? new Date(input.dueDate) : null;
    touched = true;
  }

  if (!touched) {
    return mapConversation(conversation);
  }

  const [updated] = await db
    .update(chatConversations)
    .set(patch)
    .where(eq(chatConversations.id, conversation.id))
    .returning();
  publishChatUpdated({
    workspaceId,
    conversationId: conversation.id,
    messageId: null,
    kind: "conversation",
  });
  nudgeChatTwin(workspaceId, conversation.id, "chat.conversation.update");
  return mapConversation(updated!);
}

export async function syncChatwootConversations(
  workspaceId: string,
): Promise<ChatSyncResult> {
  const credentials = await getChatwootCredentials(workspaceId);
  if (!credentials) {
    throw new Error("Chatwoot is not configured.");
  }
  const client = createChatwootClient(credentials);
  const inboxes = await client.listInboxes();
  const inboxNameById = new Map(inboxes.map((inbox) => [inbox.id, inbox.name]));
  // Website / WebWidget / API / Telegram / Instagram / Facebook / WhatsApp / X.
  const websiteInboxIds = new Set(
    inboxes
      .filter((inbox) => {
        const channel = (inbox.channelType ?? "").toLowerCase();
        if (!channel) return true;
        return (
          channel.includes("web") ||
          channel.includes("widget") ||
          channel.includes("website") ||
          channel.includes("api") ||
          channel.includes("telegram") ||
          channel.includes("instagram") ||
          channel.includes("facebook") ||
          channel.includes("messenger") ||
          channel.includes("whatsapp") ||
          channel.includes("twitter") ||
          channel.includes("channel::x") ||
          channel === "x" ||
          channel.includes("channel::webwidget") ||
          channel.includes("channel::api") ||
          channel.includes("channel::telegram") ||
          channel.includes("channel::instagram") ||
          channel.includes("channel::facebook") ||
          channel.includes("channel::whatsapp") ||
          channel.includes("channel::twitter")
        );
      })
      .map((inbox) => inbox.id),
  );

  let imported = 0;
  let updated = 0;
  const remoteConversations = await client.listConversations({ status: "open" });
  for (const summary of remoteConversations) {
    if (
      websiteInboxIds.size > 0 &&
      summary.inboxId &&
      !websiteInboxIds.has(summary.inboxId)
    ) {
      continue;
    }
    // List payloads omit Facebook PSIDs — hydrate from contact_inboxes when needed.
    const enriched = await enrichConversationContactUsername(
      workspaceId,
      summary,
    );
    const { conversation, created } = await upsertConversationFromChatwoot(
      workspaceId,
      enriched,
      {
        inboxName: enriched.inboxId
          ? (inboxNameById.get(enriched.inboxId) ?? null)
          : null,
        // Chatwoot open inbox is source of truth: bring back soft-deleted
        // rows so WhatsApp / Telegram / Instagram / Messenger / X / web all
        // reappear after sync (same fleet desktop Communications uses).
        reviveDeleted: true,
      },
    );
    await fillLinkedContactXUserIdFromChatwoot(
      workspaceId,
      conversation,
      enriched.contact,
    );
    try {
      await fillLinkedContactTelegramFromChatwoot(
        workspaceId,
        conversation,
        enriched.contact,
      );
    } catch (error) {
      console.warn(
        "[chat] fillLinkedContactTelegramFromChatwoot failed during sync",
        conversation.id,
        error instanceof Error ? error.message : error,
      );
    }
    if (created) imported += 1;
    else updated += 1;

    try {
      const messages = await client.listMessages(summary.id);
      for (const message of messages) {
        await upsertMessageFromChatwoot(workspaceId, conversation.id, message);
      }
      if (messages.length > 0) {
        const last = messages[messages.length - 1]!;
        await db
          .update(chatConversations)
          .set({
            lastMessagePreview: last.content.slice(0, 280),
            lastActivityAt: new Date(last.createdAt),
            updatedAt: new Date(),
          })
          .where(eq(chatConversations.id, conversation.id));
      }
    } catch (error) {
      if (!(error instanceof ChatwootApiError && error.status === 404)) {
        throw error;
      }
    }
  }

  if (imported + updated > 0) {
    notifyPeerOfEntityWrite({
      workspaceId,
      entity: "chat_conversation",
      entityId: workspaceId,
      reason: "chat.sync",
      operation: "upsert",
    });
  }
  return { imported, updated };
}

async function rememberDelivery(
  workspaceId: string,
  deliveryId: string,
  eventType: string | null,
): Promise<boolean> {
  const key = deliveryId.trim();
  if (!key) return false;
  const [existing] = await db
    .select({ id: chatWebhookEvents.id })
    .from(chatWebhookEvents)
    .where(eq(chatWebhookEvents.deliveryId, key))
    .limit(1);
  if (existing) return true;
  try {
    await db.insert(chatWebhookEvents).values({
      id: newId(),
      workspaceId,
      deliveryId: key,
      eventType,
      processedAt: new Date(),
    });
    return false;
  } catch {
    // Unique race — treat as duplicate.
    return true;
  }
}

function summaryFromWebhookConversation(
  payload: unknown,
): ChatwootConversationSummary | null {
  return parseChatwootConversationFromWebhookPayload(payload);
}

function summaryFromWebhookMessage(
  payload: unknown,
): ChatwootMessageSummary | null {
  return parseChatwootMessagePayload(payload);
}

/**
 * Webhook conversation payloads often omit Telegram/Instagram/Facebook
 * `additional_attributes`. When the channel username is missing, fetch the
 * full conversation — and for Facebook/Instagram, the contact (opaque ids live
 * on `contact_inboxes.source_id`; Instagram also exposes
 * `social_instagram_user_name`) — so durable linking can store a social handle.
 */
async function enrichConversationContactUsername(
  workspaceId: string,
  summary: ChatwootConversationSummary,
): Promise<ChatwootConversationSummary> {
  const channelHint = (summary.channelType ?? "").toLowerCase();
  const needsTelegramChatId =
    channelHint.includes("telegram") &&
    !summary.contact.telegramChatId?.trim();
  // Telegram webhooks often include @username but omit contact_inboxes — still
  // hydrate so fillLinkedContactTelegramFromChatwoot can persist chat_id.
  if (summary.contact.username?.trim() && !needsTelegramChatId) {
    return summary;
  }
  const credentials = await getChatwootCredentials(workspaceId);
  if (!credentials) return summary;
  try {
    const client = createChatwootClient(credentials);
    const remote = await client.getConversation(summary.id);
    const channelType = summary.channelType ?? remote?.channelType ?? null;
    let username =
      summary.contact.username?.trim() ||
      remote?.contact.username?.trim() ||
      null;
    let telegramChatId =
      summary.contact.telegramChatId?.trim() ||
      remote?.contact.telegramChatId?.trim() ||
      null;
    const contactId = remote?.contact.id?.trim() || summary.contact.id?.trim();
    const stillNeedsTelegram =
      (channelType ?? "").toLowerCase().includes("telegram") && !telegramChatId;
    if ((!username || stillNeedsTelegram) && contactId) {
      const fullContact = await client.getContact(contactId, { channelType });
      username = username || fullContact?.username?.trim() || null;
      telegramChatId =
        telegramChatId || fullContact?.telegramChatId?.trim() || null;
      if (fullContact) {
        return {
          ...summary,
          channelType,
          contact: {
            ...summary.contact,
            id: summary.contact.id ?? fullContact.id,
            name:
              summary.contact.name ??
              fullContact.name ??
              remote?.contact.name ??
              null,
            email:
              summary.contact.email ??
              fullContact.email ??
              remote?.contact.email ??
              null,
            phone:
              summary.contact.phone ??
              fullContact.phone ??
              remote?.contact.phone ??
              null,
            username,
            identifier:
              summary.contact.identifier ?? fullContact.identifier ?? null,
            telegramChatId,
            xUserId: summary.contact.xUserId ?? fullContact.xUserId ?? null,
            customAttributes:
              summary.contact.customAttributes ??
              fullContact.customAttributes ??
              null,
            avatarUrl:
              summary.contact.avatarUrl ??
              fullContact.avatarUrl ??
              remote?.contact.avatarUrl ??
              null,
          },
        };
      }
    }
    if (!username && !telegramChatId) return summary;
    return {
      ...summary,
      channelType,
      contact: {
        ...summary.contact,
        name: summary.contact.name ?? remote?.contact.name ?? null,
        email: summary.contact.email ?? remote?.contact.email ?? null,
        phone: summary.contact.phone ?? remote?.contact.phone ?? null,
        username,
        identifier:
          summary.contact.identifier ?? remote?.contact.identifier ?? null,
        telegramChatId:
          telegramChatId ?? summary.contact.telegramChatId ?? null,
        xUserId: summary.contact.xUserId ?? remote?.contact.xUserId ?? null,
        customAttributes:
          summary.contact.customAttributes ??
          remote?.contact.customAttributes ??
          null,
        avatarUrl: summary.contact.avatarUrl ?? remote?.contact.avatarUrl ?? null,
      },
    };
  } catch {
    return summary;
  }
}

async function ingestWebhookForWorkspace(
  workspaceId: string,
  payload: unknown,
): Promise<{ published: boolean }> {
  const parsed = parseChatwootWebhookPayload(payload);
  if (!parsed) return { published: false };

  if (
    parsed.event === "message_created" ||
    parsed.event === "message_updated"
  ) {
    const message = summaryFromWebhookMessage(payload);
    let conversationSummary = summaryFromWebhookConversation(payload);
    if (!message || !conversationSummary) return { published: false };
    conversationSummary = await enrichConversationContactUsername(
      workspaceId,
      conversationSummary,
    );

    const { conversation } = await upsertConversationFromChatwoot(
      workspaceId,
      conversationSummary,
      {
        markUnread: message.messageType === "incoming",
        lastMessagePreview: message.content.slice(0, 280),
        // Incoming traffic should surface a conversation the user deleted.
        reviveDeleted: message.messageType === "incoming",
      },
    );
    await fillLinkedContactXUserIdFromChatwoot(
      workspaceId,
      conversation,
      conversationSummary.contact,
    );
    if (message.messageType === "incoming") {
      try {
        await fillLinkedContactTelegramFromChatwoot(
          workspaceId,
          conversation,
          conversationSummary.contact,
        );
      } catch (error) {
        console.warn(
          "[chat] fillLinkedContactTelegramFromChatwoot failed during webhook ingest",
          conversation.id,
          error instanceof Error ? error.message : error,
        );
      }
    }
    const { message: stored } = await upsertMessageFromChatwoot(
      workspaceId,
      conversation.id,
      message,
    );
    publishChatUpdated({
      workspaceId,
      conversationId: conversation.id,
      messageId: stored.id,
      kind: "message",
    });
    nudgeChatTwin(workspaceId, conversation.id, "chat.webhook.message");
    return { published: true };
  }

  if (
    parsed.event === "conversation_created" ||
    parsed.event === "conversation_updated" ||
    parsed.event === "conversation_status_changed"
  ) {
    let conversationSummary = summaryFromWebhookConversation(payload);
    if (!conversationSummary) return { published: false };
    conversationSummary = await enrichConversationContactUsername(
      workspaceId,
      conversationSummary,
    );
    const { conversation } = await upsertConversationFromChatwoot(
      workspaceId,
      conversationSummary,
    );
    await fillLinkedContactXUserIdFromChatwoot(
      workspaceId,
      conversation,
      conversationSummary.contact,
    );
    publishChatUpdated({
      workspaceId,
      conversationId: conversation.id,
      messageId: null,
      kind: "conversation",
    });
    nudgeChatTwin(workspaceId, conversation.id, "chat.webhook.conversation");
    return { published: true };
  }

  if (
    parsed.event === "conversation_typing_on" ||
    parsed.event === "conversation_typing_off"
  ) {
    // Private-note typing is agent-only chrome — ignore for the inbox badge.
    const record = chatwootAsRecord(payload);
    if (record?.is_private === true) return { published: false };
    const externalId = parsed.conversationId?.trim();
    if (!externalId) return { published: false };
    const conversation = await findConversationByExternalId(
      workspaceId,
      externalId,
    );
    if (!conversation || conversation.deletedAt) return { published: false };
    const typing = parsed.event === "conversation_typing_on";
    publishChatTyping({
      workspaceId,
      conversationId: conversation.id,
      typing,
    });
    // Ephemeral — no DB row to twin; nudge the peer so local SSE sees it.
    nudgeChatTwin(
      workspaceId,
      conversation.id,
      typing ? "chat.webhook.typing_on" : "chat.webhook.typing_off",
    );
    return { published: true };
  }

  return { published: false };
}

/**
 * Verify signature against stored secrets, dedupe by delivery id, mirror Tier C.
 */
export async function handleChatwootWebhookDelivery(input: {
  rawBody: string;
  headers: ChatwootWebhookHeaders;
  secrets?: ChatwootWebhookSecretRow[];
}): Promise<{ ok: boolean; published: boolean; workspaceId: string | null }> {
  const secrets = input.secrets ?? (await listChatwootWebhookSecrets());
  if (secrets.length === 0) {
    return { ok: false, published: false, workspaceId: null };
  }

  let matched: ChatwootWebhookSecretRow | null = null;
  for (const row of secrets) {
    if (
      verifyChatwootWebhookSignature(row.secret, input.rawBody, input.headers)
    ) {
      matched = row;
      break;
    }
  }
  if (!matched) {
    return { ok: false, published: false, workspaceId: null };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(input.rawBody) as unknown;
  } catch {
    return { ok: false, published: false, workspaceId: matched.workspaceId };
  }

  const parsed = parseChatwootWebhookPayload(payload);
  if (
    matched.accountId &&
    parsed?.accountId &&
    matched.accountId !== parsed.accountId
  ) {
    return { ok: false, published: false, workspaceId: matched.workspaceId };
  }

  const deliveryId =
    extractChatwootDeliveryId(input.headers, payload) ??
    [
      parsed?.event ?? "event",
      parsed?.conversationId ?? "c",
      parsed?.messageId ?? chatwootAsString(chatwootAsRecord(payload)?.id) ?? "m",
      chatwootUnixOrIsoToIso(chatwootAsRecord(payload)?.created_at) ??
        String(Date.now()),
    ].join(":");

  const duplicate = await rememberDelivery(
    matched.workspaceId,
    deliveryId,
    parsed?.event ?? null,
  );
  if (duplicate) {
    return { ok: true, published: false, workspaceId: matched.workspaceId };
  }

  const result = await ingestWebhookForWorkspace(matched.workspaceId, payload);
  return {
    ok: true,
    published: result.published,
    workspaceId: matched.workspaceId,
  };
}

/** Exported for unit tests that build synthetic Chatwoot payloads. */
export {
  mapConversation,
  mapMessage,
  normalizeStatus,
  mapChatwootMessageType,
};
