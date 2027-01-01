import { and, eq, sql } from "drizzle-orm";

import { DENNIS_HEALTH_API_KEY_ID } from "../health/access.js";
import { db, sqlClient } from "../../db/index.js";
import {
  apiKeyAuditLogs,
  apiKeys,
  entityCounters,
  users,
  contacts,
  projects,
  workspaceMembers,
  workspaceSettings,
  workspaces,
} from "../../db/schema.js";
import { appendOpsLog } from "../../lib/ops-log-buffer.js";
import type { CoreReplicationRole } from "./config.js";
import { getCoreReplicationConfig } from "./config.js";
import type { ReplicatedTable } from "./constants.js";
import { REPLICATED_TABLES } from "./constants.js";
import { preserveApiKeySecret } from "./direction-policy.js";
import { sanitizeAgentsRowForReplication } from "./agent-replication.js";
import { mergeIntegrationSecretsRow } from "./integration-secrets-merge.js";
import { sanitizeWorkspaceIntegrationSecretsRowForReplication } from "./integration-secrets-replication.js";
import {
  guardCloudApiKeyApplyFromLocal,
  resolveCloudApiKeyMaterialFromLocal,
  resolveCloudWorkspaceOwnerUserId,
  shouldSkipUnknownCloudApiKeyFromLocal,
} from "./cloud-key-apply-guard.js";
import {
  SAFE_USER_ROLE_FROM_LOCAL,
  SAFE_WORKSPACE_MEMBER_ROLE_FROM_LOCAL,
  resolveCloudRoleFromLocal,
} from "./cloud-role-apply-guard.js";
import {
  buildBindPlaceholder,
  serializeBindValue,
} from "./bind-values.js";
import {
  listTableArrayColumns,
  listTableColumns,
  setReplicationCursorsAfterBootstrap,
  tableExists,
  toIso,
} from "./cursors.js";
import { mergeWorkspaceSettingsForRole } from "./machine-local-settings.js";
import {
  documentContentMetaFromRow,
  shouldApplyByUpdatedAt,
  shouldApplyDocumentRow,
} from "./rules.js";
import {
  isForeignKeyViolation,
  isHealableSoftUnique,
  readPgError,
} from "./soft-unique-conflicts.js";
import {
  naturalKeyColumnsFor,
  naturalKeyForkWinner,
} from "./natural-key-conflicts.js";
import {
  isTaskNumberUniqueViolation,
  taskNumberKeeper,
  taskNumberScopeId,
} from "./task-number-conflicts.js";
import {
  EMAIL_THREAD_COUNTER_ENTITY,
  EMAIL_THREAD_COUNTER_SCOPE,
  emailThreadNumberKeeper,
  isEmailThreadNumberUniqueViolation,
} from "./email-thread-number-conflicts.js";
import { mergeEntityCounter } from "./entity-counter-merge.js";
import { getTableSpec, rowIdFromPk, type KnownTable, type TableSpec } from "./tables.js";
import {
  publishProjectUpdateWorkspaceUpdated,
  publishProjectWorkspaceUpdated,
} from "../../lib/workspace-events.js";
import {
  recordReplicationDeadLetter,
  toApplyFailed,
} from "./dead-letters.js";
import type {
  ReplicationApplyDirection,
  ReplicationApplyFailed,
  ReplicationApplyResponse,
  ReplicationChange,
  ReplicationRow,
} from "./types.js";

async function foreignKeyExists(
  table: typeof users | typeof contacts | typeof projects,
  id: string | null | undefined,
): Promise<boolean> {
  if (!id) return false;
  const [row] = await db.select({ id: table.id }).from(table).where(eq(table.id, id)).limit(1);
  return Boolean(row);
}

export async function sanitizeApiKeyRow(
  row: ReplicationRow,
): Promise<ReplicationRow> {
  const userId = typeof row.user_id === "string" ? row.user_id : null;
  const contactId = typeof row.contact_id === "string" ? row.contact_id : null;
  const projectId = typeof row.project_id === "string" ? row.project_id : null;
  return {
    ...row,
    user_id: userId && (await foreignKeyExists(users, userId)) ? userId : null,
    contact_id:
      contactId && (await foreignKeyExists(contacts, contactId))
        ? contactId
        : null,
    // Absent (not null) from a peer without the column: applyApiKeyRow keeps ours.
    ...("project_id" in row
      ? {
          project_id:
            projectId && (await foreignKeyExists(projects, projectId))
              ? projectId
              : null,
        }
      : {}),
  };
}

async function readLocalUpdatedAt(
  spec: TableSpec,
  row: ReplicationRow,
): Promise<Date | null> {
  if (!(await tableExists(spec.name))) {
    return null;
  }
  const pkWhere = spec.pk
    .map((col, index) => `"${col}" = $${index + 1}`)
    .join(" AND ");
  const pkValues = spec.pk.map((col) => row[col]);
  const query = `SELECT "${spec.updatedAtColumn}" AS updated_at FROM "${spec.name}" WHERE ${pkWhere} LIMIT 1`;
  const result = await sqlClient.unsafe(query, pkValues as never[]) as {
    updated_at: Date | string;
  }[];
  if (!result[0]) return null;
  return new Date(result[0].updated_at);
}

async function readLocalDocumentMeta(
  row: ReplicationRow,
): Promise<{
  updatedAt: Date;
  byteSize: number;
  contentVersion: number;
} | null> {
  if (!(await tableExists("documents"))) {
    return null;
  }
  const id = String(row.id);
  const result = await sqlClient.unsafe(
    `SELECT updated_at, byte_size, content_version FROM documents WHERE id = $1 LIMIT 1`,
    [id],
  ) as {
    updated_at: Date | string;
    byte_size: number | string | null;
    content_version: number | string | null;
  }[];
  if (!result[0]) return null;
  return {
    updatedAt: new Date(result[0].updated_at),
    byteSize: Number(result[0].byte_size ?? 0),
    contentVersion: Number(result[0].content_version ?? 0),
  };
}

async function applyDocumentsRow(
  row: ReplicationRow,
  localRole: CoreReplicationRole,
): Promise<"applied" | "skipped"> {
  const spec = getTableSpec("documents");
  if (!spec || !(await tableExists("documents"))) {
    return "skipped";
  }

  const remoteUpdatedAt = new Date(String(row[spec.updatedAtColumn]));
  const local = await readLocalDocumentMeta(row);
  const decision = shouldApplyDocumentRow(
    localRole,
    remoteUpdatedAt,
    local?.updatedAt ?? null,
    documentContentMetaFromRow(row),
    local
      ? { byteSize: local.byteSize, contentVersion: local.contentVersion }
      : null,
  );
  if (decision === "skip") {
    return "skipped";
  }

  // JS already applied document conflict rules; do not re-gate on updated_at.
  return applyGenericRowUnchecked(spec, row, { enforceUpdatedAtGate: false });
}

