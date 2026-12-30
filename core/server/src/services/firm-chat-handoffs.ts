/**
 * FIR-6: Firm chat handoffs waiting for a bot reply.
 *
 * Firm opens a handoff, gives the bot its replyUrl and one-time replyToken,
 * and waits for the reply. While Firm keeps polling, the reply is held for it.
 * When nobody is waiting (Firm restarted, browser left), Core stores the reply
 * in the thread itself.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";

import type { ChatEnvironment } from "@backsteros/contracts";

import { db } from "../db/index.js";
import {
  chatThreadMessages,
  chatThreads,
  firmChatHandoffs,
  type DbFirmChatHandoff,
} from "../db/schema.js";
import { resolveAgentsPublicBase } from "../lib/agents-public-url.js";
import { toChatEnvironment } from "../lib/chat-environment.js";
import { newId } from "../lib/crypto.js";
import { logger } from "../lib/logger.js";
import { postFirmChatMessage } from "./firm-chat.js";

/** How long a bot may take to answer, including after Firm stopped waiting. */
export const FIRM_CHAT_HANDOFF_TTL_MS = 30 * 60_000;
/** How long Firm's claim on a reply lasts between polls. */
export const FIRM_CHAT_HANDOFF_LEASE_MS = 45_000;
export const FIRM_CHAT_HANDOFF_MAX_WAIT_MS = 25_000;
const RETENTION_MS = 24 * 60 * 60_000;
const MAX_REPLY_CHARS = 32_000;
const MAX_CARDS = 12;

/** Marks a reply Core stored unprocessed; Firm's proxy expands its cards. */
export const RAW_HANDOFF_CARD_TYPE = "handoff-raw";

