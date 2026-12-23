import type {
  ApiKey,
  Area,
  BankAccount,
  CashflowPlannerEntry,
  ClientEstimate,
  Document,
  DocumentSearchResult,
  FinancialCategory,
  FinancialGoal,
  FinancialImportBatch,
  FinancialRecurring,
  FinancialTransaction,
  Project,
  Task,
  TaskActivity,
  TaskComment,
} from "@backsteros/contracts";
import { CLIENT_ESTIMATE_STATUSES } from "@backsteros/contracts";

import { normalizeTaskLabelIds } from "../services/task-labels.js";
import { formatTaskDisplayKey } from "./task-filters.js";

import type {
  DbApiKey,
  DbArea,
  DbBankAccount,
  DbCashflowPlannerEntry,
  DbClientEstimate,
  DbDocument,
  DbFinancialCategory,
  DbFinancialGoal,
  DbFinancialImportBatch,
  DbFinancialRecurring,
  DbFinancialTransaction,
  DbProject,
  DbTask,
  DbTaskActivity,
  DbTaskComment,
} from "../db/schema.js";
import {
  activityActorName,
  type TaskCommentListRow,
} from "../services/task-comments.js";
import type { TaskActivityListRow } from "../services/task-activities.js";

export function toIso(date: Date | null | undefined): string | null {
  if (!date) {
    return null;
  }
  return date.toISOString();
}