/**
 * On cloud, keep existing users/workspace_members roles and demote elevated
 * roles on brand-new rows from local. Returns the (possibly rewritten) row.
 */
async function guardCloudRoleRowFromLocal(
  table: "users" | "workspace_members",
  row: ReplicationRow,
): Promise<ReplicationRow> {
  let existingRole: string | null = null;
  if (table === "users") {
    const id = typeof row.id === "string" ? row.id : null;
    if (id) {
      const [existing] = await db
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, id))
        .limit(1);
      existingRole = existing?.role ?? null;
    }
  } else {
    const workspaceId =
      typeof row.workspace_id === "string" ? row.workspace_id : null;
    const userId = typeof row.user_id === "string" ? row.user_id : null;
    if (workspaceId && userId) {
      const [existing] = await db
        .select({ role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.userId, userId),
          ),
        )
        .limit(1);
      existingRole = existing?.role ?? null;
    }
  }

  const safeDefault =
    table === "users"
      ? SAFE_USER_ROLE_FROM_LOCAL
      : SAFE_WORKSPACE_MEMBER_ROLE_FROM_LOCAL;
  const inbound =
    typeof row.role === "string" ? row.role : row.role != null ? String(row.role) : null;
  const resolved = resolveCloudRoleFromLocal(existingRole, inbound, safeDefault);
  if (resolved.ignored || resolved.demoted) {
    appendOpsLog(
      "warn",
      resolved.ignored
        ? `core replication ${table} ignored local role on cloud`
        : `core replication ${table} demoted elevated role from local on cloud`,
      table === "users"
        ? `${String(row.id)}: ${inbound ?? "(empty)"} → ${resolved.role}`
        : `${String(row.workspace_id)}/${String(row.user_id)}: ${inbound ?? "(empty)"} → ${resolved.role}`,
    );
  }
  if (inbound === resolved.role) return row;
  return { ...row, role: resolved.role };
}

async function applyGenericRow(
  spec: TableSpec,
  row: ReplicationRow,
  localRole: CoreReplicationRole,
): Promise<"applied" | "skipped"> {
  if (!(await tableExists(spec.name))) {
    return "skipped";
  }

  let gatedRow = row;
  if (
    localRole === "cloud" &&
    (spec.name === "users" || spec.name === "workspace_members")
  ) {
    gatedRow = await guardCloudRoleRowFromLocal(spec.name, row);
  }

  if (spec.name === "documents") {
    return applyDocumentsRow(gatedRow, localRole);
  }

  const naturalKey = naturalKeyColumnsFor(spec.name);
  if (naturalKey) {
    return applyNaturalKeyRow(spec, naturalKey, gatedRow, localRole);
  }

  const remoteUpdatedAt = new Date(String(gatedRow[spec.updatedAtColumn]));
  const localUpdatedAt = await readLocalUpdatedAt(spec, gatedRow);
  const decision = shouldApplyByUpdatedAt(
    spec.name as ReplicatedTable,
    localRole,
    remoteUpdatedAt,
    localUpdatedAt,
  );
  if (decision === "skip") {
    return "skipped";
  }

  return applyGenericRowUnchecked(spec, gatedRow);
}

type SqlExecutor = Pick<typeof sqlClient, "unsafe">;

function isRetryableNaturalKeyApplyError(error: unknown): boolean {
  const pg = readPgError(error);
  if (!pg) return false;
  // Concurrent apply pages race on the same fingerprint / natural key, or
  // deadlock while one side deletes the twin and the other upserts.
  return pg.code === "23505" || pg.code === "40P01";
}

/**
 * Tables whose business key is the identity (natural-key-conflicts.ts): one row
 * per key, newest updated_at wins the whole row (id included), the loser is
 * removed in the same transaction. Without this, two cores that each created
 * a row for the same key dead-letter on the secondary UNIQUE index forever.
 *
 * Concurrent twin pages can both see "no twin" then one INSERT hits 23505 —
 * retry so the next pass finds the winner and heals instead of dead-lettering.
 */
async function applyNaturalKeyRow(
  spec: TableSpec,
  keyColumns: readonly string[],
  row: ReplicationRow,
  localRole: CoreReplicationRole,
): Promise<"applied" | "skipped"> {
  const incomingId = typeof row.id === "string" ? row.id : null;
  const keyValues = keyColumns.map((col) => row[col]);
  if (
    !incomingId ||
    spec.pk.length !== 1 ||
    spec.pk[0] !== "id" ||
    keyValues.some((value) => value === null || value === undefined)
  ) {
    return applyGenericRowById(spec, row, localRole);
  }

  const keyWhere = keyColumns
    .map((col, index) => `"${col}" = $${index + 1}`)
    .join(" AND ");
  const idParam = `$${keyColumns.length + 1}`;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const twins = (await sqlClient.unsafe(
        `SELECT id, "${spec.updatedAtColumn}" AS updated_at FROM "${spec.name}" WHERE ${keyWhere} AND id <> ${idParam}`,
        [...keyValues, incomingId] as never[],
      )) as { id: string; updated_at: Date | string }[];

      if (twins.length === 0) {
        return await applyGenericRowById(spec, row, localRole);
      }

      const incoming = {
        id: incomingId,
        updatedAt: new Date(String(row[spec.updatedAtColumn])),
      };
      const survivor = twins.find(
        (twin) =>
          naturalKeyForkWinner(incoming, {
            id: twin.id,
            updatedAt: new Date(twin.updated_at),
          }) === "existing",
      );
      if (survivor) {
        // Local row wins; the peer converges when it applies our row.
        appendOpsLog(
          "info",
          `core replication natural-key fork kept local ${spec.name}`,
          `${survivor.id} over ${incomingId}`,
        );
        return "skipped";
      }

      const result = await sqlClient.begin(async (tx) => {
        await tx.unsafe(
          `DELETE FROM "${spec.name}" WHERE ${keyWhere} AND id <> ${idParam}`,
          [...keyValues, incomingId] as never[],
        );
        return applyGenericRowUnchecked(spec, row, { executor: tx });
      });
      appendOpsLog(
        "warn",
        `core replication natural-key fork replaced ${spec.name}`,
        `${twins.map((twin) => twin.id).join(",")} -> ${incomingId}`,
      );
      return result;
    } catch (error) {
      if (isRetryableNaturalKeyApplyError(error) && attempt < 3) {
        appendOpsLog(
          "warn",
          `core replication natural-key retry ${spec.name}`,
          `${readPgError(error)?.code ?? "error"} attempt ${attempt + 1} id=${incomingId}`,
        );
        continue;
      }
      throw error;
    }
  }

  return "skipped";
}