const REPLY_KEYS = ["reply", "text", "message", "content", "output", "answer"];

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function tokenMatches(token: string, hash: string): boolean {
  const a = Buffer.from(hashToken(token), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function firmChatHandoffReplyUrl(id: string): string {
  return `${resolveAgentsPublicBase()}/api/v1/chat/firm/handoffs/${encodeURIComponent(id)}/reply`;
}

export function readHandoffReplyText(body: Record<string, unknown>): string {
  for (const key of REPLY_KEYS) {
    const value = body[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim().slice(0, MAX_REPLY_CHARS);
    }
  }
  return "";
}

function readCards(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    )
    .slice(0, MAX_CARDS);
}

const waiters = new Map<string, () => void>();

function wake(id: string): void {
  waiters.get(id)?.();
}

export async function createFirmChatHandoff(
  workspaceId: string,
  input: {
    threadId?: string | null;
    agentName: string;
    environment: ChatEnvironment;
    authorContactId: string | null;
    requestMessageId?: string | null;
    requestText?: string | null;
    webhookId?: string | null;
    retryOfId?: string | null;
  },
) {
  const threadId = input.threadId?.trim() || null;
  if (threadId) {
    const [thread] = await db
      .select({ scope: chatThreads.scope, environment: chatThreads.environment })
      .from(chatThreads)
      .where(and(eq(chatThreads.workspaceId, workspaceId), eq(chatThreads.id, threadId)))
      .limit(1);
    if (!thread || toChatEnvironment(thread.environment) !== input.environment) {
      throw httpError(404, "Thread not found");
    }
    if (thread.scope !== "global" && thread.scope !== "project") {
      throw httpError(400, "Thread is not a Firm chat thread");
    }
  }
  const id = newId();
  const replyToken = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + FIRM_CHAT_HANDOFF_TTL_MS);
  await db.insert(firmChatHandoffs).values({
    id,
    workspaceId,
    environment: input.environment,
    threadId,
    agentName: input.agentName.trim(),
    authorContactId: input.authorContactId,
    requestMessageId: input.requestMessageId?.trim() || null,
    requestText: input.requestText?.trim() || null,
    webhookId: input.webhookId?.trim() || null,
    retryOfId: input.retryOfId?.trim() || null,
    tokenHash: hashToken(replyToken),
    status: "pending",
    // Covers Firm's two webhook delivery attempts before it starts waiting.
    leaseUntil: new Date(now.getTime() + FIRM_CHAT_HANDOFF_LEASE_MS + 30_000),
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  return {
    id,
    environment: input.environment,
    threadId,
    replyUrl: firmChatHandoffReplyUrl(id),
    replyToken,
    expiresAt: expiresAt.toISOString(),
  };
}

/** Store a held reply in its thread. Only one caller wins. */
async function persistHeldReply(row: DbFirmChatHandoff): Promise<boolean> {
  if (!row.threadId || !row.replyText) return false;
  const [claimed] = await db
    .update(firmChatHandoffs)
    .set({ status: "persisted", updatedAt: new Date() })
    .where(and(eq(firmChatHandoffs.id, row.id), eq(firmChatHandoffs.status, "replied")))
    .returning();
  if (!claimed) return false;
  try {
    const [duplicate] = await db
      .select({ id: chatThreadMessages.id })
      .from(chatThreadMessages)
      .where(
        and(
          eq(chatThreadMessages.workspaceId, row.workspaceId),
          eq(chatThreadMessages.threadId, row.threadId),
          eq(chatThreadMessages.source, "grok_handoff"),
          eq(chatThreadMessages.body, row.replyText),
          gt(chatThreadMessages.createdAt, row.createdAt),
          isNull(chatThreadMessages.deletedAt),
        ),
      )
      .limit(1);
    let messageId = duplicate?.id ?? null;
    if (!messageId) {
      const result = await postFirmChatMessage(row.workspaceId, row.threadId, {
        body: row.replyText,
        speakerKind: "claude",
        source: "grok_handoff",
        cards: [
          { type: RAW_HANDOFF_CARD_TYPE },
          ...(row.replyCards ?? []).slice(0, MAX_CARDS - 1),
        ],
        authorContactId: row.authorContactId,
        authorName: row.agentName,
        recipient: { recipientKind: "user", recipientName: "Remon" },
      });
      messageId = result.message.id;
    }
    await db
      .update(firmChatHandoffs)
      .set({ messageId, updatedAt: new Date() })
      .where(eq(firmChatHandoffs.id, row.id));
    await clearHandoffNotice(row);
    return true;
  } catch (error) {
    await db
      .update(firmChatHandoffs)
      .set({ status: "replied", leaseUntil: null, updatedAt: new Date() })
      .where(eq(firmChatHandoffs.id, row.id));
    throw error;
  }
}

export type HandoffReplyResult = "accepted" | "missing";

/**
 * Compatibility callback for Grok Bot routines whose reply allowlist is still
 * the old Firm address. The one-time token identifies the handoff.
 */
export async function acceptFirmChatHandoffReplyByToken(
  token: string,
  body: Record<string, unknown>,
): Promise<HandoffReplyResult> {
  const [row] = await db
    .select({ id: firmChatHandoffs.id })
    .from(firmChatHandoffs)
    .where(eq(firmChatHandoffs.tokenHash, hashToken(token)))
    .limit(1);
  if (!row) return "missing";
  return acceptFirmChatHandoffReply(row.id, token, body);
}

export async function acceptFirmChatHandoffReply(
  id: string,
  token: string,
  body: Record<string, unknown>,
): Promise<HandoffReplyResult> {
  const [row] = await db
    .select()
    .from(firmChatHandoffs)
    .where(eq(firmChatHandoffs.id, id))
    .limit(1);
  if (!row || !tokenMatches(token, row.tokenHash)) return "missing";
  const now = new Date();
  const leased = row.leaseUntil != null && row.leaseUntil > now;
  if (!leased && !row.threadId) return "missing";
  const cards = readCards(body.cards);
  const [updated] = await db
    .update(firmChatHandoffs)
    .set({
      status: "replied",
      replyText: readHandoffReplyText(body),
      replyCards: cards.length > 0 ? cards : null,
      updatedAt: now,
    })
    .where(
      and(
        eq(firmChatHandoffs.id, id),
        inArray(firmChatHandoffs.status, ["pending", "timed_out"]),
        gt(firmChatHandoffs.expiresAt, now),
      ),
    )
    .returning();
  if (!updated) return "missing";
  if (updated.leaseUntil && updated.leaseUntil > new Date()) {
    wake(id);
    return "accepted";
  }
  try {
    await persistHeldReply(updated);
  } catch (error) {
    // The reply is saved on the handoff; the sweeper retries the thread write.
    logger.warn(
      { handoffId: id, error: error instanceof Error ? error.message : String(error) },
      "firm chat handoff reply will be stored on retry",
    );
  }
  return "accepted";
}

function owned(workspaceId: string, id: string, environment: ChatEnvironment) {
  return and(
    eq(firmChatHandoffs.id, id),
    eq(firmChatHandoffs.workspaceId, workspaceId),
    eq(firmChatHandoffs.environment, environment),
  );
}

export type HandoffWaitResult =
  | { state: "waiting" }
  | { state: "closed" }
  | { state: "reply"; text: string; cards: Record<string, unknown>[] };

async function collect(
  workspaceId: string,
  id: string,
  environment: ChatEnvironment,
): Promise<HandoffWaitResult> {
  const now = new Date();
  const [claimed] = await db
    .update(firmChatHandoffs)
    .set({ status: "delivered", updatedAt: now })
    .where(and(owned(workspaceId, id, environment), eq(firmChatHandoffs.status, "replied")))
    .returning();
  if (claimed) {
    return {
      state: "reply",
      text: claimed.replyText ?? "",
      cards: claimed.replyCards ?? [],
    };
  }
  const [renewed] = await db
    .update(firmChatHandoffs)
    .set({
      leaseUntil: new Date(now.getTime() + FIRM_CHAT_HANDOFF_LEASE_MS),
      updatedAt: now,
    })
    .where(
      and(
        owned(workspaceId, id, environment),
        eq(firmChatHandoffs.status, "pending"),
        gt(firmChatHandoffs.expiresAt, now),
      ),
    )
    .returning({ id: firmChatHandoffs.id });
  if (renewed) return { state: "waiting" };
  const [row] = await db
    .select()
    .from(firmChatHandoffs)
    .where(owned(workspaceId, id, environment))
    .limit(1);
  if (!row) throw httpError(404, "Handoff not found");
  if (row.status === "replied") return collect(workspaceId, id, environment);
  // Already stored in the thread; the chat client skips the duplicate.
  if (row.status === "persisted" && row.replyText) {
    return { state: "reply", text: row.replyText, cards: row.replyCards ?? [] };
  }
  return { state: "closed" };
}

export async function waitForFirmChatHandoff(
  workspaceId: string,
  id: string,
  environment: ChatEnvironment,
  waitMs: number,
  signal?: AbortSignal,
): Promise<HandoffWaitResult> {
  const first = await collect(workspaceId, id, environment);
  if (first.state !== "waiting" || waitMs <= 0 || signal?.aborted) return first;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      if (waiters.get(id) === done) waiters.delete(id);
      resolve();
    };
    const timer = setTimeout(done, Math.min(waitMs, FIRM_CHAT_HANDOFF_MAX_WAIT_MS));
    waiters.get(id)?.();
    waiters.set(id, done);
    signal?.addEventListener("abort", done, { once: true });
    // A reply may have landed between the first check and registering.
    void db
      .select({ status: firmChatHandoffs.status })
      .from(firmChatHandoffs)
      .where(eq(firmChatHandoffs.id, id))
      .limit(1)
      .then(([row]) => {
        if (row?.status !== "pending") done();
      })
      .catch(done);
  });
  if (signal?.aborted) return { state: "waiting" };
  return collect(workspaceId, id, environment);
}

