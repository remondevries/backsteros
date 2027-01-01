import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

import type {
  EmailThreadComment,
  EmailThreadMetadata,
  UpdateEmailThreadMetadataInput,
} from "@backsteros/contracts";
import { shouldClearInboxUpdatedOnUserWrite } from "@backsteros/contracts";

import { db } from "../db/index.js";
import {
  contacts,
  emailThreadComments,
  emailThreads,
  entityCounters,
  organizations,
  projects,
  type DbEmailThread,
  type DbEmailThreadComment,
  type DbProject,
} from "../db/schema.js";
import { isAutomatedMailSkipStatus } from "../lib/automated-mail.js";
import { emailThreadIdFor, newId } from "../lib/crypto.js";
import {
  canPromoteEmailThreadWorkflowStatus,
  isAgentMailOutboundMessage,
  isNewerInboundMessage,
  parseEmailInboundCursorTime,
  shouldBounceWaitingThreadOnInbound,
  shouldRetriageEmailThreadOnInbound,
  type EmailWorkflowPromoteStatus,
} from "../lib/email-status-labels.js";
import { invalidateAgentMailMessageListCache } from "../lib/agentmail-message-list-cache.js";

/**
 * Internal patch for email thread metadata writes. Cursor fields are not on the
 * public update schema — only webhook/list ingest and sync apply may set them.
 */
export type EmailThreadMetadataPatch = UpdateEmailThreadMetadataInput & {
  lastProcessedInboundMessageId?: string | null;
  lastProcessedInboundAt?: string | null;
};

/** Fields that appear on GET /email/messages enrichment — not ingest cursors. */
function emailThreadPatchAffectsList(patch: EmailThreadMetadataPatch): boolean {
  return (
    patch.status !== undefined ||
    patch.priority !== undefined ||
    patch.assigneeId !== undefined ||
    patch.organizationId !== undefined ||
    patch.contactId !== undefined ||
    patch.projectId !== undefined ||
    patch.labelIds !== undefined ||
    patch.relatedContactIds !== undefined ||
    patch.dueDate !== undefined ||
    patch.inboxUpdatedAt !== undefined
  );
}
import {
  getContactById,
  getOrganizationById,
} from "./crm-domain.js";
import {
  assertTaskLabelIds,
  normalizeTaskLabelIds,
  touchTaskLabelsUsed,
} from "./task-labels.js";
import {
  assertRelatedContactIds,
  normalizeRelatedContactIds,
} from "./tasks-projects/shared.js";

type DbExecutor = Pick<typeof db, "select" | "insert" | "update" | "delete">;

export const EMAIL_DISPLAY_KEY = "E";

export function formatEmailDisplayId(number: number): string {
  return `${EMAIL_DISPLAY_KEY}-${number}`;
}

export function parseEmailDisplayId(displayId: string): number | null {
  const match = displayId.trim().match(/^E-(\d+)$/i);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export type EmailThreadListMeta = {
  id: string;
  number: number;
  displayId: string;
  status: EmailThreadMetadata["status"];
  priority: number;
  dueDate: string | null;
  organizationId: string | null;
  organizationName: string | null;
  contactId: string | null;
  contactName: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  projectId: string | null;
  projectName: string | null;
  projectKey: string | null;
  labelIds: string[];
  /** Null when never chosen; use partyContactIds. */
  relatedContactIds: string[] | null;
  /** Distinct contact ids from per-message parties (for multi-party list avatars). */
  partyContactIds: string[];
};

function uniquePartyContactIdsFromMap(
  parties: Record<string, { contactId?: string | null }> | null | undefined,
  fallbackContactId?: string | null,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const party of Object.values(parties ?? {})) {
    const id = party.contactId?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length === 0) {
    const fallback = fallbackContactId?.trim();
    if (fallback) ids.push(fallback);
  }
  return ids;
}

export function resolveEmailThreadKey(input: {
  threadId?: string | null;
  messageId: string;
}): string {
  const threadId = input.threadId?.trim();
  if (threadId) return threadId;
  return input.messageId.trim();
}

async function nextEmailThreadNumber(
  workspaceId: string,
  executor: DbExecutor = db,
): Promise<number> {
  const [maxRow] = await executor
    .select({
      maxNumber: sql<number>`coalesce(max(${emailThreads.number}), 0)`,
    })
    .from(emailThreads)
    .where(eq(emailThreads.workspaceId, workspaceId));
  const minNext = Number(maxRow?.maxNumber ?? 0) + 1;

  const [counter] = await executor
    .insert(entityCounters)
    .values({
      workspaceId,
      entity: "email",
      scopeId: "__workspace__",
      nextValue: minNext + 1,
    })
    .onConflictDoUpdate({
      target: [
        entityCounters.workspaceId,
        entityCounters.entity,
        entityCounters.scopeId,
      ],
      set: {
        nextValue: sql`greatest(${entityCounters.nextValue}, ${minNext}) + 1`,
        updatedAt: new Date(),
      },
    })
    .returning({ nextValue: entityCounters.nextValue });
  return counter!.nextValue - 1;
}