async function applyGenericRowById(
  spec: TableSpec,
  row: ReplicationRow,
  localRole: CoreReplicationRole,
): Promise<"applied" | "skipped"> {
  const remoteUpdatedAt = new Date(String(row[spec.updatedAtColumn]));
  const localUpdatedAt = await readLocalUpdatedAt(spec, row);
  const decision = shouldApplyByUpdatedAt(
    spec.name as ReplicatedTable,
    localRole,
    remoteUpdatedAt,
    localUpdatedAt,
  );
  if (decision === "skip") {
    return "skipped";
  }
  return applyGenericRowUnchecked(spec, row);
}

async function applyGenericRowUnchecked(
  spec: TableSpec,
  row: ReplicationRow,
  options?: { enforceUpdatedAtGate?: boolean; executor?: SqlExecutor },
): Promise<"applied" | "skipped"> {
  const executor: SqlExecutor = options?.executor ?? sqlClient;
  if (spec.name === "financial_transactions") {
    const fingerprint = typeof row.fingerprint === "string" ? row.fingerprint : "";
    const bankAccountId = typeof row.bank_account_id === "string" ? row.bank_account_id : "";
    const rowId = typeof row.id === "string" ? row.id : "";
    if (/^[0-9a-f]{64}$/i.test(fingerprint) && bankAccountId && rowId) {
      const existing = (await executor.unsafe(
        `SELECT 1 FROM financial_transactions WHERE id = $1 LIMIT 1`,
        [rowId] as never[],
      )) as unknown[];
      if (existing.length === 0) {
        const tombstones = (await executor.unsafe(
          `SELECT 1 FROM financial_transaction_tombstones WHERE bank_account_id = $1 AND fingerprint = $2 LIMIT 1`,
          [bankAccountId, fingerprint] as never[],
        )) as unknown[];
        if (tombstones.length > 0) {
          appendOpsLog(
            "info",
            "core replication skipped tombstoned financial transaction",
            `account=${bankAccountId} fingerprint=${fingerprint}`,
          );
          return "skipped";
        }
      }
    }
  }
  // Drop columns the local schema does not have yet so a newer peer (or a
  // newer local pushing to an older peer after deploy lag) does not 500 the
  // whole apply — e.g. mapbox_access_token before migration 0081 on cloud.
  const knownColumns = await listTableColumns(spec.name);
  const arrayColumns = await listTableArrayColumns(spec.name);
  const pkConflict = spec.pk.map((col) => `"${col}"`).join(", ");

  // Generic tables keep an updated_at SQL gate. Documents already decided via
  // shouldApplyDocumentRow (content_version / empty-body) — do not let a
  // stricter updated_at WHERE no-op while we report "applied".
  const enforceUpdatedAtGate = options?.enforceUpdatedAtGate !== false;
  const whereClause = enforceUpdatedAtGate
    ? `WHERE "${spec.name}"."${spec.updatedAtColumn}" <= EXCLUDED."${spec.updatedAtColumn}"`
    : "";

  let attemptRow = row;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const columns = Object.keys(attemptRow).filter(
      (key) => attemptRow[key] !== undefined && knownColumns.has(key),
    );
    if (columns.length === 0) {
      return "skipped";
    }
    // postgres.js cannot bind plain JS arrays/objects as query params (they
    // come from row_to_json / JSON transport). Serialize as JSON; jsonb columns
    // cast ::jsonb and Postgres array columns (text[] etc.) rebuild the array.
    const colList = columns.map((col) => `"${col}"`).join(", ");
    const placeholders = columns
      .map((col, index) =>
        buildBindPlaceholder(index + 1, attemptRow[col], arrayColumns.get(col)),
      )
      .join(", ");
    const values = columns.map((col) => serializeBindValue(attemptRow[col]));
    const setClause = columns
      .filter((col) => !spec.pk.includes(col))
      .map((col) =>
        spec.name === "chat_messages" && col === "sender_contact_id"
          ? `"${col}" = COALESCE(EXCLUDED."${col}", "${spec.name}"."${col}")`
          : `"${col}" = EXCLUDED."${col}"`,
      )
      .join(", ");
    const query = `
      INSERT INTO "${spec.name}" (${colList})
      VALUES (${placeholders})
      ON CONFLICT (${pkConflict}) DO UPDATE
      SET ${setClause}
      ${whereClause}
    `;

    try {
      const result = await executor.unsafe(query, values as never[]);
      const rowCount =
        typeof result === "object" &&
        result !== null &&
        "count" in result &&
        typeof (result as { count?: unknown }).count === "number"
          ? (result as { count: number }).count
          : Array.isArray(result)
            ? result.length
            : 0;
      return rowCount > 0 ? "applied" : "skipped";
    } catch (error) {
      if (isTaskNumberUniqueViolation(error) && spec.name === "tasks") {
        const renumbered = await renumberTaskNumberCollision(attemptRow);
        if (renumbered) {
          appendOpsLog(
            "warn",
            "core replication task-number renumber",
            `${renumbered.fromId} ${renumbered.fromNumber} -> ${renumbered.toNumber}`,
          );
          attemptRow = renumbered.row;
          continue;
        }
      }
      if (isEmailThreadNumberUniqueViolation(error) && spec.name === "email_threads") {
        const renumbered = await renumberEmailThreadNumberCollision(attemptRow);
        if (renumbered) {
          appendOpsLog(
            "warn",
            "core replication email-thread-number renumber",
            `${renumbered.fromId} ${renumbered.fromNumber} -> ${renumbered.toNumber}`,
          );
          attemptRow = renumbered.row;
          continue;
        }
      }
      if (isHealableSoftUnique(error)) {
        const healed = await softDeleteSoftUniqueLosers(spec, attemptRow, error);
        if (healed) {
          appendOpsLog(
            "warn",
            `core replication soft-unique heal ${spec.name}`,
            readPgError(error)?.constraint ?? "unique",
          );
          continue;
        }
      }
      if (isForeignKeyViolation(error)) {
        const sanitized = await sanitizeForeignKeyRow(spec, attemptRow, error);
        if (sanitized === "skip") {
          appendOpsLog(
            "warn",
            `core replication skip FK ${spec.name}`,
            readPgError(error)?.constraint ?? "fk",
          );
          return "skipped";
        }
        if (sanitized) {
          attemptRow = sanitized;
          continue;
        }
      }
      throw error;
    }
  }

  return "skipped";
}

/**
 * On tasks_workspace_scope_number_unique: keep the earlier-created task's
 * number and move the other to max(scope)+1. Never soft-deletes. Returns the
 * row to retry with (incoming number may change) plus renumber metadata for
 * ops-log, or null when the collision cannot be resolved here.
 */
