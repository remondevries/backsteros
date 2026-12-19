import { and, desc, eq, gte, isNotNull, lt, sql } from "drizzle-orm";

import { db } from "../db/index.js";
import { syncEvents, workspaces } from "../db/schema.js";
import { listOpsLogs, type OpsLogEntry } from "../lib/ops-log-buffer.js";

export type OpsSyncDevice = {
  deviceId: string;
  lastSeenAt: string;
  eventCount: number;
};

export type OpsSyncHealth = {
  workspaceId: string;
  cursor: number;
  eventsLastHour: number;
  devices: OpsSyncDevice[];
  /** Reserved — push failures are not persisted yet; surfaced via log tail. */
  failedPushes: Array<{ id: string; at: string; message: string }>;
  spacesConfigured: boolean;
};

export async function getOpsSyncHealth(
  workspaceId: string,
  spacesConfigured: boolean,
): Promise<OpsSyncHealth> {
  const [cursorRow] = await db
    .select({ cursor: syncEvents.cursor })
    .from(syncEvents)
    .where(eq(syncEvents.workspaceId, workspaceId))
    .orderBy(desc(syncEvents.cursor))
    .limit(1);

  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const [hourCount] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(syncEvents)
    .where(
      and(
        eq(syncEvents.workspaceId, workspaceId),
        gte(syncEvents.createdAt, hourAgo),
      ),
    );

  const deviceRows = await db
    .select({
      deviceId: syncEvents.deviceId,
      lastSeenAt: sql<string>`max(${syncEvents.createdAt})`,
      eventCount: sql<number>`count(*)::int`,
    })
    .from(syncEvents)
    .where(
      and(
        eq(syncEvents.workspaceId, workspaceId),
        isNotNull(syncEvents.deviceId),
      ),
    )
    .groupBy(syncEvents.deviceId)
    .orderBy(desc(sql`max(${syncEvents.createdAt})`))
    .limit(50);

  return {
    workspaceId,
    cursor: cursorRow?.cursor ?? 0,
    eventsLastHour: hourCount?.count ?? 0,
    devices: deviceRows
      .filter((row): row is typeof row & { deviceId: string } =>
        Boolean(row.deviceId),
      )
      .map((row) => ({
        deviceId: row.deviceId,
        lastSeenAt:
          typeof row.lastSeenAt === "string"
            ? row.lastSeenAt
            : new Date(row.lastSeenAt).toISOString(),
        eventCount: row.eventCount,
      })),
    failedPushes: [],
    spacesConfigured,
  };
}

export async function assertWorkspaceOwner(
  workspaceId: string,
  userId: string,
  membershipRole: string | null,
): Promise<boolean> {
  if (membershipRole === "owner") {
    return true;
  }

  const allowlist = (process.env.ADMIN_OWNER_USER_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (allowlist.includes(userId)) {
    return true;
  }

  const [workspace] = await db
    .select({ ownerUserId: workspaces.ownerUserId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);

  return workspace?.ownerUserId === userId;
}

export function getOpsLogTail(limit: number): OpsLogEntry[] {
  return listOpsLogs(limit);
}

export type OpsChangeEvent = {
  cursor: number;
  entity: string;
  entityId: string;
  operation: string;
  deviceId: string | null;
  /** Short human label from the payload (title, name, subject), if any. */
  label: string | null;
  createdAt: string;
};

const CHANGE_LABEL_SQL = sql<string | null>`left(coalesce(
  ${syncEvents.payload}->>'title',
  ${syncEvents.payload}->>'name',
  ${syncEvents.payload}->>'subject',
  ${syncEvents.payload}->>'label'
), 140)`;

/** Newest-first data changes (sync events) without payloads. */
export async function listOpsChangeEvents(
  workspaceId: string,
  options: { limit?: number; before?: number; entity?: string; operation?: string } = {},
): Promise<{ events: OpsChangeEvent[]; nextBefore: number | null }> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 200);
  const filters = [eq(syncEvents.workspaceId, workspaceId)];
  if (options.before && Number.isFinite(options.before)) {
    filters.push(lt(syncEvents.cursor, Math.trunc(options.before)));
  }
  if (options.entity) filters.push(eq(syncEvents.entity, options.entity));
  if (options.operation) filters.push(eq(syncEvents.operation, options.operation));

  const rows = await db
    .select({
      cursor: syncEvents.cursor,
      entity: syncEvents.entity,
      entityId: syncEvents.entityId,
      operation: syncEvents.operation,
      deviceId: syncEvents.deviceId,
      label: CHANGE_LABEL_SQL,
      createdAt: syncEvents.createdAt,
    })
    .from(syncEvents)
    .where(and(...filters))
    .orderBy(desc(syncEvents.cursor))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  return {
    events: page.map((row) => ({
      ...row,
      label: row.label ?? null,
      createdAt: new Date(row.createdAt).toISOString(),
    })),
    nextBefore: rows.length > limit ? (page.at(-1)?.cursor ?? null) : null,
  };
}

/** One data change with its payload (opened from the change log). */
export async function getOpsChangeEvent(
  workspaceId: string,
  cursor: number,
): Promise<(OpsChangeEvent & { payload: unknown; mutationId: string }) | null> {
  const [row] = await db
    .select({
      cursor: syncEvents.cursor,
      entity: syncEvents.entity,
      entityId: syncEvents.entityId,
      operation: syncEvents.operation,
      deviceId: syncEvents.deviceId,
      label: CHANGE_LABEL_SQL,
      createdAt: syncEvents.createdAt,
      payload: syncEvents.payload,
      mutationId: syncEvents.mutationId,
    })
    .from(syncEvents)
    .where(and(eq(syncEvents.workspaceId, workspaceId), eq(syncEvents.cursor, cursor)))
    .limit(1);
  if (!row) return null;
  return { ...row, label: row.label ?? null, createdAt: new Date(row.createdAt).toISOString() };
}
