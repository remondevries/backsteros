/**
 * Firm unified chat (OS-222). Tier C — paginated REST + workspace push.
 * Does not PowerSync chat rows.
 */
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import type {
  ChatEnvironment,
  ChatMessageSearchHit,
  ChatThread,
  ChatThreadMessage,
  ChatThreadMessageRecipientKind,
  ChatThreadMessageSource,
  ChatThreadMessageSpeakerKind,
  CreateChatThreadMessageResult,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import {
  agents,
  chatThreadMessages,
  chatThreads,
  contacts,
  projects,
} from "../db/schema.js";
import {
  rememberThreadEnvironment,
  toChatEnvironment,
} from "../lib/chat-environment.js";
import { newId } from "../lib/crypto.js";
import { publishChatThreadMessageWorkspaceUpdated } from "../lib/workspace-events.js";
import {
  attachReplyPreviews,
  parseReactionsColumn,
  resolveReplyToMessageId,
  toMessage,
  toThread,
  withReplyPreview,
} from "./agent-chat.js";
import {
  linkAttachmentsToMessage,
  listAttachmentsForMessages,
} from "./chat-attachments.js";
import {
  fireFirmChatMessagePush,
  firmChatPushPayload,
  shouldPushFirmChatMessage,
} from "./firm-chat-push.js";

const DEFAULT_THREAD_LIMIT = 30;
const DEFAULT_MESSAGE_LIMIT = 50;
const MAX_MESSAGE_LIMIT = 100;

export type FirmChatMessageRecipient = {
  recipientKind: ChatThreadMessageRecipientKind;
  recipientId?: string | null;
  recipientName?: string | null;
};

export type FirmChatMessageContext =
  | { kind: "claude" }
  | {
      kind: "webhook";
      id: string;
      contactId?: string | null;
      name?: string | null;
    };

function recipientColumns(input?: FirmChatMessageRecipient | null) {
  if (!input) {
    return {
      recipientKind: null,
      recipientId: null,
      recipientName: null,
    };
  }
  return {
    recipientKind: input.recipientKind,
    recipientId:
      input.recipientKind === "webhook" ? input.recipientId?.trim() || null : null,
    recipientName: input.recipientName?.trim() || null,
  };
}

function contextCondition(context: FirmChatMessageContext) {
  if (context.kind === "claude") {
    return or(
      and(
        eq(chatThreadMessages.speakerKind, "user"),
        eq(chatThreadMessages.recipientKind, "claude"),
      ),
      and(
        eq(chatThreadMessages.speakerKind, "claude"),
        eq(chatThreadMessages.source, "firm_chat"),
      ),
    );
  }
  const authorMatches = [];
  const contactId = context.contactId?.trim();
  const name = context.name?.trim();
  if (contactId) {
    authorMatches.push(eq(chatThreadMessages.authorContactId, contactId));
  }
  if (name) {
    authorMatches.push(
      sql`lower(${chatThreadMessages.authorName}) = ${name.toLowerCase()}`,
    );
  }
  return or(
    and(
      eq(chatThreadMessages.speakerKind, "user"),
      eq(chatThreadMessages.recipientKind, "webhook"),
      eq(chatThreadMessages.recipientId, context.id),
    ),
    and(
      or(
        eq(chatThreadMessages.source, "grok_handoff"),
        eq(chatThreadMessages.source, "proactive_routine"),
        eq(chatThreadMessages.speakerKind, "agent"),
      ),
      authorMatches.length > 0 ? or(...authorMatches) : sql`false`,
    ),
  );
}

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ createdAt: createdAt.toISOString(), id }),
    "utf8",
  ).toString("base64url");
}

function decodeCursor(
  cursor: string | undefined,
): { createdAt: Date; id: string } | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as { createdAt?: string; id?: string };
    if (typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") {
      return null;
    }
    const createdAt = new Date(parsed.createdAt);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

function clampLimit(limit: number | undefined, fallback: number, max: number) {
  if (limit == null || !Number.isFinite(limit)) return fallback;
  return Math.min(Math.max(Math.trunc(limit), 1), max);
}