async function renumberTaskNumberCollision(
  row: ReplicationRow,
): Promise<{
  row: ReplicationRow;
  fromId: string;
  fromNumber: number;
  toNumber: number;
} | null> {
  const workspaceId = typeof row.workspace_id === "string" ? row.workspace_id : null;
  const incomingId = typeof row.id === "string" ? row.id : null;
  const incomingNumber = row.number == null ? null : Number(row.number);
  if (!workspaceId || !incomingId || incomingNumber == null || !Number.isFinite(incomingNumber)) {
    return null;
  }
  if (row.legacy_source != null && row.legacy_source !== "") {
    return null;
  }

  const projectId =
    typeof row.project_id === "string" ? row.project_id : null;
  const contactId =
    typeof row.contact_id === "string" ? row.contact_id : null;

  const twins = (await sqlClient.unsafe(
    `
      SELECT id, number, created_at
      FROM tasks
      WHERE workspace_id = $1
        AND number = $2
        AND id <> $3
        AND legacy_source IS NULL
        AND coalesce('project:' || project_id, 'contact:' || contact_id, '__inbox__')
          = coalesce('project:' || $4::text, 'contact:' || $5::text, '__inbox__')
      LIMIT 1
    `,
    [workspaceId, incomingNumber, incomingId, projectId, contactId] as never[],
  )) as { id: string; number: number; created_at: Date | string }[];

  const twin = twins[0];
  if (!twin) return null;

  const incomingCreatedAt = new Date(String(row.created_at ?? row.updated_at));
  const keeper = taskNumberKeeper(
    { id: incomingId, createdAt: incomingCreatedAt },
    { id: twin.id, createdAt: new Date(twin.created_at) },
  );

  const maxRows = (await sqlClient.unsafe(
    `
      SELECT coalesce(max(number), 0)::int AS max_number
      FROM tasks
      WHERE workspace_id = $1
        AND coalesce('project:' || project_id, 'contact:' || contact_id, '__inbox__')
          = coalesce('project:' || $2::text, 'contact:' || $3::text, '__inbox__')
    `,
    [workspaceId, projectId, contactId] as never[],
  )) as { max_number: number }[];
  const nextNumber = Number(maxRows[0]?.max_number ?? 0) + 1;
  const nowIso = new Date().toISOString();
  const scopeId = taskNumberScopeId(projectId, contactId);

  await sqlClient.unsafe(
    `
      INSERT INTO entity_counters (workspace_id, entity, scope_id, next_value, updated_at)
      VALUES ($1, 'task', $2, $3, $4::timestamptz)
      ON CONFLICT (workspace_id, entity, scope_id)
      DO UPDATE SET
        next_value = greatest(entity_counters.next_value, EXCLUDED.next_value),
        updated_at = EXCLUDED.updated_at
    `,
    [workspaceId, scopeId, nextNumber + 1, nowIso] as never[],
  );

  if (keeper.id === incomingId) {
    // Incoming keeps the number — move the local twin out of the way.
    await sqlClient.unsafe(
      `
        UPDATE tasks
        SET number = $1, updated_at = $2::timestamptz
        WHERE id = $3
      `,
      [nextNumber, nowIso, twin.id] as never[],
    );
    return {
      row,
      fromId: twin.id,
      fromNumber: Number(twin.number),
      toNumber: nextNumber,
    };
  }

  // Local twin keeps the number — renumber the incoming payload and retry.
  return {
    row: {
      ...row,
      number: nextNumber,
      updated_at: nowIso,
    },
    fromId: incomingId,
    fromNumber: incomingNumber,
    toNumber: nextNumber,
  };
}

/**
 * On email_threads_workspace_number_idx: keep the earlier-created thread's
 * number and move the other to max(workspace)+1. Never deletes (thread ids are
 * referenced by comments). Returns the row to retry with, or null when the
 * collision is not a plain number clash (e.g. same thread_key fork) so the
 * caller dead-letters it.
 */
async function renumberEmailThreadNumberCollision(
  row: ReplicationRow,
): Promise<{
  row: ReplicationRow;
  fromId: string;
  fromNumber: number;
  toNumber: number;
} | null> {
  const workspaceId = typeof row.workspace_id === "string" ? row.workspace_id : null;
  const incomingId = typeof row.id === "string" ? row.id : null;
  const incomingNumber = row.number == null ? null : Number(row.number);
  if (!workspaceId || !incomingId || incomingNumber == null || !Number.isFinite(incomingNumber)) {
    return null;
  }

  const twins = (await sqlClient.unsafe(
    `
      SELECT id, number, created_at
      FROM email_threads
      WHERE workspace_id = $1
        AND number = $2
        AND id <> $3
      LIMIT 1
    `,
    [workspaceId, incomingNumber, incomingId] as never[],
  )) as { id: string; number: number; created_at: Date | string }[];

  const twin = twins[0];
  if (!twin) return null;

  // Same mail thread forked into two ids: renumbering would not help and would
  // needlessly touch the local row — let the thread_key conflict dead-letter.
  if (typeof row.inbox_id === "string" && typeof row.thread_key === "string") {
    const sameThread = (await sqlClient.unsafe(
      `
        SELECT id FROM email_threads
        WHERE workspace_id = $1 AND inbox_id = $2 AND thread_key = $3 AND id <> $4
        LIMIT 1
      `,
      [workspaceId, row.inbox_id, row.thread_key, incomingId] as never[],
    )) as { id: string }[];
    if (sameThread[0]) return null;
  }

  const incomingCreatedAt = new Date(String(row.created_at ?? row.updated_at));
  const keeper = emailThreadNumberKeeper(
    { id: incomingId, createdAt: incomingCreatedAt },
    { id: twin.id, createdAt: new Date(twin.created_at) },
  );

  const maxRows = (await sqlClient.unsafe(
    `
      SELECT coalesce(max(number), 0)::int AS max_number
      FROM email_threads
      WHERE workspace_id = $1
    `,
    [workspaceId] as never[],
  )) as { max_number: number }[];
  const nextNumber = Number(maxRows[0]?.max_number ?? 0) + 1;
  const nowIso = new Date().toISOString();

  await sqlClient.unsafe(
    `
      INSERT INTO entity_counters (workspace_id, entity, scope_id, next_value, updated_at)
      VALUES ($1, $2, $3, $4, $5::timestamptz)
      ON CONFLICT (workspace_id, entity, scope_id)
      DO UPDATE SET
        next_value = greatest(entity_counters.next_value, EXCLUDED.next_value),
        updated_at = EXCLUDED.updated_at
    `,
    [
      workspaceId,
      EMAIL_THREAD_COUNTER_ENTITY,
      EMAIL_THREAD_COUNTER_SCOPE,
      nextNumber + 1,
      nowIso,
    ] as never[],
  );

  if (keeper.id === incomingId) {
    // Incoming keeps the number — move the local twin out of the way.
    await sqlClient.unsafe(
      `
        UPDATE email_threads
        SET number = $1, updated_at = $2::timestamptz
        WHERE id = $3
      `,
      [nextNumber, nowIso, twin.id] as never[],
    );
    return {
      row,
      fromId: twin.id,
      fromNumber: Number(twin.number),
      toNumber: nextNumber,
    };
  }

  // Local twin keeps the number — renumber the incoming payload and retry.
  return {
    row: {
      ...row,
      number: nextNumber,
      updated_at: nowIso,
    },
    fromId: incomingId,
    fromNumber: incomingNumber,
    toNumber: nextNumber,
  };
}

