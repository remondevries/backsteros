/**
 * Timer rows of the task activity feed. Tracked time is stored only in
 * `time_entries`; the feed derives its `timer_started` / `timer_stopped`
 * events from those entries, so added, edited and deleted time always matches.
 */
import { and, desc, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";

import { db } from "../db/index.js";
import { contacts, tasks, timeEntries, users } from "../db/schema.js";
import type { DbExecutor, TimeEntryRow } from "./time-entries/types.js";
import type { TaskActivityListRow } from "./task-activities.js";

export const TIMER_ACTIVITY_TYPES = ["timer_started", "timer_stopped"] as const;
export type TimerActivityType = (typeof TIMER_ACTIVITY_TYPES)[number];

/** One entry yields two events; the start event's id carries this suffix. */
const START_SUFFIX = ":start";

export function isTimerActivityType(type: string): type is TimerActivityType {
  return (TIMER_ACTIVITY_TYPES as readonly string[]).includes(type);
}

export function entryIdFromTimerActivityId(activityId: string): string {
  return activityId.endsWith(START_SUFFIX)
    ? activityId.slice(0, -START_SUFFIX.length)
    : activityId;
}

type TimerActor = {
  contactName?: string | null;
  contactEmail?: string | null;
  userDisplayName?: string | null;
  userEmail?: string | null;
};

export function timerActivityFromEntry(
  type: TimerActivityType,
  entry: TimeEntryRow,
  actor: TimerActor = {},
): TaskActivityListRow {
  const stopped = type === "timer_stopped";
  return {
    id: stopped ? entry.id : `${entry.id}${START_SUFFIX}`,
    workspaceId: entry.workspaceId,
    taskId: entry.entityId,
    type,
    actorUserId: entry.actorUserId,
    actorContactId: entry.actorContactId,
    actorEmail: actor.contactEmail ?? null,
    actorName: actor.contactName ?? null,
    data: {
      timeEntryId: entry.id,
      ...(stopped ? { durationSeconds: entry.durationSeconds } : {}),
      ...(entry.status ? { status: entry.status } : {}),
    },
    body: null,
    parentId: null,
    resolvedAt: null,
    createdAt: (stopped ? entry.endedAt : null) ?? entry.startedAt,
    updatedAt: entry.updatedAt,
    deletedAt: entry.deletedAt,
    userDisplayName: actor.userDisplayName ?? null,
    userEmail: actor.userEmail ?? null,
  };
}

export type ListTimerActivitiesFilter = {
  taskId?: string | null;
  projectId?: string | null;
  types?: readonly TimerActivityType[];
  includeDeleted?: boolean;
  /** Only events before this one, newest first. */
  before?: { createdAt: Date; id: string } | null;
  limit?: number;
};

/** Timer events of one task or project, newest first. */
export async function listTimerActivities(
  workspaceId: string,
  filter: ListTimerActivitiesFilter,
  executor: Pick<DbExecutor, "select"> = db,
): Promise<TaskActivityListRow[]> {
  const lists = await Promise.all(
    (filter.types ?? TIMER_ACTIVITY_TYPES).map(async (type) => {
      const stopped = type === "timer_stopped";
      const at = stopped ? timeEntries.endedAt : timeEntries.startedAt;
      const id = stopped
        ? sql<string>`${timeEntries.id}`
        : sql<string>`${timeEntries.id} || ${START_SUFFIX}::text`;
      const query = executor
        .select({
          entry: timeEntries,
          contactName: contacts.name,
          contactEmail: contacts.email,
          userDisplayName: users.displayName,
          userEmail: users.email,
          projectId: tasks.projectId,
          taskNumber: tasks.number,
          taskTitle: tasks.title,
        })
        .from(timeEntries)
        .innerJoin(tasks, eq(timeEntries.entityId, tasks.id))
        .leftJoin(contacts, eq(timeEntries.actorContactId, contacts.id))
        .leftJoin(users, eq(timeEntries.actorUserId, users.id))
        .where(
          and(
            eq(timeEntries.workspaceId, workspaceId),
            eq(timeEntries.entityType, "task"),
            eq(tasks.workspaceId, workspaceId),
            isNull(tasks.deletedAt),
            ...(filter.taskId ? [eq(timeEntries.entityId, filter.taskId)] : []),
            ...(filter.projectId ? [eq(tasks.projectId, filter.projectId)] : []),
            ...(filter.includeDeleted ? [] : [isNull(timeEntries.deletedAt)]),
            // A finished session without any time is only noise.
            or(isNull(timeEntries.endedAt), sql`${timeEntries.durationSeconds} > 0`),
            ...(stopped ? [isNotNull(timeEntries.endedAt)] : []),
            ...(filter.before
              ? [
                  or(
                    lt(at, filter.before.createdAt),
                    and(
                      eq(at, filter.before.createdAt),
                      sql`${id} < ${filter.before.id}`,
                    ),
                  ),
                ]
              : []),
          ),
        )
        .orderBy(desc(at), desc(id));
      const rows = await (filter.limit ? query.limit(filter.limit) : query);
      return rows.map(({ entry, projectId, taskNumber, taskTitle, ...actor }) => ({
        ...timerActivityFromEntry(type, entry, actor),
        projectId,
        taskNumber,
        taskTitle,
      }));
    }),
  );
  return lists.flat().sort(compareActivitiesNewestFirst);
}

export function compareActivitiesNewestFirst(
  a: { createdAt: Date; id: string },
  b: { createdAt: Date; id: string },
): number {
  const delta = b.createdAt.getTime() - a.createdAt.getTime();
  if (delta !== 0) return delta;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}