/**
 * Firm stopped waiting. A later reply goes straight into the thread.
 * With `close`, the handoff is finished and its token stops working.
 */
export async function releaseFirmChatHandoff(
  workspaceId: string,
  id: string,
  environment: ChatEnvironment,
  close: boolean,
): Promise<void> {
  const [row] = await db
    .select()
    .from(firmChatHandoffs)
    .where(owned(workspaceId, id, environment))
    .limit(1);
  if (!row) throw httpError(404, "Handoff not found");
  const now = new Date();
  if (close || !row.threadId) {
    await db
      .update(firmChatHandoffs)
      .set({ status: "closed", leaseUntil: null, updatedAt: now })
      .where(and(eq(firmChatHandoffs.id, id), eq(firmChatHandoffs.status, "pending")));
  } else {
    await db
      .update(firmChatHandoffs)
      .set({ leaseUntil: null, updatedAt: now })
      .where(eq(firmChatHandoffs.id, id));
    const age = now.getTime() - row.createdAt.getTime();
    if (row.status === "pending" && age >= FIRM_CHAT_HANDOFF_REPLY_DEADLINE_MS) {
      const [fresh] = await db
        .select()
        .from(firmChatHandoffs)
        .where(eq(firmChatHandoffs.id, id))
        .limit(1);
      if (fresh?.status === "pending") await markHandoffOutcome(fresh, "timed_out");
    }
  }
  wake(id);
  const [after] = await db
    .select()
    .from(firmChatHandoffs)
    .where(eq(firmChatHandoffs.id, id))
    .limit(1);
  if (after?.status === "replied") {
    if (after.threadId) {
      await persistHeldReply(after);
    } else {
      await db
        .update(firmChatHandoffs)
        .set({ status: "closed", updatedAt: new Date() })
        .where(and(eq(firmChatHandoffs.id, id), eq(firmChatHandoffs.status, "replied")));
    }
  }
}