export function toProject(row: DbProject): Project {
  const budgets = Array.isArray(row.budgets)
    ? row.budgets.filter(
        (
          entry,
        ): entry is {
          period: "monthly" | "weekly" | "quarterly";
          amountCents: number;
        } =>
          entry != null &&
          typeof entry === "object" &&
          (entry.period === "monthly" ||
            entry.period === "weekly" ||
            entry.period === "quarterly") &&
          typeof entry.amountCents === "number" &&
          Number.isFinite(entry.amountCents) &&
          entry.amountCents > 0,
      )
    : [];
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    summary: row.summary,
    description: row.description,
    organizationId: row.organizationId,
    areaId: row.areaId,
    area: row.area as Project["area"],
    startDate: toIso(row.startDate),
    dueDate: toIso(row.dueDate),
    icon: row.icon,
    color: row.color,
    type: row.type as Project["type"],
    provider: (row.provider as Project["provider"]) ?? null,
    category: (row.category as Project["category"]) ?? null,
    githubRepository: row.githubRepository ?? null,
    cloudflareZoneId: row.cloudflareZoneId ?? null,
    penpotProjectId: row.penpotProjectId ?? null,
    localPath: row.localPath ?? row.localWorkingDirectory ?? null,
    developmentPath:
      row.developmentPath ??
      (row.development?.kind === "server" ? row.development.path : null),
    productionPath:
      row.productionPath ?? row.production?.path ?? row.productionLocation ?? null,
    localWorkingDirectory: row.localPath ?? row.localWorkingDirectory ?? null,
    developmentLocation:
      row.developmentPath ??
      (row.development?.kind === "server"
        ? row.development.path
        : null) ??
      row.developmentLocation ??
      row.localPath ??
      row.localWorkingDirectory ??
      null,
    productionLocation:
      row.productionPath ?? row.productionLocation ?? row.production?.path ?? null,
    development: row.development ?? null,
    production: row.production ?? null,
    leadAgentContactId: row.leadAgentContactId ?? null,
    channel: row.channel ?? null,
    channelStatus:
      row.channelStatus === "connecting" ||
      row.channelStatus === "needs_details" ||
      row.channelStatus === "active"
        ? row.channelStatus
        : "inactive",
    channelStage:
      row.channelStage === "looking_for_room" ||
      row.channelStage === "joining_room" ||
      row.channelStage === "creating_room" ||
      row.channelStage === "adding_users" ||
      row.channelStage === "finishing"
        ? row.channelStage
        : null,
    channelPendingLink: row.channelPendingLink ?? null,
    channelRequestedAt: toIso(row.channelRequestedAt),
    localLocation: row.localLocation ?? null,
    developmentSetupStatus:
      row.developmentSetupStatus === "pending" ||
      row.developmentSetupStatus === "ready" ||
      row.developmentSetupStatus === "failed"
        ? row.developmentSetupStatus
        : null,
    developmentSetupError: row.developmentSetupError ?? null,
    developmentSetupUpdatedAt: toIso(row.developmentSetupUpdatedAt),
    healthCheckMode:
      (row.healthCheckMode as Project["healthCheckMode"]) ?? null,
    healthCheckDomain: row.healthCheckDomain ?? null,
    platform: (row.platform as Project["platform"]) ?? null,
    service: (row.service as Project["service"]) ?? null,
    hourlyRateCents:
      row.hourlyRateCents == null || !Number.isFinite(row.hourlyRateCents)
        ? null
        : Math.max(0, Math.round(row.hourlyRateCents)),
    budgets,
    labelIds: normalizeTaskLabelIds(row.labelIds),
    status: row.status as Project["status"],
    priority: row.priority,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

/**
 * Map a task row to the API shape. Pass `projectKey` (string, or null for no
 * project) to include the display `key` (e.g. PF-41); omit to leave it out.
 */
export function toTask(row: DbTask, projectKey?: string | null): Task {
  const relatedContactIds = Array.isArray(row.relatedContactIds)
    ? row.relatedContactIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
  const relatedOrganizationIds = Array.isArray(row.relatedOrganizationIds)
    ? row.relatedOrganizationIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
  const linkedEmailIds = Array.isArray(row.linkedEmailIds)
    ? row.linkedEmailIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
  return {
    id: row.id,
    projectId: row.projectId,
    contactId: row.contactId,
    assigneeId: row.assigneeId,
    relatedContactIds,
    relatedOrganizationIds,
    linkedEmailIds,
    labelIds: normalizeTaskLabelIds(row.labelIds),
    number: row.number,
    ...(projectKey !== undefined
      ? { key: formatTaskDisplayKey(projectKey, row.number) }
      : {}),
    title: row.title,
    description: row.description,
    status: row.status as Task["status"],
    priority: row.priority,
    sortOrder: row.sortOrder,
    dueDate: toIso(row.dueDate),
    dueEndDate: toIso(row.dueEndDate),
    followUpDate: toIso(row.followUpDate),
    triagedAt: toIso(row.triagedAt),
    inbox: row.inbox,
    support: row.support,
    notification: row.notification,
    links: row.links ?? [],
    penpotFileId: row.penpotFileId ?? null,
    penpotPageId: row.penpotPageId ?? null,
    penpotObjectId: row.penpotObjectId ?? null,
    agentChatId: row.agentChatId ?? null,
    executionLocation:
      row.executionLocation === "development" ||
      row.executionLocation === "production" ||
      row.executionLocation === "local"
        ? row.executionLocation
        : null,
    executionLocationLockedAt: toIso(row.executionLocationLockedAt),
    agentWorkingContactId: row.agentWorkingContactId ?? null,
    agentWorkingStartedAt: toIso(row.agentWorkingStartedAt),
    agentWorkingLabel: row.agentWorkingLabel ?? null,
    agentWorkingKind:
      row.agentWorkingKind === "working" || row.agentWorkingKind === "reviewing"
        ? row.agentWorkingKind
        : row.agentWorkingContactId
          ? "working"
          : null,
    linkedCommitShas: row.linkedCommitShas ?? [],
    automateCompletion: row.automateCompletion ?? false,
    autoReviewDeliveryStatus:
      row.autoReviewDeliveryStatus === "pending" ||
      row.autoReviewDeliveryStatus === "delivered" ||
      row.autoReviewDeliveryStatus === "failed"
        ? row.autoReviewDeliveryStatus
        : null,
    habitId: row.habitId ?? null,
    completedAt: toIso(row.completedAt),
    agentCreatedAt: toIso(row.agentCreatedAt),
    agentInboxApprovedAt: toIso(row.agentInboxApprovedAt),
    inboxUpdatedAt: toIso(row.inboxUpdatedAt),
    trackedMinutes: row.trackedMinutes ?? null,
    trackedDurationSeconds: row.trackedDurationSeconds ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

export function toTaskComment(
  row: DbTaskComment | TaskCommentListRow,
): TaskComment {
  const listRow = row as TaskCommentListRow;
  const authorContactId = row.authorContactId ?? null;
  const isGenericAgent = row.authorUserId == null && authorContactId == null;
  const visibility =
    row.visibility === "internal" ? "internal" : "client_visible";
  const authorSide =
    row.authorSide === "client" || row.authorSide === "team"
      ? row.authorSide
      : null;
  const emailDirection =
    row.emailDirection === "inbound" || row.emailDirection === "outbound"
      ? row.emailDirection
      : null;
  const importedByActor =
    row.importedByActor === "user" || row.importedByActor === "agent"
      ? row.importedByActor
      : null;
  const occurredAt = row.occurredAt ?? row.createdAt;
  return {
    id: row.id,
    taskId: row.taskId,
    parentCommentId: row.parentCommentId ?? null,
    authorUserId: row.authorUserId,
    authorContactId,
    authorEmail: row.authorEmail,
    authorName: isGenericAgent
      ? "Agent"
      : activityActorName({
          actorUserId: row.authorUserId,
          actorContactId: authorContactId,
          actorEmail: row.authorEmail ?? listRow.userEmail ?? listRow.contactEmail ?? null,
          userDisplayName: listRow.userDisplayName ?? null,
          contactName: listRow.contactName ?? null,
        }),
    body: row.body,
    visibility,
    authorSide,
    emailMessageId: row.emailMessageId ?? null,
    emailDirection,
    emailSender: row.emailSender ?? null,
    occurredAt: occurredAt.toISOString(),
    importedAt: toIso(row.importedAt),
    importedByContactId: row.importedByContactId ?? null,
    importedByActor,
    resolvedAt: toIso(row.resolvedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

export function toTaskActivity(
  row: DbTaskActivity | TaskActivityListRow,
): TaskActivity {
  const data =
    row.data && typeof row.data === "object" && !Array.isArray(row.data)
      ? (row.data as Record<string, unknown>)
      : {};
  const listRow = row as TaskActivityListRow;
  return {
    id: row.id,
    taskId: row.taskId,
    type: row.type as TaskActivity["type"],
    actorUserId: row.actorUserId,
    actorContactId: row.actorContactId ?? null,
    actorEmail: row.actorEmail,
    actorName: activityActorName({
      actorUserId: row.actorUserId,
      actorContactId: row.actorContactId,
      actorEmail: row.actorEmail ?? listRow.userEmail ?? null,
      actorName: row.actorName,
      userDisplayName: listRow.userDisplayName ?? null,
    }),
    data,
    body: row.body ?? null,
    parentId: row.parentId ?? null,
    resolvedAt: toIso(row.resolvedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt
      ? row.updatedAt.toISOString()
      : row.createdAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
    projectId:
      listRow.projectId !== undefined ? (listRow.projectId ?? null) : undefined,
    taskNumber:
      listRow.taskNumber !== undefined
        ? listRow.taskNumber == null
          ? null
          : Number(listRow.taskNumber)
        : undefined,
    taskTitle:
      listRow.taskTitle !== undefined ? (listRow.taskTitle ?? null) : undefined,
  };
}

export function toApiKey(row: DbApiKey): ApiKey {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes as ApiKey["scopes"],
    contactId: row.contactId ?? null,
    expiresAt: toIso(row.expiresAt),
    lastUsedAt: toIso(row.lastUsedAt),
    lastUsedAddress: row.lastUsedAddress ?? null,
    createdAt: row.createdAt.toISOString(),
    revokedAt: toIso(row.revokedAt),
    hasRecoverableSecret: Boolean(row.secretCiphertext?.trim()),
  };
}

export function toDocument(row: DbDocument): Document {
  return {
    id: row.id,
    type: row.type as Document["type"],
    projectId: row.projectId,
    parentId: row.parentId,
    kind: row.kind as Document["kind"],
    icon: row.icon,
    sortOrder: row.sortOrder,
    journalDate: row.journalDate,
    path: row.path,
    title: row.title,
    storageKey: row.storageKey,
    contentType: row.contentType,
    byteSize: row.byteSize,
    checksum: row.checksum,
    snippet: row.snippet,
    contentVersion: row.contentVersion,
    contentEtag: row.contentEtag,
    publishStatus: (row.publishStatus as Document["publishStatus"]) ?? "concept",
    publishSlug: row.publishSlug ?? null,
    seoTitle: row.seoTitle ?? null,
    seoDescription: row.seoDescription ?? null,
    audience: (row.audience as Document["audience"]) ?? "group",
    contactIds: row.contactIds ?? null,
    placementFolderId: row.placementFolderId ?? null,
    coverStorageKey: row.coverStorageKey ?? null,
    coverContentType: row.coverContentType ?? null,
    trackedMinutes: row.trackedMinutes ?? null,
    trackedDurationSeconds: row.trackedDurationSeconds ?? null,
    lastTrackedAt: toIso(row.lastTrackedAt),
    docKey: row.docKey ?? null,
    properties: (row.properties ?? {}) as Document["properties"],
    frontMatterValid: row.frontMatterValid ?? true,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

export function toArea(row: DbArea): Area {
  const parent =
    row.parent === "personal" ||
    row.parent === "business" ||
    row.parent === "clients"
      ? row.parent
      : null;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    parent,
    icon: row.icon,
    color: row.color,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

export function toSearchResult(row: DbDocument): DocumentSearchResult {
  return {
    id: row.id,
    type: row.type as DocumentSearchResult["type"],
    projectId: row.projectId,
    path: row.path,
    title: row.title,
    snippet: row.snippet,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toBankAccount(row: DbBankAccount): BankAccount {
  const type =
    row.type === "credit_card" ||
    row.type === "savings" ||
    row.type === "investment" ||
    row.type === "bank_account"
      ? row.type
      : "bank_account";
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    key: row.key,
    name: row.name,
    ibanOrMask: row.ibanOrMask,
    currency: row.currency,
    type,
    avatarStorageKey: row.avatarStorageKey,
    avatarContentType: row.avatarContentType,
    color: row.color ?? null,
    moneybirdFinancialAccountId: row.moneybirdFinancialAccountId ?? null,
    moneybirdLastSyncedAt: toIso(row.moneybirdLastSyncedAt ?? null),
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

export function toFinancialCategory(row: DbFinancialCategory): FinancialCategory {
  const kind =
    row.kind === "income" || row.kind === "expense" || row.kind === "transfer"
      ? row.kind
      : "expense";
  const listing = row.listing === "excluded" ? "excluded" : "regular";
  const budgetCents =
    row.budgetCents == null || row.budgetCents === 0 ? null : row.budgetCents;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    parentId: row.parentId,
    kind,
    listing,
    icon: row.icon ?? null,
    budgetCents,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

export function toFinancialGoal(
  row: DbFinancialGoal,
  savedCents = 0,
): FinancialGoal {
  const listing =
    row.listing === "ready_to_spend" || row.listing === "archive"
      ? row.listing
      : "active";
  const savingMode =
    row.savingMode === "daily" ||
    row.savingMode === "weekly" ||
    row.savingMode === "yearly"
      ? row.savingMode
      : "monthly";
  const goalAmountCents =
    row.goalAmountCents == null || row.goalAmountCents === 0
      ? null
      : row.goalAmountCents;
  const contributionCents =
    row.contributionCents == null || row.contributionCents === 0
      ? null
      : row.contributionCents;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    listing,
    icon: row.icon ?? null,
    goalAmountCents,
    startDate: row.startDate ?? null,
    endDate: row.endDate ?? null,
    contributionCents,
    savingMode,
    savedCents: Number.isFinite(savedCents) ? Math.trunc(savedCents) : 0,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

function normalizeEstimateToContactIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = raw.filter(
    (id): id is string => typeof id === "string" && id.trim().length > 0,
  );
  return [...new Set(ids.map((id) => id.trim()))];
}

export function toClientEstimate(row: DbClientEstimate): ClientEstimate {
  const legacy: Record<string, ClientEstimate["status"]> = {
    draft: "concept",
    published: "in_review",
    archived: "declined",
  };
  const status =
    row.status &&
    (CLIENT_ESTIMATE_STATUSES as readonly string[]).includes(row.status)
      ? (row.status as ClientEstimate["status"])
      : (legacy[row.status ?? ""] ?? "concept");
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    number: row.number ?? null,
    organizationId: row.organizationId ?? null,
    projectId: row.projectId ?? null,
    title: row.title,
    subtitle: row.subtitle ?? null,
    clientLabel: row.clientLabel ?? null,
    authorContactId: row.authorContactId ?? null,
    authorName: row.authorName ?? null,
    toContactIds: normalizeEstimateToContactIds(row.toContactIds),
    versionLabel: row.versionLabel ?? null,
    documentDate: row.documentDate ?? null,
    status,
    totalAmountCents:
      row.totalAmountCents == null ? null : row.totalAmountCents,
    proposalMarkdown: row.proposalMarkdown ?? "",
    estimateMarkdown: row.estimateMarkdown ?? "",
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

export function toFinancialRecurring(
  row: DbFinancialRecurring,
): FinancialRecurring {
  const amountCents =
    row.amountCents == null || row.amountCents === 0 ? null : row.amountCents;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    icon: row.icon ?? null,
    categoryId: row.categoryId ?? null,
    amountCents,
    nextDate: row.nextDate ?? null,
    archived: Boolean(row.archived),
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

export function toCashflowPlannerEntry(
  row: DbCashflowPlannerEntry,
): CashflowPlannerEntry {
  const entryType =
    row.entryType === "income" || row.entryType === "expense"
      ? row.entryType
      : "expense";
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    entryType,
    name: row.name,
    amountCents: Math.max(0, row.amountCents ?? 0),
    dueDate: row.dueDate,
    groupLabel: row.groupLabel ?? null,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

export function toFinancialImportBatch(
  row: DbFinancialImportBatch,
): FinancialImportBatch {
  const dialect =
    row.dialect === "ing_nl" ||
    row.dialect === "amex_nl" ||
    row.dialect === "unknown"
      ? row.dialect
      : "unknown";
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    bankAccountId: row.bankAccountId,
    originalFilename: row.originalFilename,
    storageKey: row.storageKey,
    dialect,
    rowCount: row.rowCount,
    insertedCount: row.insertedCount,
    duplicateCount: row.duplicateCount,
    errorCount: row.errorCount,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toFinancialTransaction(
  row: DbFinancialTransaction,
): FinancialTransaction {
  const raw =
    row.raw && typeof row.raw === "object" && !Array.isArray(row.raw)
      ? Object.fromEntries(
          Object.entries(row.raw as Record<string, unknown>).map(([key, value]) => [
            key,
            value == null ? "" : String(value),
          ]),
        )
      : {};
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    bankAccountId: row.bankAccountId,
    importBatchId: row.importBatchId,
    bookedOn: row.bookedOn,
    amountCents: row.amountCents,
    currency: row.currency,
    payee: row.payee,
    counterparty: row.counterparty,
    memo: row.memo,
    displayName: row.displayName,
    balanceAfterCents: row.balanceAfterCents,
    externalId: row.externalId,
    fingerprint: row.fingerprint,
    sourceCode: row.sourceCode,
    sourceType: row.sourceType,
    settlementState: row.settlementState,
    raw,
    organizationId: row.organizationId,
    projectId: row.projectId,
    categoryId: row.categoryId,
    goalId: row.goalId,
    recurringId: row.recurringId,
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