/** Environment of one thread, or null when it does not exist. */
export async function getChatThreadEnvironment(
  workspaceId: string,
  threadId: string,
): Promise<ChatEnvironment | null> {
  const [row] = await db
    .select({ environment: chatThreads.environment })
    .from(chatThreads)
    .where(and(eq(chatThreads.workspaceId, workspaceId), eq(chatThreads.id, threadId)))
    .limit(1);
  if (!row) return null;
  rememberThreadEnvironment(threadId, row.environment);
  return toChatEnvironment(row.environment);
}

async function unreadCount(
  workspaceId: string,
  threadId: string,
): Promise<number> {
  const [row] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(chatThreadMessages)
    .where(
      and(
        eq(chatThreadMessages.workspaceId, workspaceId),
        eq(chatThreadMessages.threadId, threadId),
        isNull(chatThreadMessages.deletedAt),
        isNull(chatThreadMessages.readAt),
        eq(chatThreadMessages.source, "proactive_routine"),
      ),
    );
  return Number(row?.value ?? 0);
}

async function withUnread(thread: ChatThread): Promise<ChatThread> {
  return {
    ...thread,
    unreadCount: await unreadCount(thread.workspaceId, thread.id),
  };
}

export async function getOrCreateFirmChatThread(
  workspaceId: string,
  input: {
    scope: "global" | "project";
    projectId?: string;
    title?: string | null;
    environment?: ChatEnvironment;
  },
): Promise<ChatThread> {
  const environment = input.environment ?? "production";
  if (input.scope === "global") {
    const [existing] = await db
      .select()
      .from(chatThreads)
      .where(
        and(
          eq(chatThreads.workspaceId, workspaceId),
          eq(chatThreads.scope, "global"),
          eq(chatThreads.environment, environment),
          isNull(chatThreads.projectId),
        ),
      )
      .limit(1);
    if (existing) return withUnread(toThread(existing));

    const now = new Date();
    try {
      const [created] = await db
        .insert(chatThreads)
        .values({
          id: newId(),
          workspaceId,
          agentId: null,
          projectId: null,
          scope: "global",
          environment,
          title: input.title?.trim() || "Firm",
          pendingReplyAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return withUnread(toThread(created!));
    } catch (error) {
      const [raced] = await db
        .select()
        .from(chatThreads)
        .where(
          and(
            eq(chatThreads.workspaceId, workspaceId),
            eq(chatThreads.scope, "global"),
            eq(chatThreads.environment, environment),
            isNull(chatThreads.projectId),
          ),
        )
        .limit(1);
      if (raced) return withUnread(toThread(raced));
      throw error;
    }
  }

  const projectId = input.projectId?.trim() ?? "";
  if (!projectId) throw httpError(400, "projectId is required");
  const [project] = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(eq(projects.workspaceId, workspaceId), eq(projects.id, projectId)))
    .limit(1);
  if (!project) throw httpError(404, "Project not found");

  const [existing] = await db
    .select()
    .from(chatThreads)
    .where(
      and(
        eq(chatThreads.workspaceId, workspaceId),
        eq(chatThreads.projectId, projectId),
        eq(chatThreads.environment, environment),
      ),
    )
    .limit(1);
  if (existing) {
    if (existing.scope !== "project") {
      const [updated] = await db
        .update(chatThreads)
        .set({ scope: "project", updatedAt: new Date() })
        .where(eq(chatThreads.id, existing.id))
        .returning();
      return withUnread(toThread(updated ?? existing));
    }
    return withUnread(toThread(existing));
  }

  const now = new Date();
  try {
    const [created] = await db
      .insert(chatThreads)
      .values({
        id: newId(),
        workspaceId,
        agentId: null,
        projectId,
        scope: "project",
        environment,
        title: input.title?.trim() || project.name,
        pendingReplyAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return withUnread(toThread(created!));
  } catch (error) {
    const [raced] = await db
      .select()
      .from(chatThreads)
      .where(
        and(
          eq(chatThreads.workspaceId, workspaceId),
          eq(chatThreads.projectId, projectId),
          eq(chatThreads.environment, environment),
        ),
      )
      .limit(1);
    if (raced) return withUnread(toThread(raced));
    throw error;
  }
}

export async function listFirmChatThreads(
  workspaceId: string,
  input: {
    scope?: "global" | "project";
    environment?: ChatEnvironment;
    projectId?: string;
    limit?: number;
    cursor?: string;
  },
): Promise<{ threads: ChatThread[]; nextCursor: string | null }> {
  const limit = clampLimit(input.limit, DEFAULT_THREAD_LIMIT, 100);
  const cursor = decodeCursor(input.cursor);
  const conditions = [
    eq(chatThreads.workspaceId, workspaceId),
    eq(chatThreads.environment, input.environment ?? "production"),
    inArray(chatThreads.scope, ["global", "project"]),
  ];
  if (input.scope) conditions.push(eq(chatThreads.scope, input.scope));
  if (input.projectId) {
    conditions.push(eq(chatThreads.projectId, input.projectId));
  }
  if (cursor) {
    conditions.push(
      or(
        lt(chatThreads.updatedAt, cursor.createdAt),
        and(
          eq(chatThreads.updatedAt, cursor.createdAt),
          lt(chatThreads.id, cursor.id),
        ),
      )!,
    );
  }

  const rows = await db
    .select()
    .from(chatThreads)
    .where(and(...conditions))
    .orderBy(desc(chatThreads.updatedAt), desc(chatThreads.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const threads = await Promise.all(page.map((row) => withUnread(toThread(row))));
  const last = page[page.length - 1];
  return {
    threads,
    nextCursor:
      rows.length > limit && last
        ? encodeCursor(last.updatedAt, last.id)
        : null,
  };
}

export async function updateFirmChatThread(
  workspaceId: string,
  threadId: string,
  input: { title?: string | null; claudeSessionId?: string | null },
): Promise<ChatThread> {
  const [existing] = await db
    .select()
    .from(chatThreads)
    .where(
      and(eq(chatThreads.workspaceId, workspaceId), eq(chatThreads.id, threadId)),
    )
    .limit(1);
  if (!existing) throw httpError(404, "Thread not found");
  if (existing.scope !== "global" && existing.scope !== "project") {
    throw httpError(400, "Only Firm chat threads can be updated here");
  }

  const [updated] = await db
    .update(chatThreads)
    .set({
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.claudeSessionId !== undefined
        ? { claudeSessionId: input.claudeSessionId }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(chatThreads.id, threadId))
    .returning();
  return withUnread(toThread(updated!));
}

export async function listFirmChatMessages(
  workspaceId: string,
  threadId: string,
  input: {
    limit?: number;
    cursor?: string;
    context?: FirmChatMessageContext;
    /** Case-insensitive search across the thread transcript (body, author name). */
    q?: string;
  },
): Promise<{
  messages: ChatThreadMessage[];
  nextCursor: string | null;
  hasMore: boolean;
} | null> {
  const [thread] = await db
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(
      and(eq(chatThreads.workspaceId, workspaceId), eq(chatThreads.id, threadId)),
    )
    .limit(1);
  if (!thread) return null;

  const q = input.q?.trim();
  const limit = clampLimit(
    input.limit,
    q ? MAX_MESSAGE_LIMIT : DEFAULT_MESSAGE_LIMIT,
    MAX_MESSAGE_LIMIT,
  );
  const cursor = decodeCursor(input.cursor);
  const conditions = [
    eq(chatThreadMessages.workspaceId, workspaceId),
    eq(chatThreadMessages.threadId, threadId),
    isNull(chatThreadMessages.deletedAt),
  ];
  if (input.context) {
    const match = contextCondition(input.context);
    if (match) conditions.push(match);
  }
  if (q) {
    const pattern = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
    conditions.push(
      or(
        sql`${chatThreadMessages.body} ILIKE ${pattern} ESCAPE '\\'`,
        sql`${chatThreadMessages.authorName} ILIKE ${pattern} ESCAPE '\\'`,
      )!,
    );
  }
  if (cursor) {
    conditions.push(
      or(
        lt(chatThreadMessages.createdAt, cursor.createdAt),
        and(
          eq(chatThreadMessages.createdAt, cursor.createdAt),
          lt(chatThreadMessages.id, cursor.id),
        ),
      )!,
    );
  }

  const newestFirst = await db
    .select()
    .from(chatThreadMessages)
    .where(and(...conditions))
    .orderBy(desc(chatThreadMessages.createdAt), desc(chatThreadMessages.id))
    .limit(limit + 1);

  const page = newestFirst.slice(0, limit);
  const oldest = page[page.length - 1];
  const chronological = page.slice().reverse();
  const attachmentMap = await listAttachmentsForMessages(
    workspaceId,
    chronological.map((row) => row.id),
  );
  return {
    messages: await attachReplyPreviews(
      workspaceId,
      chronological.map((row) =>
        toMessage(row, undefined, attachmentMap.get(row.id)),
      ),
    ),
    hasMore: newestFirst.length > limit,
    nextCursor:
      newestFirst.length > limit && oldest
        ? encodeCursor(oldest.createdAt, oldest.id)
        : null,
  };
}

async function loadFirmThread(workspaceId: string, threadId: string) {
  const [thread] = await db
    .select()
    .from(chatThreads)
    .where(
      and(eq(chatThreads.workspaceId, workspaceId), eq(chatThreads.id, threadId)),
    )
    .limit(1);
  if (!thread) throw httpError(404, "Thread not found");
  if (thread.scope !== "global" && thread.scope !== "project") {
    throw httpError(400, "Thread is not a Firm chat thread");
  }
  return thread;
}

export async function postFirmChatMessage(
  workspaceId: string,
  threadId: string,
  input: {
    body: string;
    speakerKind: ChatThreadMessageSpeakerKind;
    source: ChatThreadMessageSource;
    cards?: Record<string, unknown>[] | null;
    authorContactId: string | null;
    authorName: string | null;
    recipient?: FirmChatMessageRecipient | null;
    replyToMessageId?: string | null;
    attachmentIds?: string[];
  },
): Promise<CreateChatThreadMessageResult> {
  const thread = await loadFirmThread(workspaceId, threadId);
  const replyToMessageId = await resolveReplyToMessageId(
    workspaceId,
    threadId,
    input.replyToMessageId,
  );
  const text = input.body.trim();
  const attachmentIds = input.attachmentIds ?? [];
  if (
    !text &&
    !(input.cards && input.cards.length > 0) &&
    attachmentIds.length === 0
  ) {
    throw httpError(400, "Message body, attachments, or cards are required");
  }

  const now = new Date();
  const role =
    input.speakerKind === "user"
      ? "user"
      : input.speakerKind === "claude"
        ? "assistant"
        : "assistant";
  const [messageRow] = await db
    .insert(chatThreadMessages)
    .values({
      id: newId(),
      workspaceId,
      threadId,
      role,
      speakerKind: input.speakerKind,
      source: input.source,
      cards: input.cards ?? null,
      authorContactId: input.authorContactId,
      authorName: input.authorName,
      ...recipientColumns(input.recipient),
      replyToMessageId,
      body: text,
      status: "done",
      readAt:
        input.source === "proactive_routine" ||
        input.source === "grok_handoff" ||
        input.speakerKind === "agent"
          ? null
          : now,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  const attachments = await linkAttachmentsToMessage(
    workspaceId,
    threadId,
    messageRow!.id,
    attachmentIds,
  );

  const [updatedThread] = await db
    .update(chatThreads)
    .set({ updatedAt: now })
    .where(eq(chatThreads.id, threadId))
    .returning();

  const message = await withReplyPreview(
    workspaceId,
    toMessage(messageRow!, undefined, attachments),
  );
  publishChatThreadMessageWorkspaceUpdated(workspaceId, threadId, {
    projectId: thread.projectId,
  });

  if (
    toChatEnvironment(thread.environment) === "production" &&
    shouldPushFirmChatMessage({
      speakerKind: input.speakerKind,
      source: input.source,
    })
  ) {
    fireFirmChatMessagePush(
      workspaceId,
      firmChatPushPayload({
        messageId: message.id,
        threadId,
        projectId: thread.projectId,
        authorName: input.authorName,
        body:
          message.body ||
          (attachments.length === 1
            ? `Attached ${attachments[0]!.filename}`
            : attachments.length > 1
              ? `Attached ${attachments.length} files`
              : ""),
      }),
    );
  }

  return {
    message,
    thread: toThread(updatedThread!),
    thinking: false,
    webhookError: null,
  };
}

export async function markChatThreadMessagesRead(
  workspaceId: string,
  threadId: string,
  messageIds?: string[],
): Promise<{ updated: number; unreadCount: number }> {
  const [thread] = await db
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(
      and(eq(chatThreads.workspaceId, workspaceId), eq(chatThreads.id, threadId)),
    )
    .limit(1);
  if (!thread) throw httpError(404, "Thread not found");

  const now = new Date();
  const conditions = [
    eq(chatThreadMessages.workspaceId, workspaceId),
    eq(chatThreadMessages.threadId, threadId),
    isNull(chatThreadMessages.deletedAt),
    isNull(chatThreadMessages.readAt),
  ];
  if (messageIds && messageIds.length > 0) {
    conditions.push(inArray(chatThreadMessages.id, messageIds));
  }

  const updated = await db
    .update(chatThreadMessages)
    .set({ readAt: now, updatedAt: now })
    .where(and(...conditions))
    .returning({ id: chatThreadMessages.id });

  return {
    updated: updated.length,
    unreadCount: await unreadCount(workspaceId, threadId),
  };
}

export async function resolveAgentForApiKey(
  workspaceId: string,
  apiKeyId: string,
): Promise<{
  id: string;
  name: string;
  contactId: string | null;
  enabled: boolean;
}> {
  const [agent] = await db
    .select({
      id: agents.id,
      name: agents.name,
      contactId: agents.contactId,
      enabled: agents.enabled,
    })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.apiKeyId, apiKeyId)))
    .limit(1);
  if (!agent) throw httpError(403, "API key is not linked to an agent");
  if (!agent.enabled) throw httpError(403, "Agent is disabled");
  return agent;
}

export async function postProactiveChatMessage(
  workspaceId: string,
  input: {
    apiKeyId: string;
    contactId: string | null;
    body: string;
    threadId?: string;
    projectId?: string;
    cards?: Record<string, unknown>[];
    title?: string;
    environment?: ChatEnvironment;
  },
): Promise<CreateChatThreadMessageResult> {
  const environment = input.environment ?? "production";
  const agent = await resolveAgentForApiKey(workspaceId, input.apiKeyId);
  const authorContactId = input.contactId ?? agent.contactId;
  let authorName = agent.name;
  if (authorContactId) {
    const [contact] = await db
      .select({ name: contacts.name })
      .from(contacts)
      .where(
        and(
          eq(contacts.workspaceId, workspaceId),
          eq(contacts.id, authorContactId),
        ),
      )
      .limit(1);
    if (contact?.name) authorName = contact.name;
  }

  let threadId = input.threadId?.trim() || "";
  if (!threadId) {
    const thread = input.projectId
      ? await getOrCreateFirmChatThread(workspaceId, {
          scope: "project",
          projectId: input.projectId,
          title: input.title,
          environment,
        })
      : await getOrCreateFirmChatThread(workspaceId, {
          scope: "global",
          title: input.title,
          environment,
        });
    threadId = thread.id;
  } else {
    const thread = await loadFirmThread(workspaceId, threadId);
    if (toChatEnvironment(thread.environment) !== environment) {
      throw httpError(
        409,
        `Thread belongs to the ${thread.environment} chat environment`,
      );
    }
  }

  return postFirmChatMessage(workspaceId, threadId, {
    body: input.body,
    speakerKind: "agent",
    source: "proactive_routine",
    cards: input.cards ?? null,
    authorContactId,
    authorName,
    recipient: { recipientKind: "user" },
  });
}

export async function updateFirmChatMessageRecipient(
  workspaceId: string,
  threadId: string,
  messageId: string,
  recipient: FirmChatMessageRecipient,
): Promise<ChatThreadMessage> {
  const thread = await loadFirmThread(workspaceId, threadId);
  const [existing] = await db
    .select()
    .from(chatThreadMessages)
    .where(
      and(
        eq(chatThreadMessages.workspaceId, workspaceId),
        eq(chatThreadMessages.threadId, threadId),
        eq(chatThreadMessages.id, messageId),
        isNull(chatThreadMessages.deletedAt),
      ),
    )
    .limit(1);
  if (!existing) throw httpError(404, "Message not found");
  if (existing.speakerKind !== "user" && existing.role !== "user") {
    throw httpError(400, "Only a user message can change its recipient");
  }
  const columns = recipientColumns(recipient);
  if (columns.recipientKind === "webhook" && !columns.recipientId) {
    throw httpError(400, "recipientId is required when recipientKind is webhook");
  }
  const [updated] = await db
    .update(chatThreadMessages)
    .set({
      ...columns,
      updatedAt: new Date(),
    })
    .where(eq(chatThreadMessages.id, messageId))
    .returning();
  publishChatThreadMessageWorkspaceUpdated(workspaceId, threadId, {
    projectId: thread.projectId,
  });
  const attachments = (
    await listAttachmentsForMessages(workspaceId, [messageId])
  ).get(messageId);
  return withReplyPreview(
    workspaceId,
    toMessage(updated!, undefined, attachments),
  );
}

export async function toggleFirmChatMessageReaction(
  workspaceId: string,
  threadId: string,
  messageId: string,
  input: {
    emoji: string;
    actorKey: string;
    actorKind: "user" | "agent";
    actorName?: string | null;
    apiKeyId?: string | null;
  },
): Promise<ChatThreadMessage> {
  const emoji = input.emoji.trim();
  if (!emoji) throw httpError(400, "Emoji is required");
  const [thread] = await db
    .select({ id: chatThreads.id, projectId: chatThreads.projectId })
    .from(chatThreads)
    .where(
      and(eq(chatThreads.workspaceId, workspaceId), eq(chatThreads.id, threadId)),
    )
    .limit(1);
  if (!thread) throw httpError(404, "Thread not found");

  const [existing] = await db
    .select()
    .from(chatThreadMessages)
    .where(
      and(
        eq(chatThreadMessages.workspaceId, workspaceId),
        eq(chatThreadMessages.threadId, threadId),
        eq(chatThreadMessages.id, messageId),
        isNull(chatThreadMessages.deletedAt),
      ),
    )
    .limit(1);
  if (!existing) throw httpError(404, "Message not found");

  let actorName = input.actorName?.trim() || null;
  if (input.actorKind === "agent" && !actorName && input.apiKeyId) {
    try {
      const agent = await resolveAgentForApiKey(workspaceId, input.apiKeyId);
      actorName = agent.name?.trim() || null;
    } catch {
      /* agent record lookup is best-effort */
    }
  }
  const current = parseReactionsColumn(existing.reactions) ?? [];
  const existsIdx = current.findIndex(
    (r) => r.emoji === emoji && r.actorKey === input.actorKey,
  );
  const now = new Date();
  const next =
    existsIdx >= 0
      ? [...current.slice(0, existsIdx), ...current.slice(existsIdx + 1)]
      : [
          ...current,
          {
            emoji,
            actorKey: input.actorKey,
            actorKind: input.actorKind,
            actorName,
            createdAt: now.toISOString(),
          },
        ];

  const [updated] = await db
    .update(chatThreadMessages)
    .set({
      reactions: next.length > 0 ? next : null,
      updatedAt: now,
    })
    .where(eq(chatThreadMessages.id, messageId))
    .returning();

  publishChatThreadMessageWorkspaceUpdated(workspaceId, threadId, {
    projectId: thread.projectId,
  });
  const attachments = (
    await listAttachmentsForMessages(workspaceId, [messageId])
  ).get(messageId);
  return withReplyPreview(
    workspaceId,
    toMessage(updated!, undefined, attachments),
  );
}

function snippetFor(body: string, q: string): string | null {
  const text = body.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const index = text.toLowerCase().indexOf(q.toLowerCase());
  if (index < 0) return text.slice(0, 180);
  const start = Math.max(0, index - 40);
  return text.slice(start, start + 180);
}

export async function searchFirmChatMessages(
  workspaceId: string,
  input: {
    q: string;
    projectId?: string;
    threadId?: string;
    limit?: number;
    cursor?: string;
    scopes?: Array<"global" | "project" | "agent_dm">;
    environment?: ChatEnvironment;
  },
): Promise<{ results: ChatMessageSearchHit[]; nextCursor: string | null }> {
  const q = input.q.trim();
  if (!q) throw httpError(400, "Query parameter q is required");
  const limit = clampLimit(input.limit, 20, 50);
  const cursor = decodeCursor(input.cursor);
  const scopes = input.scopes ?? ["global", "project"];
  const pattern = `%${q.replace(/[%_]/g, "\\$&")}%`;

  const conditions = [
    eq(chatThreadMessages.workspaceId, workspaceId),
    isNull(chatThreadMessages.deletedAt),
    inArray(chatThreads.scope, scopes),
    eq(chatThreads.environment, input.environment ?? "production"),
    sql`${chatThreadMessages.body} ILIKE ${pattern} ESCAPE '\\'`,
  ];
  if (input.threadId) {
    conditions.push(eq(chatThreadMessages.threadId, input.threadId));
  }
  if (input.projectId) {
    conditions.push(eq(chatThreads.projectId, input.projectId));
  }
  if (cursor) {
    conditions.push(
      or(
        lt(chatThreadMessages.createdAt, cursor.createdAt),
        and(
          eq(chatThreadMessages.createdAt, cursor.createdAt),
          lt(chatThreadMessages.id, cursor.id),
        ),
      )!,
    );
  }

  const rows = await db
    .select({
      message: chatThreadMessages,
      scope: chatThreads.scope,
      projectId: chatThreads.projectId,
      title: chatThreads.title,
    })
    .from(chatThreadMessages)
    .innerJoin(chatThreads, eq(chatThreads.id, chatThreadMessages.threadId))
    .where(and(...conditions))
    .orderBy(desc(chatThreadMessages.createdAt), desc(chatThreadMessages.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    results: page.map((row) => {
      const speakerKind: ChatMessageSearchHit["speakerKind"] =
        row.message.speakerKind === "claude" || row.message.speakerKind === "agent"
          ? row.message.speakerKind
          : "user";
      const source: ChatMessageSearchHit["source"] =
        row.message.source === "grok_handoff" ||
        row.message.source === "proactive_routine"
          ? row.message.source
          : "firm_chat";
      const scope: ChatMessageSearchHit["scope"] =
        row.scope === "global" || row.scope === "project" ? row.scope : "agent_dm";
      return {
        id: row.message.id,
        type: "chat" as const,
        threadId: row.message.threadId,
        projectId: row.projectId,
        scope,
        speakerKind,
        source,
        title: row.title,
        snippet: snippetFor(row.message.body, q),
        body: row.message.body,
        createdAt: row.message.createdAt.toISOString(),
        updatedAt: row.message.updatedAt.toISOString(),
      };
    }),
    nextCursor:
      rows.length > limit && last
        ? encodeCursor(last.message.createdAt, last.message.id)
        : null,
  };
}

export async function deleteFirmChatMessage(
  workspaceId: string,
  threadId: string,
  messageId: string,
): Promise<boolean> {
  const thread = await loadFirmThread(workspaceId, threadId);
  const now = new Date();
  const [deleted] = await db
    .update(chatThreadMessages)
    .set({ deletedAt: now, updatedAt: now })
    .where(
      and(
        eq(chatThreadMessages.workspaceId, workspaceId),
        eq(chatThreadMessages.threadId, threadId),
        eq(chatThreadMessages.id, messageId),
        isNull(chatThreadMessages.deletedAt),
      ),
    )
    .returning({ id: chatThreadMessages.id });
  if (!deleted) return false;
  publishChatThreadMessageWorkspaceUpdated(workspaceId, threadId, {
    projectId: thread.projectId,
  });
  return true;
}