/**
 * Soft-delete live rows that block a soft-unique index for this incoming PK.
 * Returns true when at least one loser was cleared (caller should retry).
 */
async function softDeleteSoftUniqueLosers(
  spec: TableSpec,
  row: ReplicationRow,
  error: unknown,
): Promise<boolean> {
  const info = readPgError(error);
  const constraint = info?.constraint;
  if (!constraint) return false;

  const nowIso = new Date().toISOString();
  let sqlText: string | null = null;
  let params: unknown[] = [];

  if (constraint === "tasks_habit_due_unique" && spec.name === "tasks") {
    const habitId = row.habit_id;
    const dueDate = row.due_date;
    const id = row.id;
    if (!habitId || !dueDate || !id) return false;
    sqlText = `
      UPDATE tasks
      SET deleted_at = $1::timestamptz, updated_at = $1::timestamptz
      WHERE habit_id = $2
        AND due_date = $3::timestamptz
        AND deleted_at IS NULL
        AND id <> $4
    `;
    params = [nowIso, habitId, dueDate, id];
  } else if (
    constraint === "organizations_workspace_number_unique" &&
    spec.name === "organizations"
  ) {
    const workspaceId = row.workspace_id;
    const number = row.number;
    const id = row.id;
    if (!workspaceId || number == null || !id) return false;
    sqlText = `
      UPDATE organizations
      SET deleted_at = $1::timestamptz, updated_at = $1::timestamptz
      WHERE workspace_id = $2
        AND number = $3
        AND deleted_at IS NULL
        AND id <> $4
    `;
    params = [nowIso, workspaceId, number, id];
  } else if (
    constraint === "contacts_workspace_number_unique" &&
    spec.name === "contacts"
  ) {
    const workspaceId = row.workspace_id;
    const number = row.number;
    const id = row.id;
    if (!workspaceId || number == null || !id) return false;
    sqlText = `
      UPDATE contacts
      SET deleted_at = $1::timestamptz, updated_at = $1::timestamptz
      WHERE workspace_id = $2
        AND number = $3
        AND deleted_at IS NULL
        AND id <> $4
    `;
    params = [nowIso, workspaceId, number, id];
  }

  if (!sqlText) return false;
  const result = await sqlClient.unsafe(sqlText, params as never[]);
  const count =
    typeof result === "object" &&
    result !== null &&
    "count" in result &&
    typeof (result as { count?: unknown }).count === "number"
      ? (result as { count: number }).count
      : Array.isArray(result)
        ? result.length
        : 0;
  return count > 0;
}

/**
 * Heal common FK apply failures without failing the whole twin page.
 * - documents.parent_id → null when parent missing
 * - task_activities.task_id → skip when task missing
 * - meetings.external_calendar_event_id → null when the agenda block is missing
 *   (the link is optional, ON DELETE SET NULL; the meeting must still land)
 */
async function sanitizeForeignKeyRow(
  spec: TableSpec,
  row: ReplicationRow,
  error: unknown,
): Promise<ReplicationRow | "skip" | null> {
  const constraint = readPgError(error)?.constraint ?? "";

  if (
    spec.name === "documents" &&
    constraint.includes("parent_id") &&
    row.parent_id
  ) {
    const parentId = String(row.parent_id);
    const parents = (await sqlClient.unsafe(
      `SELECT id FROM documents WHERE id = $1 LIMIT 1`,
      [parentId],
    )) as { id: string }[];
    if (!parents[0]) {
      return { ...row, parent_id: null };
    }
  }

  if (
    spec.name === "meetings" &&
    constraint.includes("external_calendar_event_id") &&
    row.external_calendar_event_id
  ) {
    const eventId = String(row.external_calendar_event_id);
    const found = (await sqlClient.unsafe(
      `SELECT id FROM external_calendar_events WHERE id = $1 LIMIT 1`,
      [eventId],
    )) as { id: string }[];
    if (!found[0]) {
      return { ...row, external_calendar_event_id: null };
    }
  }

  if (
    spec.name === "task_activities" &&
    constraint.includes("task_id") &&
    row.task_id
  ) {
    const taskId = String(row.task_id);
    const found = (await sqlClient.unsafe(
      `SELECT id FROM tasks WHERE id = $1 LIMIT 1`,
      [taskId],
    )) as { id: string }[];
    if (!found[0]) {
      return "skip";
    }
  }

  return null;
}

async function applyEntityCounterRow(
  row: ReplicationRow,
): Promise<"applied" | "skipped"> {
  const remoteUpdatedAt = new Date(String(row.updated_at));
  const workspaceId = String(row.workspace_id);
  const entity = String(row.entity);
  const scopeId = String(row.scope_id);
  const remoteNext = Number(row.next_value);
  if (!Number.isFinite(remoteNext)) {
    return "skipped";
  }

  const [existing] = await db
    .select({ updatedAt: entityCounters.updatedAt, nextValue: entityCounters.nextValue })
    .from(entityCounters)
    .where(
      and(
        eq(entityCounters.workspaceId, workspaceId),
        eq(entityCounters.entity, entity),
        eq(entityCounters.scopeId, scopeId),
      ),
    )
    .limit(1);

  // Counters are monotonic high-water marks: merge (max next_value, max
  // updated_at) instead of LWW so ties and out-of-order rows never roll back.
  const merged = mergeEntityCounter(existing ?? null, {
    nextValue: remoteNext,
    updatedAt: remoteUpdatedAt,
  });
  if (existing && !merged.changed) {
    return "skipped";
  }

  await db
    .insert(entityCounters)
    .values({
      workspaceId,
      entity,
      scopeId,
      nextValue: merged.nextValue,
      updatedAt: merged.updatedAt,
    })
    .onConflictDoUpdate({
      target: [
        entityCounters.workspaceId,
        entityCounters.entity,
        entityCounters.scopeId,
      ],
      set: {
        // greatest() in SQL too: a concurrent local bump between the read and
        // this write must not be overwritten by the merged snapshot.
        nextValue: sql`greatest(${entityCounters.nextValue}, ${merged.nextValue})`,
        updatedAt: sql`greatest(${entityCounters.updatedAt}, ${merged.updatedAt.toISOString()}::timestamptz)`,
      },
    });

  return "applied";
}