/** Store replies nobody collected and drop old handoffs. */
export async function sweepFirmChatHandoffs(now = new Date()): Promise<number> {
  const stale = await db
    .select()
    .from(firmChatHandoffs)
    .where(
      and(
        eq(firmChatHandoffs.status, "replied"),
        or(isNull(firmChatHandoffs.leaseUntil), lt(firmChatHandoffs.leaseUntil, now)),
      ),
    )
    .limit(50);
  let stored = 0;
  for (const row of stale) {
    if (!row.threadId) {
      await db
        .update(firmChatHandoffs)
        .set({ status: "closed", updatedAt: now })
        .where(and(eq(firmChatHandoffs.id, row.id), eq(firmChatHandoffs.status, "replied")));
      continue;
    }
    try {
      if (await persistHeldReply(row)) stored += 1;
    } catch (error) {
      logger.warn(
        { handoffId: row.id, error: error instanceof Error ? error.message : String(error) },
        "firm chat handoff sweep failed",
      );
    }
  }
  await db
    .delete(firmChatHandoffs)
    .where(
      and(
        lt(firmChatHandoffs.expiresAt, new Date(now.getTime() - RETENTION_MS)),
        sql`${firmChatHandoffs.status} <> 'replied'`,
      ),
    );
  return stored;
}


/** Visible reply deadline. Matches Firm's five-minute wait. */
export const FIRM_CHAT_HANDOFF_REPLY_DEADLINE_MS = 5 * 60_000;

async function resolveRequestMessageId(row: DbFirmChatHandoff): Promise<string | null> {
  if (row.requestMessageId) return row.requestMessageId;
  if (!row.threadId) return null;
  const [found] = await db
    .select({ id: chatThreadMessages.id })
    .from(chatThreadMessages)
    .where(
      and(
        eq(chatThreadMessages.workspaceId, row.workspaceId),
        eq(chatThreadMessages.threadId, row.threadId),
        eq(chatThreadMessages.speakerKind, "user"),
        isNull(chatThreadMessages.deletedAt),
        lt(chatThreadMessages.createdAt, new Date(row.createdAt.getTime() + 15_000)),
      ),
    )
    .orderBy(desc(chatThreadMessages.createdAt))
    .limit(1);
  return found?.id ?? null;
}

async function storeHandoffNotice(
  row: DbFirmChatHandoff,
  state: "timed_out" | "not_delivered",
): Promise<void> {
  if (!row.threadId || row.noticeMessageId) return;
  const requestMessageId = await resolveRequestMessageId(row);
  const body =
    state === "not_delivered"
      ? "Couldn't deliver to " + row.agentName
      : row.agentName + " didn't respond";
  const result = await postFirmChatMessage(row.workspaceId, row.threadId, {
    body,
    speakerKind: "claude",
    source: "firm_chat",
    cards: [
      {
        type: "handoff-status",
        state,
        handoffId: row.id,
        agentName: row.agentName,
        webhookId: row.webhookId,
      },
    ],
    authorContactId: null,
    authorName: row.agentName,
    replyToMessageId: requestMessageId,
  });
  await db
    .update(firmChatHandoffs)
    .set({
      noticeMessageId: result.message.id,
      requestMessageId: requestMessageId,
      updatedAt: new Date(),
    })
    .where(eq(firmChatHandoffs.id, row.id));
}