async function organizationExists(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
) {
  const org = await getOrganizationById(workspaceId, id, executor);
  return Boolean(org);
}

async function contactExists(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
) {
  const contact = await getContactById(workspaceId, id, executor);
  return Boolean(contact);
}

async function getProjectById(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
): Promise<DbProject | null> {
  const [row] = await executor
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.workspaceId, workspaceId),
        eq(projects.id, id),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function projectExists(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
) {
  return Boolean(await getProjectById(workspaceId, id, executor));
}

async function getEmailThreadRow(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  executor: DbExecutor = db,
) {
  const [row] = await executor
    .select()
    .from(emailThreads)
    .where(
      and(
        eq(emailThreads.workspaceId, workspaceId),
        eq(emailThreads.inboxId, inboxId),
        eq(emailThreads.threadKey, threadKey),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function getEmailThreadById(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
): Promise<DbEmailThread | null> {
  const [row] = await executor
    .select()
    .from(emailThreads)
    .where(
      and(eq(emailThreads.workspaceId, workspaceId), eq(emailThreads.id, id)),
    )
    .limit(1);
  return row ?? null;
}

export async function getEmailThreadByInboxKey(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  executor: DbExecutor = db,
): Promise<DbEmailThread | null> {
  return getEmailThreadRow(workspaceId, inboxId, threadKey, executor);
}

export async function getEmailThreadCommentRow(
  workspaceId: string,
  commentId: string,
  executor: DbExecutor = db,
): Promise<DbEmailThreadComment | null> {
  const [row] = await executor
    .select()
    .from(emailThreadComments)
    .where(
      and(
        eq(emailThreadComments.workspaceId, workspaceId),
        eq(emailThreadComments.id, commentId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function toEmailThreadMetadata(
  workspaceId: string,
  row: DbEmailThread,
): Promise<EmailThreadMetadata> {
  const [organization, contact, assignee, project] = await Promise.all([
    row.organizationId
      ? getOrganizationById(workspaceId, row.organizationId)
      : null,
    row.contactId ? getContactById(workspaceId, row.contactId) : null,
    row.assigneeId ? getContactById(workspaceId, row.assigneeId) : null,
    row.projectId ? getProjectById(workspaceId, row.projectId) : null,
  ]);
  return {
    id: row.id,
    inboxId: row.inboxId,
    threadKey: row.threadKey,
    number: row.number,
    displayId: formatEmailDisplayId(row.number),
    organizationId: row.organizationId ?? null,
    organizationName: organization?.name ?? null,
    contactId: row.contactId ?? null,
    contactName: contact?.name ?? null,
    assigneeId: row.assigneeId ?? null,
    assigneeName: assignee?.name ?? null,
    projectId: row.projectId ?? null,
    projectName: project?.name ?? null,
    projectKey: project?.key ?? null,
    messageParties: row.messageParties ?? {},
    labelIds: normalizeTaskLabelIds(row.labelIds),
    relatedContactIds: row.relatedContactIds
      ? normalizeRelatedContactIds(row.relatedContactIds)
      : null,
    status: row.status as EmailThreadMetadata["status"],
    priority: row.priority ?? 0,
    dueDate: row.dueDate ? row.dueDate.toISOString() : null,
    inboxUpdatedAt: row.inboxUpdatedAt
      ? row.inboxUpdatedAt.toISOString()
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mergeMessageParties(
  existing: Record<
    string,
    { contactId: string | null; organizationId: string | null }
  > | null | undefined,
  input: UpdateEmailThreadMetadataInput,
):
  | Record<string, { contactId: string | null; organizationId: string | null }>
  | undefined {
  const base = { ...(existing ?? {}) };
  let changed = false;

  if (input.messageParties) {
    for (const [messageId, party] of Object.entries(input.messageParties)) {
      const key = messageId.trim();
      if (!key) continue;
      base[key] = {
        contactId: party.contactId ?? null,
        organizationId: party.organizationId ?? null,
      };
      changed = true;
    }
  }

  if (input.messageParty) {
    const key = input.messageParty.messageId.trim();
    if (key) {
      const prev = base[key] ?? { contactId: null, organizationId: null };
      base[key] = {
        contactId:
          input.messageParty.contactId === undefined
            ? prev.contactId
            : input.messageParty.contactId,
        organizationId:
          input.messageParty.organizationId === undefined
            ? prev.organizationId
            : input.messageParty.organizationId,
      };
      changed = true;
    }
  }

  return changed ? base : undefined;
}

export type EnsureEmailThreadOptions = {
  /** Prefer this id when inserting (sync / leader-first). */
  id?: string;
  /** Prefer this display number when inserting (sync apply). */
  number?: number;
  /**
   * When true, insert locally even on local-core (apply path / transactions).
   * Default: forward to cloud leader when hybrid is on and executor is the pool.
   */
  skipLeaderFirst?: boolean;
};

async function insertEmailThreadRow(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  executor: DbExecutor,
  options?: EnsureEmailThreadOptions,
): Promise<typeof emailThreads.$inferSelect> {
  const id = options?.id ?? emailThreadIdFor(workspaceId, inboxId, threadKey);
  const number =
    typeof options?.number === "number" && Number.isInteger(options.number)
      ? options.number
      : await nextEmailThreadNumber(workspaceId, executor);
  const [row] = await executor
    .insert(emailThreads)
    .values({
      id,
      workspaceId,
      inboxId,
      threadKey,
      number,
      status: "triage",
      priority: 0,
    })
    .returning();
  return row!;
}

async function commitNewEmailThreadLeaderFirst(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  id: string,
): Promise<EmailThreadMetadata> {
  const { commitRestEntityWrite, buildEmailThreadRestPayload } = await import(
    "./rest-leader-write.js"
  );
  await commitRestEntityWrite({
    workspaceId,
    entity: "email_thread",
    entityId: id,
    operation: "upsert",
    payload: buildEmailThreadRestPayload(id, inboxId, threadKey, {
      status: "triage",
      priority: 0,
    }),
  });
  const row = await getEmailThreadById(workspaceId, id);
  if (!row) {
    const byKey = await getEmailThreadRow(workspaceId, inboxId, threadKey);
    if (byKey) return toEmailThreadMetadata(workspaceId, byKey);
    throw new Error("EMAIL_THREAD_CREATE_FAILED");
  }
  return toEmailThreadMetadata(workspaceId, row);
}

export async function getOrCreateEmailThreadMetadata(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  executor: DbExecutor = db,
  options?: EnsureEmailThreadOptions,
): Promise<EmailThreadMetadata> {
  const existing = await getEmailThreadRow(
    workspaceId,
    inboxId,
    threadKey,
    executor,
  );
  if (existing) {
    return toEmailThreadMetadata(workspaceId, existing);
  }

  const { shouldForwardMutationsToLeader } = await import(
    "./core-replication/leader-mutations.js"
  );
  if (
    !options?.skipLeaderFirst &&
    executor === db &&
    shouldForwardMutationsToLeader()
  ) {
    return commitNewEmailThreadLeaderFirst(
      workspaceId,
      inboxId,
      threadKey,
      options?.id ?? emailThreadIdFor(workspaceId, inboxId, threadKey),
    );
  }

  const row = await insertEmailThreadRow(
    workspaceId,
    inboxId,
    threadKey,
    executor,
    options,
  );
  if (executor === db && !options?.skipLeaderFirst) {
    const { recordEmailThreadRestSyncEvent } = await import("./sync.js");
    await recordEmailThreadRestSyncEvent(workspaceId, row, "upsert");
  }
  return toEmailThreadMetadata(workspaceId, row);
}

export type EmailThreadRegistration = {
  inboxId: string;
  threadKey: string;
};

/** Create missing thread rows so every listed message gets a display number. */
export async function ensureEmailThreadsRegistered(
  workspaceId: string,
  threads: readonly EmailThreadRegistration[],
  executor: DbExecutor = db,
): Promise<void> {
  const unique = new Map<string, EmailThreadRegistration>();
  for (const thread of threads) {
    const inboxId = thread.inboxId.trim();
    const threadKey = thread.threadKey.trim();
    if (!inboxId || !threadKey) continue;
    unique.set(emailThreadStatusLookupKey(inboxId, threadKey), {
      inboxId,
      threadKey,
    });
  }
  if (unique.size === 0) return;

  const existingRows = await executor
    .select({
      inboxId: emailThreads.inboxId,
      threadKey: emailThreads.threadKey,
    })
    .from(emailThreads)
    .where(eq(emailThreads.workspaceId, workspaceId));

  const existingKeys = new Set(
    existingRows.map((row) =>
      emailThreadStatusLookupKey(row.inboxId, row.threadKey),
    ),
  );

  const missing: EmailThreadRegistration[] = [];
  for (const thread of unique.values()) {
    const key = emailThreadStatusLookupKey(thread.inboxId, thread.threadKey);
    if (existingKeys.has(key)) continue;
    missing.push(thread);
    existingKeys.add(key);
  }
  if (missing.length === 0) return;

  const { shouldForwardMutationsToLeader } = await import(
    "./core-replication/leader-mutations.js"
  );
  if (
    executor === db &&
    shouldForwardMutationsToLeader()
  ) {
    const { commitRestEntityWriteBatch, buildEmailThreadRestPayload } =
      await import("./rest-leader-write.js");
    await commitRestEntityWriteBatch({
      workspaceId,
      changes: missing.map((thread) => {
        const id = emailThreadIdFor(workspaceId, thread.inboxId, thread.threadKey);
        return {
          entity: "email_thread" as const,
          entityId: id,
          operation: "upsert" as const,
          payload: buildEmailThreadRestPayload(
            id,
            thread.inboxId,
            thread.threadKey,
            { status: "triage", priority: 0 },
          ),
        };
      }),
    });
    return;
  }

  for (const thread of missing) {
    await getOrCreateEmailThreadMetadata(
      workspaceId,
      thread.inboxId,
      thread.threadKey,
      executor,
      { skipLeaderFirst: executor !== db },
    );
  }
}

export async function getEmailThreadByDisplayId(
  workspaceId: string,
  displayId: string,
  executor: DbExecutor = db,
): Promise<EmailThreadMetadata | null> {
  const number = parseEmailDisplayId(displayId);
  if (number == null) return null;
  const [row] = await executor
    .select()
    .from(emailThreads)
    .where(
      and(
        eq(emailThreads.workspaceId, workspaceId),
        eq(emailThreads.number, number),
      ),
    )
    .limit(1);
  return row ? toEmailThreadMetadata(workspaceId, row) : null;
}

/** Map of `inboxId\\0threadKey` → list meta for side-panel enrichment (no row create). */
export async function listEmailThreadListMetaMap(
  workspaceId: string,
  executor: DbExecutor = db,
): Promise<Map<string, EmailThreadListMeta>> {
  const rows = await executor
    .select({
      id: emailThreads.id,
      inboxId: emailThreads.inboxId,
      threadKey: emailThreads.threadKey,
      number: emailThreads.number,
      status: emailThreads.status,
      priority: emailThreads.priority,
      dueDate: emailThreads.dueDate,
      organizationId: emailThreads.organizationId,
      contactId: emailThreads.contactId,
      assigneeId: emailThreads.assigneeId,
      projectId: emailThreads.projectId,
      messageParties: emailThreads.messageParties,
      labelIds: emailThreads.labelIds,
      relatedContactIds: emailThreads.relatedContactIds,
    })
    .from(emailThreads)
    .where(eq(emailThreads.workspaceId, workspaceId));

  const organizationIds = [
    ...new Set(
      rows
        .map((row) => row.organizationId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const contactIds = [
    ...new Set(
      rows.flatMap((row) =>
        [row.contactId, row.assigneeId].filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        ),
      ),
    ),
  ];
  const projectIds = [
    ...new Set(
      rows
        .map((row) => row.projectId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];

  const organizationNameById = new Map<string, string>();
  if (organizationIds.length > 0) {
    const organizationRows = await executor
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(
        and(
          eq(organizations.workspaceId, workspaceId),
          inArray(organizations.id, organizationIds),
          isNull(organizations.deletedAt),
        ),
      );
    for (const organization of organizationRows) {
      organizationNameById.set(organization.id, organization.name);
    }
  }

  const contactNameById = new Map<string, string>();
  if (contactIds.length > 0) {
    const contactRows = await executor
      .select({ id: contacts.id, name: contacts.name })
      .from(contacts)
      .where(
        and(
          eq(contacts.workspaceId, workspaceId),
          inArray(contacts.id, contactIds),
          isNull(contacts.deletedAt),
        ),
      );
    for (const contact of contactRows) {
      contactNameById.set(contact.id, contact.name);
    }
  }

  const projectById = new Map<
    string,
    { name: string; key: string }
  >();
  if (projectIds.length > 0) {
    const projectRows = await executor
      .select({
        id: projects.id,
        name: projects.name,
        key: projects.key,
      })
      .from(projects)
      .where(
        and(
          eq(projects.workspaceId, workspaceId),
          inArray(projects.id, projectIds),
          isNull(projects.deletedAt),
        ),
      );
    for (const project of projectRows) {
      projectById.set(project.id, { name: project.name, key: project.key });
    }
  }

  const map = new Map<string, EmailThreadListMeta>();
  for (const row of rows) {
    const project = row.projectId ? projectById.get(row.projectId) : null;
    map.set(`${row.inboxId}\0${row.threadKey}`, {
      id: row.id,
      number: row.number,
      displayId: formatEmailDisplayId(row.number),
      status: row.status as EmailThreadMetadata["status"],
      priority: row.priority ?? 0,
      dueDate: row.dueDate ? row.dueDate.toISOString() : null,
      organizationId: row.organizationId ?? null,
      organizationName: row.organizationId
        ? (organizationNameById.get(row.organizationId) ?? null)
        : null,
      contactId: row.contactId ?? null,
      contactName: row.contactId
        ? (contactNameById.get(row.contactId) ?? null)
        : null,
      assigneeId: row.assigneeId ?? null,
      assigneeName: row.assigneeId
        ? (contactNameById.get(row.assigneeId) ?? null)
        : null,
      projectId: row.projectId ?? null,
      projectName: project?.name ?? null,
      projectKey: project?.key ?? null,
      labelIds: normalizeTaskLabelIds(row.labelIds),
      relatedContactIds: row.relatedContactIds
        ? normalizeRelatedContactIds(row.relatedContactIds)
        : null,
      partyContactIds: uniquePartyContactIdsFromMap(
        row.messageParties as
          | Record<string, { contactId?: string | null }>
          | null
          | undefined,
        row.contactId,
      ),
    });
  }
  return map;
}

/** @deprecated Prefer listEmailThreadListMetaMap */
export async function listEmailThreadStatusMap(
  workspaceId: string,
  executor: DbExecutor = db,
): Promise<Map<string, EmailThreadMetadata["status"]>> {
  const meta = await listEmailThreadListMetaMap(workspaceId, executor);
  const map = new Map<string, EmailThreadMetadata["status"]>();
  for (const [key, value] of meta) {
    map.set(key, value.status);
  }
  return map;
}

export function emailThreadStatusLookupKey(
  inboxId: string,
  threadKey: string,
): string {
  return `${inboxId}\0${threadKey}`;
}

export async function updateEmailThreadMetadata(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  input: EmailThreadMetadataPatch,
  executor: DbExecutor = db,
  /** When inserting a new thread row, use this id (sync / leader-first). */
  id: string = emailThreadIdFor(workspaceId, inboxId, threadKey),
  /** When inserting, prefer this display number from the leader snapshot. */
  preferredNumber?: number,
): Promise<EmailThreadMetadata | null> {
  if (
    input.organizationId &&
    !(await organizationExists(workspaceId, input.organizationId, executor))
  ) {
    throw new Error("ORGANIZATION_NOT_FOUND");
  }
  if (
    input.contactId &&
    !(await contactExists(workspaceId, input.contactId, executor))
  ) {
    throw new Error("CONTACT_NOT_FOUND");
  }
  if (
    input.assigneeId &&
    !(await contactExists(workspaceId, input.assigneeId, executor))
  ) {
    throw new Error("CONTACT_NOT_FOUND");
  }
  if (
    input.projectId &&
    !(await projectExists(workspaceId, input.projectId, executor))
  ) {
    throw new Error("PROJECT_NOT_FOUND");
  }
  const labelIds =
    input.labelIds === undefined
      ? undefined
      : normalizeTaskLabelIds(input.labelIds);
  if (labelIds) await assertTaskLabelIds(workspaceId, labelIds, executor);
  const relatedContactIds = input.relatedContactIds
    ? normalizeRelatedContactIds(input.relatedContactIds)
    : input.relatedContactIds;
  if (relatedContactIds) {
    await assertRelatedContactIds(workspaceId, relatedContactIds, executor);
  }

  const existing = await getEmailThreadRow(
    workspaceId,
    inboxId,
    threadKey,
    executor,
  );
  const now = new Date();
  const dueDate =
    input.dueDate === undefined
      ? undefined
      : input.dueDate
        ? new Date(input.dueDate)
        : null;
  let inboxUpdatedAt: Date | null | undefined = undefined;
  if (
    shouldClearInboxUpdatedOnUserWrite(input) ||
    input.inboxUpdatedAt === null
  ) {
    inboxUpdatedAt = null;
  } else if (typeof input.inboxUpdatedAt === "string") {
    const parsed = new Date(input.inboxUpdatedAt);
    if (!Number.isNaN(parsed.getTime())) {
      inboxUpdatedAt = parsed;
    }
  }
  const nextMessageParties = mergeMessageParties(
    existing?.messageParties,
    input,
  );
  const patch = {
    organizationId:
      input.organizationId === undefined ? undefined : input.organizationId,
    contactId: input.contactId === undefined ? undefined : input.contactId,
    assigneeId: input.assigneeId === undefined ? undefined : input.assigneeId,
    projectId: input.projectId === undefined ? undefined : input.projectId,
    labelIds,
    relatedContactIds,
    ...(nextMessageParties !== undefined
      ? { messageParties: nextMessageParties }
      : {}),
    status: input.status,
    priority: input.priority,
    dueDate,
    ...(inboxUpdatedAt !== undefined ? { inboxUpdatedAt } : {}),
    ...(() => {
      // Leader-only forward cursor: reject backward last_processed_inbound_at
      // from a stale Mac replica (OS-188).
      if (input.lastProcessedInboundAt === undefined) {
        if (input.lastProcessedInboundMessageId === undefined) return {};
        return {
          lastProcessedInboundMessageId:
            input.lastProcessedInboundMessageId?.trim() || null,
        };
      }
      if (input.lastProcessedInboundAt === null) {
        return {
          lastProcessedInboundAt: null as Date | null,
          ...(input.lastProcessedInboundMessageId !== undefined
            ? {
                lastProcessedInboundMessageId:
                  input.lastProcessedInboundMessageId?.trim() || null,
              }
            : {}),
        };
      }
      const parsed = new Date(input.lastProcessedInboundAt);
      if (Number.isNaN(parsed.getTime())) return {};
      const storedMs = parseEmailInboundCursorTime(
        existing?.lastProcessedInboundAt ?? null,
      );
      const nextMs = parsed.getTime();
      if (storedMs != null && nextMs < storedMs) {
        // Ignore backward cursor (+ paired id) from forwarded mutations.
        return {};
      }
      return {
        lastProcessedInboundAt: parsed,
        ...(input.lastProcessedInboundMessageId !== undefined
          ? {
              lastProcessedInboundMessageId:
                input.lastProcessedInboundMessageId?.trim() || null,
            }
          : {}),
      };
    })(),
    updatedAt: now,
  };

  if (labelIds) {
    const before = new Set(normalizeTaskLabelIds(existing?.labelIds));
    await touchTaskLabelsUsed(
      workspaceId,
      labelIds.filter((labelId) => !before.has(labelId)),
      executor,
    );
  }

  if (existing) {
    const [row] = await executor
      .update(emailThreads)
      .set(patch)
      .where(eq(emailThreads.id, existing.id))
      .returning();
    if (row && emailThreadPatchAffectsList(input)) {
      invalidateAgentMailMessageListCache(workspaceId);
    }
    return row ? toEmailThreadMetadata(workspaceId, row) : null;
  }

  const number =
    typeof preferredNumber === "number" && Number.isInteger(preferredNumber)
      ? preferredNumber
      : await nextEmailThreadNumber(workspaceId, executor);
  // Seed the inbound cursor on insert so a row first created as Waiting does
  // not treat an older client message as new (OS-188).
  const insertInboundAt =
    input.lastProcessedInboundAt === undefined ||
    input.lastProcessedInboundAt === null
      ? now
      : (() => {
          const parsed = new Date(input.lastProcessedInboundAt);
          return Number.isNaN(parsed.getTime()) ? now : parsed;
        })();
  const [row] = await executor
    .insert(emailThreads)
    .values({
      id,
      workspaceId,
      inboxId,
      threadKey,
      number,
      status: input.status ?? "triage",
      priority: input.priority ?? 0,
      dueDate: dueDate === undefined ? null : dueDate,
      organizationId: input.organizationId ?? null,
      contactId: input.contactId ?? null,
      assigneeId: input.assigneeId ?? null,
      projectId: input.projectId ?? null,
      messageParties: nextMessageParties ?? {},
      labelIds: labelIds ?? [],
      relatedContactIds: relatedContactIds ?? null,
      lastProcessedInboundMessageId:
        input.lastProcessedInboundMessageId === undefined
          ? null
          : input.lastProcessedInboundMessageId?.trim() || null,
      lastProcessedInboundAt: insertInboundAt,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (row && emailThreadPatchAffectsList(input)) {
    invalidateAgentMailMessageListCache(workspaceId);
  }
  return row ? toEmailThreadMetadata(workspaceId, row) : null;
}

/** Patch thread metadata leader-first when hybrid; otherwise local write + sync_event. */
export async function patchEmailThreadMetadataLeaderAware(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  patch: EmailThreadMetadataPatch,
): Promise<EmailThreadMetadata | null> {
  const existing = await getEmailThreadRow(workspaceId, inboxId, threadKey);
  const { shouldForwardMutationsToLeader } = await import(
    "./core-replication/leader-mutations.js"
  );
  if (shouldForwardMutationsToLeader()) {
    const { commitRestEntityWrite, buildEmailThreadRestPayload } = await import(
      "./rest-leader-write.js"
    );
    const id =
      existing?.id ?? emailThreadIdFor(workspaceId, inboxId, threadKey);
    await commitRestEntityWrite({
      workspaceId,
      entity: "email_thread",
      entityId: id,
      operation: "upsert",
      payload: buildEmailThreadRestPayload(id, inboxId, threadKey, patch),
    });
    if (emailThreadPatchAffectsList(patch)) {
      invalidateAgentMailMessageListCache(workspaceId);
    }
    if (patch.status) {
      void import("./agentmail-settings.js").then((mod) =>
        mod.syncAgentMailEmailStatusLabel(
          workspaceId,
          inboxId,
          threadKey,
          patch.status!,
        ),
      );
    }
    const row = await getEmailThreadRow(workspaceId, inboxId, threadKey);
    return row ? toEmailThreadMetadata(workspaceId, row) : null;
  }
  const meta = await updateEmailThreadMetadata(
    workspaceId,
    inboxId,
    threadKey,
    patch,
    db,
    existing?.id,
  );
  if (meta) {
    const row = await getEmailThreadById(workspaceId, meta.id);
    if (row) {
      const { recordEmailThreadRestSyncEvent } = await import("./sync.js");
      await recordEmailThreadRestSyncEvent(workspaceId, row, "upsert");
    }
    if (patch.status) {
      void import("./agentmail-settings.js").then((mod) =>
        mod.syncAgentMailEmailStatusLabel(
          workspaceId,
          inboxId,
          threadKey,
          patch.status!,
        ),
      );
    }
  }
  return meta;
}

/**
 * Best-effort auto-promote while the reply agent works (`in_progress`) or after
 * a composed draft is ready (`in_review`). Never downgrades terminal statuses.
 */
export async function promoteEmailThreadWorkflowStatus(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  next: EmailWorkflowPromoteStatus,
): Promise<EmailThreadMetadata | null> {
  try {
    const meta = await getOrCreateEmailThreadMetadata(
      workspaceId,
      inboxId,
      threadKey,
    );
    if (!canPromoteEmailThreadWorkflowStatus(meta.status, next)) {
      return meta;
    }
    return await patchEmailThreadMetadataLeaderAware(
      workspaceId,
      inboxId,
      threadKey,
      { status: next },
    );
  } catch (error) {
    console.warn(
      "[email] workflow status promote failed",
      inboxId,
      threadKey,
      next,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/**
 * Best-effort: when a new inbound message lands on an existing thread that is
 * not Triage, move it back to Triage (and clear Updated) so the reply is
 * obvious. Does not invent thread rows — list/open paths create those.
 *
 * Decide by time (and id): retriage when the inbound is newer than the stored
 * cursor. Poll never seed-only-swallows a real reply; one-off seeding of
 * existing threads belongs in migration 0207. A webhook for an id the poll
 * already processed no-ops; a poll that sees a reply the webhook missed
 * retriages. Never move the cursor backwards when the list lags the webhook.
 *
 * Waiting/Done: a missed client reply older than the last outbound (or the
 * time the thread entered Waiting) advances the cursor only — it must not
 * bounce status.
 */
export async function retriageEmailThreadOnInbound(
  workspaceId: string,
  inboxId: string,
  input: {
    threadId?: string | null;
    messageId?: string | null;
    /** ISO / epoch of the inbound message (required for time-based compare). */
    messageAt?: string | Date | number | null;
    /** Latest outbound/`sent` message time on the thread (poll path). */
    lastOutboundAt?: string | Date | number | null;
    labels?: readonly string[] | null;
    /** Sender for automated-mail skip (OS-195). */
    from?: string | null;
    /** Headers for automated-mail skip (OS-195). */
    headers?:
      | Array<{ name: string; value: string }>
      | Record<string, string>
      | null;
    source?: "event" | "poll";
  },
): Promise<EmailThreadMetadata | null> {
  const messageId = input.messageId?.trim() || "";
  const threadId = input.threadId?.trim() || "";
  if (!threadId && !messageId) return null;
  const threadKey = resolveEmailThreadKey({
    threadId: threadId || null,
    messageId,
  });
  if (!threadKey) return null;
  if (isAgentMailOutboundMessage(input.labels)) {
    return null;
  }
  try {
    const existing = await getEmailThreadRow(workspaceId, inboxId, threadKey);
    if (!existing) return null;

    const storedInboundId = existing.lastProcessedInboundMessageId ?? null;
    const storedInboundAt = existing.lastProcessedInboundAt ?? null;
    const isNewInbound =
      messageId.length > 0 &&
      isNewerInboundMessage({
        storedId: storedInboundId,
        storedAt: storedInboundAt,
        candidateId: messageId,
        candidateAt: input.messageAt,
      });

    // Same / older inbound — never bounce Waiting back to Triage, never move
    // the cursor backwards when a lagging list trails the webhook.
    if (messageId && !isNewInbound) {
      return toEmailThreadMetadata(workspaceId, existing);
    }

    const skipAutomated = isAutomatedMailSkipStatus({
      from: input.from?.trim() || "",
      headers: input.headers,
    });

    const mayBounceStatus =
      !skipAutomated &&
      shouldRetriageEmailThreadOnInbound(existing.status) &&
      shouldBounceWaitingThreadOnInbound({
        status: existing.status,
        inboundAt: input.messageAt,
        lastOutboundAt: input.lastOutboundAt,
        waitingEnteredAt: existing.updatedAt,
      });

    const patch: EmailThreadMetadataPatch = {};
    if (mayBounceStatus) {
      // Clear Updated so the thread lands cleanly in Triage, not the Updated group.
      patch.status = "triage";
      patch.inboxUpdatedAt = null;
    }
    if (isNewInbound) {
      patch.lastProcessedInboundMessageId = messageId;
      const atMs = parseEmailInboundCursorTime(input.messageAt);
      if (atMs != null) {
        patch.lastProcessedInboundAt = new Date(atMs).toISOString();
      }
      // No timestamp → leave cursor time alone (do not invent `now`).
    }
    if (Object.keys(patch).length === 0) {
      return toEmailThreadMetadata(workspaceId, existing);
    }
    return await patchEmailThreadMetadataLeaderAware(
      workspaceId,
      inboxId,
      threadKey,
      patch,
    );
  } catch (error) {
    console.warn(
      "[email] inbound retriage failed",
      inboxId,
      threadKey,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

function toEmailThreadComment(row: DbEmailThreadComment): EmailThreadComment {
  const author = row.author === "agent" ? "agent" : "user";
  return {
    id: row.id,
    emailThreadId: row.emailThreadId,
    body: row.body ?? "",
    author,
    authorUserId: row.authorUserId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listEmailThreadComments(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  executor: DbExecutor = db,
): Promise<EmailThreadComment[]> {
  const thread = await getEmailThreadRow(
    workspaceId,
    inboxId,
    threadKey,
    executor,
  );
  if (!thread) return [];
  const rows = await executor
    .select()
    .from(emailThreadComments)
    .where(
      and(
        eq(emailThreadComments.workspaceId, workspaceId),
        eq(emailThreadComments.emailThreadId, thread.id),
        isNull(emailThreadComments.deletedAt),
      ),
    )
    .orderBy(asc(emailThreadComments.createdAt));
  return rows.map(toEmailThreadComment);
}

export async function createEmailThreadComment(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  input: {
    body: string;
    author?: "user" | "agent";
    /** Required for `user` notes so PowerSync can enforce ownership (OS-210). */
    authorUserId?: string | null;
  },
  id: string = newId(),
  executor: DbExecutor = db,
  options?: { emailThreadId?: string },
): Promise<EmailThreadComment> {
  const metadata = await getOrCreateEmailThreadMetadata(
    workspaceId,
    inboxId,
    threadKey,
    executor,
    {
      id: options?.emailThreadId,
      skipLeaderFirst: executor !== db,
    },
  );
  const now = new Date();
  const author = input.author === "agent" ? "agent" : "user";
  const authorUserId =
    author === "agent"
      ? null
      : typeof input.authorUserId === "string" && input.authorUserId.trim()
        ? input.authorUserId.trim()
        : null;
  const [row] = await executor
    .insert(emailThreadComments)
    .values({
      id,
      workspaceId,
      emailThreadId: metadata.id,
      body: input.body.trim(),
      author,
      authorUserId,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return toEmailThreadComment(row!);
}

export async function updateEmailThreadComment(
  workspaceId: string,
  commentId: string,
  body: string,
  executor: DbExecutor = db,
): Promise<EmailThreadComment | null> {
  const [row] = await executor
    .update(emailThreadComments)
    .set({
      body: body.trim(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(emailThreadComments.workspaceId, workspaceId),
        eq(emailThreadComments.id, commentId),
        isNull(emailThreadComments.deletedAt),
      ),
    )
    .returning();
  return row ? toEmailThreadComment(row) : null;
}

export async function deleteEmailThreadComment(
  workspaceId: string,
  commentId: string,
  executor: DbExecutor = db,
): Promise<boolean> {
  const [row] = await executor
    .update(emailThreadComments)
    .set({
      deletedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(emailThreadComments.workspaceId, workspaceId),
        eq(emailThreadComments.id, commentId),
        isNull(emailThreadComments.deletedAt),
      ),
    )
    .returning({ id: emailThreadComments.id });
  return Boolean(row);
}

/** Remove local thread metadata + comments when the AgentMail thread is gone. */
export async function deleteEmailThreadLocal(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
  executor: DbExecutor = db,
): Promise<boolean> {
  const deleted = await executor
    .delete(emailThreads)
    .where(
      and(
        eq(emailThreads.workspaceId, workspaceId),
        eq(emailThreads.inboxId, inboxId),
        eq(emailThreads.threadKey, threadKey),
      ),
    )
    .returning({ id: emailThreads.id });
  if (deleted.length > 0) {
    invalidateAgentMailMessageListCache(workspaceId);
  }
  return deleted.length > 0;
}

/**
 * Delete thread metadata leader-first when hybrid; otherwise local DELETE + sync_event.
 * Twin LWW does not propagate hard deletes — callers must use this, not deleteEmailThreadLocal alone.
 */
export async function deleteEmailThreadLeaderAware(
  workspaceId: string,
  inboxId: string,
  threadKey: string,
): Promise<boolean> {
  const existing = await getEmailThreadRow(workspaceId, inboxId, threadKey);
  if (!existing) return false;

  const { shouldForwardMutationsToLeader } = await import(
    "./core-replication/leader-mutations.js"
  );
  if (shouldForwardMutationsToLeader()) {
    const { commitRestEntityWrite, buildEmailThreadRestPayload } = await import(
      "./rest-leader-write.js"
    );
    await commitRestEntityWrite({
      workspaceId,
      entity: "email_thread",
      entityId: existing.id,
      operation: "delete",
      payload: buildEmailThreadRestPayload(
        existing.id,
        inboxId,
        threadKey,
        {},
      ),
    });
    invalidateAgentMailMessageListCache(workspaceId);
    return true;
  }

  const ok = await deleteEmailThreadLocal(workspaceId, inboxId, threadKey);
  if (ok) {
    const { recordEmailThreadRestSyncEvent } = await import("./sync.js");
    await recordEmailThreadRestSyncEvent(workspaceId, existing, "delete");
    // deleteEmailThreadLocal already invalidated the list cache.
  }
  return ok;
}