/**
 * Append-only audit log: insert once by id; never update or delete via twin.
 * If `api_key_id` is set but the key row is not local yet, throw so the page
 * records a dead letter and retries later — do not insert with a nulled FK
 * (that permanently loses the link once the cursor advances).
 * On cloud the key is never late: keys made on a local core are refused there
 * (see applyApiKeyRow), so their log rows are skipped instead of retried.
 */
async function applyApiKeyAuditLogRow(
  row: ReplicationRow,
  localRole: CoreReplicationRole,
): Promise<"applied" | "skipped"> {
  if (!(await tableExists("api_key_audit_logs"))) {
    return "skipped";
  }

  const id = String(row.id ?? "");
  if (!id) return "skipped";

  const [existing] = await db
    .select({ id: apiKeyAuditLogs.id })
    .from(apiKeyAuditLogs)
    .where(eq(apiKeyAuditLogs.id, id))
    .limit(1);
  if (existing) {
    return "skipped";
  }

  const apiKeyId =
    typeof row.api_key_id === "string" && row.api_key_id.length > 0
      ? row.api_key_id
      : null;
  if (apiKeyId) {
    const [key] = await db
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(eq(apiKeys.id, apiKeyId))
      .limit(1);
    if (localRole === "cloud" && shouldSkipUnknownCloudApiKeyFromLocal(key)) {
      return "skipped";
    }
    if (!key) {
      throw new Error(
        `api_key_audit_logs ${id}: api_key_id ${apiKeyId} not present yet`,
      );
    }
  }

  const inserted = await db
    .insert(apiKeyAuditLogs)
    .values({
      id,
      workspaceId: String(row.workspace_id),
      apiKeyId,
      apiKeyName: String(row.api_key_name ?? ""),
      action: String(row.action ?? ""),
      actorUserId:
        typeof row.actor_user_id === "string" ? row.actor_user_id : null,
      actorKind: typeof row.actor_kind === "string" ? row.actor_kind : null,
      actorApiKeyId:
        typeof row.actor_api_key_id === "string" ? row.actor_api_key_id : null,
      address: typeof row.address === "string" ? row.address : null,
      createdAt: new Date(String(row.created_at ?? Date.now())),
    })
    .onConflictDoNothing()
    .returning({ id: apiKeyAuditLogs.id });

  return inserted.length > 0 ? "applied" : "skipped";
}

async function applyApiKeyRow(
  row: ReplicationRow,
  localRole: CoreReplicationRole,
): Promise<"applied" | "skipped"> {
  const sanitized = await sanitizeApiKeyRow(row);
  const remoteUpdatedAt = new Date(String(sanitized.updated_at));

  const [existing] = await db
    .select({
      updatedAt: apiKeys.updatedAt,
      prefix: apiKeys.prefix,
      keyHash: apiKeys.keyHash,
      secretCiphertext: apiKeys.secretCiphertext,
      name: apiKeys.name,
      scopes: apiKeys.scopes,
      expiresAt: apiKeys.expiresAt,
      revokedAt: apiKeys.revokedAt,
      userId: apiKeys.userId,
      contactId: apiKeys.contactId,
      projectId: apiKeys.projectId,
      workspaceId: apiKeys.workspaceId,
    })
    .from(apiKeys)
    .where(eq(apiKeys.id, String(sanitized.id)))
    .limit(1);

  // Cloud: never mint a new usable key from the Mac, and never take its hash.
  if (
    localRole === "cloud" &&
    shouldSkipUnknownCloudApiKeyFromLocal(existing)
  ) {
    appendOpsLog(
      "warn",
      "core replication api_keys skipped unknown id from local",
      String(sanitized.id),
    );
    return "skipped";
  }

  const decision = shouldApplyByUpdatedAt(
    "api_keys",
    localRole,
    remoteUpdatedAt,
    existing?.updatedAt ?? null,
  );
  if (decision === "skip") {
    return "skipped";
  }

  const inboundExpiresAt = sanitized.expires_at
    ? new Date(String(sanitized.expires_at))
    : null;
  const inboundRevokedAt = sanitized.revoked_at
    ? new Date(String(sanitized.revoked_at))
    : null;

  // Cloud: existing keys from the Mac may only rename or newly revoke.
  let nextName = String(sanitized.name);
  let nextScopes = sanitized.scopes as string[];
  let nextExpiresAt = inboundExpiresAt;
  let nextRevokedAt = inboundRevokedAt;
  let nextUserId = sanitized.user_id ? String(sanitized.user_id) : null;
  let nextContactId = sanitized.contact_id ? String(sanitized.contact_id) : null;
  let nextProjectId =
    sanitized.project_id === undefined
      ? (existing?.projectId ?? null)
      : sanitized.project_id
        ? String(sanitized.project_id)
        : null;
  let nextWorkspaceId = String(sanitized.workspace_id);
  let nextPrefix = String(sanitized.prefix);
  let secretCiphertext: string | null;
  let keyHash: string | null;

  if (localRole === "cloud" && existing) {
    const guarded = guardCloudApiKeyApplyFromLocal(
      {
        name: existing.name,
        scopes: existing.scopes,
        expiresAt: existing.expiresAt,
        revokedAt: existing.revokedAt,
        userId: existing.userId,
        contactId: existing.contactId,
        projectId: existing.projectId,
        workspaceId: existing.workspaceId,
      },
      {
        name: nextName,
        scopes: nextScopes,
        expiresAt: inboundExpiresAt,
        revokedAt: inboundRevokedAt,
        userId: nextUserId,
        contactId: nextContactId,
        projectId: nextProjectId,
        workspaceId: nextWorkspaceId,
      },
    );
    if (guarded.ignoredFields.length > 0) {
      appendOpsLog(
        "warn",
        "core replication api_keys ignored local fields on cloud",
        `${String(sanitized.id)}: ${guarded.ignoredFields.join(", ")}`,
      );
    }
    nextName = guarded.name;
    nextScopes = guarded.scopes as string[];
    nextExpiresAt = guarded.expiresAt;
    nextRevokedAt = guarded.revokedAt;
    nextUserId = guarded.userId;
    nextContactId = guarded.contactId;
    nextProjectId = guarded.projectId;
    nextWorkspaceId = guarded.workspaceId;

    const material = resolveCloudApiKeyMaterialFromLocal(
      {
        prefix: existing.prefix,
        keyHash: existing.keyHash,
        secretCiphertext: existing.secretCiphertext,
      },
      {
        prefix: sanitized.prefix,
        keyHash: sanitized.key_hash,
        secretCiphertext: sanitized.secret_ciphertext,
      },
    );
    if (material.ignoredFields.length > 0) {
      appendOpsLog(
        "warn",
        "core replication api_keys ignored local key material on cloud",
        `${String(sanitized.id)}: ${material.ignoredFields.join(", ")}`,
      );
    }
    nextPrefix = material.prefix;
    keyHash = material.keyHash;
    secretCiphertext = material.secretCiphertext;
  } else {
    // Local core (or cloud insert path unreachable above): keep prior preserve
    // behaviour so stripped inbound never blanks stored secrets.
    secretCiphertext = preserveApiKeySecret(
      sanitized.secret_ciphertext,
      existing?.secretCiphertext,
    );
    keyHash = preserveApiKeySecret(sanitized.key_hash, existing?.keyHash);
  }

  // Keep Dennis's health:read on local Core while the cloud has not yet run
  // migration 0248. Revoking the key itself still applies.
  if (
    localRole === "local" &&
    existing &&
    String(sanitized.id) === DENNIS_HEALTH_API_KEY_ID &&
    existing.scopes.includes("health:read") &&
    !nextScopes.includes("health:read")
  ) {
    nextScopes = [...nextScopes, "health:read"];
  }

  if (!keyHash) {
    // No hash inbound and none stored: this core cannot mint a usable key from
    // a stripped row (e.g. a key created on local). Not an apply failure.
    appendOpsLog(
      "warn",
      "core replication api_keys skipped (no key_hash)",
      String(sanitized.id),
    );
    return "skipped";
  }

  await db
    .insert(apiKeys)
    .values({
      id: String(sanitized.id),
      workspaceId: nextWorkspaceId,
      userId: nextUserId,
      name: nextName,
      prefix: nextPrefix,
      keyHash,
      secretCiphertext,
      scopes: nextScopes,
      contactId: nextContactId,
      projectId: nextProjectId,
      expiresAt: nextExpiresAt,
      // last_used_* stay core-local — do not twin usage from the peer.
      createdAt: new Date(String(sanitized.created_at)),
      revokedAt: nextRevokedAt,
      updatedAt: remoteUpdatedAt,
    })
    .onConflictDoUpdate({
      target: apiKeys.id,
      set: {
        workspaceId: nextWorkspaceId,
        userId: nextUserId,
        name: nextName,
        prefix: nextPrefix,
        keyHash,
        secretCiphertext,
        scopes: nextScopes,
        contactId: nextContactId,
        projectId: nextProjectId,
        expiresAt: nextExpiresAt,
        revokedAt: nextRevokedAt,
        updatedAt: remoteUpdatedAt,
      },
    });

  return "applied";
}