async function clearHandoffNotice(row: DbFirmChatHandoff): Promise<void> {
  if (!row.noticeMessageId) return;
  await db
    .update(chatThreadMessages)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(eq(chatThreadMessages.id, row.noticeMessageId));
}

async function markHandoffOutcome(
  row: DbFirmChatHandoff,
  state: "timed_out" | "not_delivered",
): Promise<boolean> {
  const [updated] = await db
    .update(firmChatHandoffs)
    .set({ status: state, leaseUntil: null, updatedAt: new Date() })
    .where(and(eq(firmChatHandoffs.id, row.id), eq(firmChatHandoffs.status, "pending")))
    .returning();
  if (!updated) return false;
  try {
    await storeHandoffNotice(updated, state);
  } catch (error) {
    logger.warn(
      { handoffId: row.id, error: error instanceof Error ? error.message : String(error) },
      "firm chat handoff notice could not be stored",
    );
  }
  return true;
}

export async function markFirmChatHandoffUndelivered(
  workspaceId: string,
  id: string,
  environment: ChatEnvironment,
): Promise<void> {
  const [row] = await db
    .select()
    .from(firmChatHandoffs)
    .where(owned(workspaceId, id, environment))
    .limit(1);
  if (!row) throw httpError(404, "Handoff not found");
  if (row.status !== "pending") return;
  await markHandoffOutcome(row, "not_delivered");
}

export async function timeoutDueFirmChatHandoffs(now = new Date()): Promise<number> {
  const deadline = new Date(now.getTime() - FIRM_CHAT_HANDOFF_REPLY_DEADLINE_MS);
  const due = await db
    .select()
    .from(firmChatHandoffs)
    .where(
      and(
        eq(firmChatHandoffs.status, "pending"),
        lt(firmChatHandoffs.createdAt, deadline),
        or(isNull(firmChatHandoffs.leaseUntil), lt(firmChatHandoffs.leaseUntil, now)),
      ),
    )
    .limit(50);
  let marked = 0;
  for (const row of due) {
    if (await markHandoffOutcome(row, "timed_out")) marked += 1;
  }
  return marked;
}

export async function prepareFirmChatHandoffRetry(
  workspaceId: string,
  id: string,
  environment: ChatEnvironment,
) {
  const [row] = await db
    .select()
    .from(firmChatHandoffs)
    .where(owned(workspaceId, id, environment))
    .limit(1);
  if (!row) throw httpError(404, "Handoff not found");
  if (row.status !== "timed_out" && row.status !== "not_delivered") {
    throw httpError(409, "That turn is not waiting for a retry");
  }
  let message = row.requestText?.trim() || "";
  if (!message && row.requestMessageId) {
    const [original] = await db
      .select({ body: chatThreadMessages.body })
      .from(chatThreadMessages)
      .where(eq(chatThreadMessages.id, row.requestMessageId))
      .limit(1);
    message = original?.body?.trim() || "";
  }
  if (!message) throw httpError(409, "The original message is no longer available");
  const created = await createFirmChatHandoff(workspaceId, {
    threadId: row.threadId,
    agentName: row.agentName,
    environment,
    authorContactId: row.authorContactId,
    requestMessageId: row.requestMessageId,
    requestText: message,
    webhookId: row.webhookId,
    retryOfId: row.id,
  });
  await db
    .update(firmChatHandoffs)
    .set({ status: "closed", leaseUntil: null, updatedAt: new Date() })
    .where(eq(firmChatHandoffs.id, row.id));
  await clearHandoffNotice(row);
  return {
    ...created,
    webhookId: row.webhookId,
    agentName: row.agentName,
    message,
    threadId: row.threadId,
    previousHandoffId: row.id,
  };
}

export function startFirmChatHandoffSweeper(intervalMs = 15_000): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweepFirmChatHandoffs()
      .then(() => timeoutDueFirmChatHandoffs())
      .catch((error: unknown) => {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "firm chat handoff sweeper failed",
        );
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
