/**
 * OS-223: 1Password unlock requests. An agent asks, the owner approves in
 * Firm, and the Mac helper runs the unlock and reports the result.
 * No model sits in this path and no secret is ever stored or sent.
 */
import { and, desc, eq, gt, inArray, lte, or } from "drizzle-orm";

import type {
  CreateUnlockRequestInput,
  CreateUnlockRequestResult,
  ResolveUnlockRequestsResult,
  UnlockRequest,
  UnlockRequestResultInput,
  UnlockRequestStatus,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import {
  agents,
  chatThreadMessages,
  unlockRequests,
  type DbUnlockRequest,
} from "../db/schema.js";
import { newId } from "../lib/crypto.js";
import {
  publishChatThreadMessageWorkspaceUpdated,
  publishEntityWorkspaceUpdated,
} from "../lib/workspace-events.js";
import { getOrCreateFirmChatThread, postFirmChatMessage } from "./firm-chat.js";

export const UNLOCK_REQUEST_TTL_MS = 2 * 60 * 1000;

const ACTIVE_STATUSES = ["open", "approved"];

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function normalizeUnlockMachine(machine: string): string {
  return oneLine(machine).toLowerCase();
}

export function toUnlockRequest(row: DbUnlockRequest): UnlockRequest {
  return {
    kind: "unlock_request",
    id: row.id,
    requester: row.requester,
    requestedBy: row.requestedBy,
    reason: row.reason,
    machine: row.machine,
    status: row.status as UnlockRequestStatus,
    threadId: row.threadId,
    messageId: row.messageId,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Mirror the new state onto the chat card and wake live clients. */
async function broadcast(row: DbUnlockRequest): Promise<UnlockRequest> {
  const request = toUnlockRequest(row);
  if (row.messageId) {
    await db
      .update(chatThreadMessages)
      .set({ unlockRequest: request, updatedAt: new Date() })
      .where(
        and(
          eq(chatThreadMessages.workspaceId, row.workspaceId),
          eq(chatThreadMessages.id, row.messageId),
        ),
      );
  }
  if (row.threadId) {
    publishChatThreadMessageWorkspaceUpdated(row.workspaceId, row.threadId);
  }
  publishEntityWorkspaceUpdated(row.workspaceId, "unlock_request", row.id);
  return request;
}

/**
 * Open requests expire 2 minutes after creation. Approved requests the
 * helper never finishes expire 2 minutes after approval.
 */
export async function expireStaleUnlockRequests(workspaceId: string): Promise<void> {
  const now = new Date();
  const staleApproved = new Date(now.getTime() - UNLOCK_REQUEST_TTL_MS);
  const rows = await db
    .update(unlockRequests)
    .set({ status: "expired", resolvedAt: now, updatedAt: now })
    .where(
      and(
        eq(unlockRequests.workspaceId, workspaceId),
        or(
          and(
            eq(unlockRequests.status, "open"),
            lte(unlockRequests.expiresAt, now),
          ),
          and(
            eq(unlockRequests.status, "approved"),
            lte(unlockRequests.approvedAt, staleApproved),
          ),
        ),
      ),
    )
    .returning();
  for (const row of rows) await broadcast(row);
}

function scheduleExpiry(workspaceId: string): void {
  const timer = setTimeout(() => {
    void expireStaleUnlockRequests(workspaceId).catch((error) => {
      console.warn(
        "unlock request expiry failed:",
        error instanceof Error ? error.message : error,
      );
    });
  }, UNLOCK_REQUEST_TTL_MS + 500);
  timer.unref();
}

async function findActive(
  workspaceId: string,
  machine: string,
): Promise<DbUnlockRequest | undefined> {
  const [row] = await db
    .select()
    .from(unlockRequests)
    .where(
      and(
        eq(unlockRequests.workspaceId, workspaceId),
        eq(unlockRequests.machine, machine),
        inArray(unlockRequests.status, ACTIVE_STATUSES),
      ),
    )
    .limit(1);
  return row;
}

async function findById(workspaceId: string, id: string): Promise<DbUnlockRequest> {
  const [row] = await db
    .select()
    .from(unlockRequests)
    .where(and(eq(unlockRequests.workspaceId, workspaceId), eq(unlockRequests.id, id)))
    .limit(1);
  if (!row) throw httpError(404, "Unlock request not found");
  return row;
}

export async function createUnlockRequest(
  workspaceId: string,
  input: CreateUnlockRequestInput & {
    apiKeyId: string | null;
    apiKeyName: string | null;
    contactId: string | null;
  },
): Promise<CreateUnlockRequestResult> {
  await expireStaleUnlockRequests(workspaceId);
  const machine = normalizeUnlockMachine(input.machine);
  const requester = oneLine(input.requester);
  const reason = oneLine(input.reason);

  const existing = await findActive(workspaceId, machine);
  if (existing) return { unlockRequest: toUnlockRequest(existing), deduped: true };

  let requestedBy = input.apiKeyName?.trim() || null;
  if (input.apiKeyId) {
    const [agent] = await db
      .select({ name: agents.name, enabled: agents.enabled })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.apiKeyId, input.apiKeyId)))
      .limit(1);
    if (agent && !agent.enabled) throw httpError(403, "Agent is disabled");
    if (agent?.name) requestedBy = agent.name;
  }

  const thread = await getOrCreateFirmChatThread(workspaceId, { scope: "global" });
  const now = new Date();
  const [created] = await db
    .insert(unlockRequests)
    .values({
      id: newId(),
      workspaceId,
      requester,
      requestedBy,
      requestedByApiKeyId: input.apiKeyId,
      reason,
      machine,
      status: "open",
      threadId: thread.id,
      createdAt: now,
      expiresAt: new Date(now.getTime() + UNLOCK_REQUEST_TTL_MS),
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();
  if (!created) {
    const raced = await findActive(workspaceId, machine);
    if (raced) return { unlockRequest: toUnlockRequest(raced), deduped: true };
    throw httpError(409, "Unlock request changed while creating; try again");
  }

  let messageId: string;
  try {
    const posted = await postFirmChatMessage(workspaceId, thread.id, {
      body: `${requester} asks to unlock 1Password on ${machine}: ${reason}`,
      speakerKind: "agent",
      source: "proactive_routine",
      authorContactId: input.contactId,
      authorName: "1Password unlock",
      recipient: { recipientKind: "user" },
      unlockRequest: (id) => toUnlockRequest({ ...created, messageId: id }),
    });
    messageId = posted.message.id;
  } catch (error) {
    await db.delete(unlockRequests).where(eq(unlockRequests.id, created.id));
    throw error;
  }

  const [linked] = await db
    .update(unlockRequests)
    .set({ messageId })
    .where(eq(unlockRequests.id, created.id))
    .returning();
  scheduleExpiry(workspaceId);
  return { unlockRequest: await broadcast(linked ?? created), deduped: false };
}

export async function listUnlockRequests(
  workspaceId: string,
  input: { status?: UnlockRequestStatus | "active"; machine?: string },
): Promise<UnlockRequest[]> {
  await expireStaleUnlockRequests(workspaceId);
  const status = input.status ?? "active";
  const conditions = [
    eq(unlockRequests.workspaceId, workspaceId),
    status === "active"
      ? inArray(unlockRequests.status, ACTIVE_STATUSES)
      : eq(unlockRequests.status, status),
  ];
  if (input.machine?.trim()) {
    conditions.push(eq(unlockRequests.machine, normalizeUnlockMachine(input.machine)));
  }
  const rows = await db
    .select()
    .from(unlockRequests)
    .where(and(...conditions))
    .orderBy(desc(unlockRequests.createdAt))
    .limit(50);
  return rows.map(toUnlockRequest);
}

export async function approveUnlockRequest(
  workspaceId: string,
  id: string,
): Promise<UnlockRequest> {
  await expireStaleUnlockRequests(workspaceId);
  const now = new Date();
  const [row] = await db
    .update(unlockRequests)
    .set({ status: "approved", approvedAt: now, updatedAt: now })
    .where(
      and(
        eq(unlockRequests.workspaceId, workspaceId),
        eq(unlockRequests.id, id),
        eq(unlockRequests.status, "open"),
        gt(unlockRequests.expiresAt, now),
      ),
    )
    .returning();
  if (!row) {
    const current = await findById(workspaceId, id);
    throw httpError(409, `Unlock request is ${current.status}`);
  }
  scheduleExpiry(workspaceId);
  return broadcast(row);
}

export async function reportUnlockRequestResult(
  workspaceId: string,
  id: string,
  input: UnlockRequestResultInput,
): Promise<UnlockRequest> {
  const status: UnlockRequestStatus = input.ok ? "unlocked" : "failed";
  const now = new Date();
  const error = input.ok ? null : oneLine(input.error ?? "") || "Unlock failed";
  const [row] = await db
    .update(unlockRequests)
    .set({ status, error, resolvedAt: now, updatedAt: now })
    .where(
      and(
        eq(unlockRequests.workspaceId, workspaceId),
        eq(unlockRequests.id, id),
        eq(unlockRequests.status, "approved"),
      ),
    )
    .returning();
  if (!row) {
    const current = await findById(workspaceId, id);
    if (current.status === status) return toUnlockRequest(current);
    throw httpError(409, `Unlock request is ${current.status}`);
  }
  return broadcast(row);
}

export async function resolveAllUnlockRequests(
  workspaceId: string,
  input: { machine?: string },
): Promise<ResolveUnlockRequestsResult> {
  await expireStaleUnlockRequests(workspaceId);
  const now = new Date();
  const conditions = [
    eq(unlockRequests.workspaceId, workspaceId),
    inArray(unlockRequests.status, ACTIVE_STATUSES),
  ];
  if (input.machine?.trim()) {
    conditions.push(eq(unlockRequests.machine, normalizeUnlockMachine(input.machine)));
  }
  const rows = await db
    .update(unlockRequests)
    .set({ status: "unlocked", resolvedAt: now, updatedAt: now })
    .where(and(...conditions))
    .returning();
  const resolved: UnlockRequest[] = [];
  for (const row of rows) resolved.push(await broadcast(row));
  return { resolved: resolved.length, unlockRequests: resolved };
}