async function applyWorkspaceRow(
  row: ReplicationRow,
  localRole: CoreReplicationRole,
): Promise<"applied" | "skipped"> {
  const remoteUpdatedAt = new Date(String(row.updated_at));
  const id = String(row.id);
  const [existing] = await db
    .select({
      updatedAt: workspaces.updatedAt,
      ownerUserId: workspaces.ownerUserId,
    })
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1);
  if (existing && existing.updatedAt >= remoteUpdatedAt) {
    return "skipped";
  }
  const inboundOwner = row.owner_user_id ? String(row.owner_user_id) : null;
  let ownerUserId = inboundOwner;
  if (localRole === "cloud" && existing) {
    const resolved = resolveCloudWorkspaceOwnerUserId(
      existing.ownerUserId,
      inboundOwner,
    );
    if (resolved.ignored) {
      appendOpsLog(
        "warn",
        "core replication workspaces ignored local owner_user_id on cloud",
        id,
      );
    }
    ownerUserId = resolved.ownerUserId;
  }
  await db
    .insert(workspaces)
    .values({
      id,
      name: String(row.name),
      slug: String(row.slug),
      ownerUserId,
      createdAt: new Date(String(row.created_at)),
      updatedAt: remoteUpdatedAt,
    })
    .onConflictDoUpdate({
      target: workspaces.id,
      set: {
        name: String(row.name),
        slug: String(row.slug),
        ownerUserId,
        updatedAt: remoteUpdatedAt,
      },
    });
  return "applied";
}

async function applyWorkspaceSettingsRow(
  row: ReplicationRow,
  localRole: CoreReplicationRole,
): Promise<"applied" | "skipped"> {
  const remoteUpdatedAt = new Date(String(row.updated_at));
  const workspaceId = String(row.workspace_id);
  const [existing] = await db
    .select({
      updatedAt: workspaceSettings.updatedAt,
      settings: workspaceSettings.settings,
    })
    .from(workspaceSettings)
    .where(eq(workspaceSettings.workspaceId, workspaceId))
    .limit(1);

  const decision = shouldApplyByUpdatedAt(
    "workspace_settings",
    localRole,
    remoteUpdatedAt,
    existing?.updatedAt ?? null,
  );
  if (decision === "skip") {
    return "skipped";
  }

  const settings = mergeWorkspaceSettingsForRole(
    (row.settings ?? {}) as Record<string, unknown>,
    (existing?.settings ?? null) as Record<string, unknown> | null,
    localRole,
  );

  await db
    .insert(workspaceSettings)
    .values({
      workspaceId,
      settings,
      updatedAt: remoteUpdatedAt,
    })
    .onConflictDoUpdate({
      target: workspaceSettings.workspaceId,
      set: {
        settings,
        updatedAt: remoteUpdatedAt,
      },
    });
  return "applied";
}

/**
 * Column-level inbound guards. Whole tables twin both ways, but secrets that
 * must stay on the owning core are dropped from inbound rows so a stray value
 * can never overwrite this core's own (omitted columns keep existing values).
 */
function sanitizeInboundRow(
  table: KnownTable,
  row: ReplicationRow,
): ReplicationRow {
  if (table === "workspace_integration_secrets") {
    return sanitizeWorkspaceIntegrationSecretsRowForReplication(row);
  }
  if (table === "agents") {
    return sanitizeAgentsRowForReplication(row);
  }
  return row;
}

/** Merge connections per column; see integration-secrets-merge.ts. */
async function applyIntegrationSecretsRow(
  spec: TableSpec,
  row: ReplicationRow,
  localRole: CoreReplicationRole,
): Promise<"applied" | "skipped"> {
  // A peer from before column stamps: whole-row rules, as it applies ours.
  if (!("column_changed_at" in row)) return applyGenericRow(spec, row, localRole);
  return sqlClient.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL backsteros.replication_apply = 'on'`);
    const [found] = (await tx.unsafe(
      `SELECT row_to_json(t) AS row FROM "${spec.name}" t WHERE workspace_id = $1 FOR UPDATE`,
      [row.workspace_id] as never[],
    )) as unknown as { row: ReplicationRow }[];
    const next = found ? mergeIntegrationSecretsRow(found.row, row) : row;
    if (!next) return "skipped" as const;
    return applyGenericRowUnchecked(
      spec,
      { ...next, workspace_id: row.workspace_id },
      { enforceUpdatedAtGate: false, executor: tx as unknown as SqlExecutor },
    );
  }) as Promise<"applied" | "skipped">;
}

/**
 * Only the core that sent a chat reply knows its sender. The other core stores
 * the same message from the Chatwoot webhook without one, often with a newer
 * updated_at. So a known sender is taken over even when the row itself is older;
 * the upsert never replaces a known sender with an empty one.
 */
async function adoptChatMessageSender(row: ReplicationRow): Promise<void> {
  if (!row.sender_contact_id) return;
  await sqlClient.unsafe(
    `UPDATE chat_messages SET sender_contact_id = $1
     WHERE workspace_id = $2 AND external_id = $3 AND sender_contact_id IS NULL
       AND EXISTS (SELECT 1 FROM contacts WHERE id = $1)`,
    [row.sender_contact_id, row.workspace_id, row.external_id] as never[],
  );
}

export async function applyReplicationRow(
  table: KnownTable,
  inboundRow: ReplicationRow,
): Promise<"applied" | "skipped"> {
  const config = getCoreReplicationConfig();
  const localRole = config?.role ?? "local";
  const row = sanitizeInboundRow(table, inboundRow);
  if (table === "chat_messages") await adoptChatMessageSender(row);
  const spec = getTableSpec(table);
  if (!spec) {
    return "skipped";
  }

  switch (table) {
    case "workspaces":
      return applyWorkspaceRow(row, localRole);
    case "workspace_settings":
      return applyWorkspaceSettingsRow(row, localRole);
    case "entity_counters":
      return applyEntityCounterRow(row);
    case "api_keys":
      return applyApiKeyRow(row, localRole);
    case "api_key_audit_logs":
      return applyApiKeyAuditLogRow(row, localRole);
    case "workspace_integration_secrets":
      return applyIntegrationSecretsRow(spec, row, localRole);
    default: {
      const result = await applyGenericRow(spec, row, localRole);
      if (result === "applied" && spec.name === "projects") {
        // Table-twin project updates (e.g. a peer write on cloud)
        // must wake open shells — sync_events pull can lag or skip while LWW
        // still lands the row.
        const projectId = typeof row.id === "string" ? row.id : "";
        const workspaceId =
          typeof row.workspace_id === "string" ? row.workspace_id : "";
        if (projectId && workspaceId) {
          publishProjectWorkspaceUpdated(workspaceId, projectId, {
            operation: row.deleted_at ? "delete" : "upsert",
          });
        }
      }
      if (result === "applied" && spec.name === "project_updates") {
        const updateId = typeof row.id === "string" ? row.id : "";
        const workspaceId =
          typeof row.workspace_id === "string" ? row.workspace_id : "";
        const projectId =
          typeof row.project_id === "string" ? row.project_id : null;
        if (updateId && workspaceId) {
          publishProjectUpdateWorkspaceUpdated(workspaceId, updateId, {
            projectId,
            operation: row.deleted_at ? "delete" : "upsert",
          });
        }
      }
      return result;
    }
  }
}

/**
 * Attach dead-letter attempts to a failed apply entry. Pure enough for unit
 * tests: when `record` throws, marks `deadLetterRecorded: false` so the worker
 * keeps holding the cursor (OS-174).
 */
export async function attachDeadLetterToFailedApply(
  entry: ReplicationApplyFailed,
  record: () => Promise<{ attempts: number }>,
): Promise<ReplicationApplyFailed> {
  try {
    const recorded = await record();
    return {
      ...entry,
      attempts: recorded.attempts,
      deadLetterRecorded: true,
    };
  } catch {
    return { ...entry, deadLetterRecorded: false };
  }
}

export async function applyRemoteChanges(
  table: KnownTable,
  changes: ReplicationChange[],
  options?: {
    direction?: ReplicationApplyDirection;
    /** Test seam for OS-174 dead-letter write failures. */
    recordDeadLetter?: typeof recordReplicationDeadLetter;
    applyRow?: (
      table: KnownTable,
      row: ReplicationRow,
    ) => Promise<"applied" | "skipped">;
  },
): Promise<ReplicationApplyResponse> {
  const direction = options?.direction ?? "pull";
  const recordDeadLetter =
    options?.recordDeadLetter ?? recordReplicationDeadLetter;
  const applyRow = options?.applyRow ?? applyReplicationRow;
  let applied = 0;
  let skipped = 0;
  const failed: ReplicationApplyResponse["failed"] = [];

  for (const change of changes) {
    if (change.table !== table) {
      skipped += 1;
      continue;
    }
    try {
      const result = await applyRow(table, change.row);
      if (result === "applied") applied += 1;
      else skipped += 1;
    } catch (error) {
      // Never stall an entire twin page on one unrecoverable row — record a
      // dead letter and continue so push/pull cursors can still advance.
      let entry = toApplyFailed(table, change.row, error);
      entry = await attachDeadLetterToFailedApply(entry, () =>
        recordDeadLetter({
          table,
          rowId: entry.id,
          direction,
          errorCode: entry.code,
          errorMessage: entry.message,
          row: change.row,
        }),
      );
      failed.push(entry);
      if (entry.deadLetterRecorded === false) {
        appendOpsLog(
          "error",
          `core replication dead letter record failed ${table}`,
          `${entry.id}: holding cursor until a dead letter can be written`,
        );
      }
      appendOpsLog(
        "error",
        `core replication apply row failed ${table}`,
        `${entry.id}: ${entry.message}`,
      );
      console.error(`core replication apply row failed ${table}`, error);
    }
  }

  return { applied, skipped, failed };
}

export async function bootstrapTableFromPeer(
  table: KnownTable,
  changes: ReplicationChange[],
  options: {
    /**
     * Which watermarks to advance after the snapshot. One-shot bootstrap
     * advances both. Sync-event resync must only advance pull so unpushed
     * local rows are still pushed afterwards.
     */
    cursorDirections?: Array<"pull" | "push">;
  } = {},
): Promise<ReplicationApplyResponse> {
  const spec = getTableSpec(table);
  const result = await applyRemoteChanges(table, changes);
  if (
    spec &&
    changes.length > 0 &&
    (REPLICATED_TABLES as readonly string[]).includes(spec.name)
  ) {
    const last = changes[changes.length - 1]!;
    await setReplicationCursorsAfterBootstrap(
      spec.name as ReplicatedTable,
      {
        updatedAt: toIso(last.row[spec.updatedAtColumn] as string | Date),
        rowId: rowIdFromPk(last.row, spec.pk),
      },
      { directions: options.cursorDirections },
    );
  }
  return result;
}
