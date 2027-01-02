/**
 * The time entry of a checked-off habit day.
 *
 * Every habit-day task has at most one, with an id derived from the task and
 * `source: "habit"`. Task writes call this, so it does not matter whether the
 * day was checked off in Firm, by an agent or through sync.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";

import type { RecordHabitDayInput } from "@backsteros/contracts";

import { db } from "../db/index.js";
import { timeEntries, workspaces, type DbTask } from "../db/schema.js";
import { habitTimeEntryId } from "../lib/crypto.js";
import {
  recomputeEntityTrackedDurationCache,
  resolveEntityContext,
  type DbExecutor,
  type TimeEntryRow,
} from "./time-entries/index.js";

export const DEFAULT_HABIT_ENTRY_SECONDS = 15 * 60;
export const MAX_HABIT_ENTRY_SECONDS = 24 * 60 * 60;
/** How far ahead of this server's clock a caller's clock may run. */
export const HABIT_TIME_SKEW_MS = 2 * 60 * 1000;

export type HabitEntryTime = { startedAt: Date; endedAt: Date };

type Executor = Pick<DbExecutor, "select" | "insert" | "update">;

/** The given times cannot be used; the message is meant for the caller. */
export class HabitTimeError extends Error {}

export function defaultHabitEntryTime(endedAt: Date): HabitEntryTime {
  return {
    startedAt: new Date(endedAt.getTime() - DEFAULT_HABIT_ENTRY_SECONDS * 1000),
    endedAt,
  };
}

/**
 * The times a check-off should give the entry. What the caller leaves out
 * comes from the entry that is already there, else from the check-off time and
 * the default length. Null: nothing was given and the entry stays as it is.
 */
export function resolveHabitEntryTime(input: {
  given: Pick<RecordHabitDayInput, "startedAt" | "completedAt" | "durationSeconds">;
  entry: Pick<TimeEntryRow, "endedAt" | "durationSeconds"> | null;
  checkedOffAt: Date | null;
  now: Date;
}): HabitEntryTime | null {
  const { given, entry, now } = input;
  const start = given.startedAt ? new Date(given.startedAt) : null;
  const end = given.completedAt ? new Date(given.completedAt) : null;
  if (entry && !start && !end && given.durationSeconds === undefined) return null;

  const seconds =
    given.durationSeconds ?? (entry?.durationSeconds || DEFAULT_HABIT_ENTRY_SECONDS);
  const endedAt =
    end ??
    (start
      ? new Date(start.getTime() + seconds * 1000)
      : (entry?.endedAt ?? input.checkedOffAt ?? now));
  const startedAt = start ?? new Date(endedAt.getTime() - seconds * 1000);

  const spanSeconds = (endedAt.getTime() - startedAt.getTime()) / 1000;
  if (spanSeconds <= 0) {
    throw new HabitTimeError("startedAt must be before completedAt");
  }
  if (spanSeconds > MAX_HABIT_ENTRY_SECONDS) {
    throw new HabitTimeError("A habit can take at most 24 hours");
  }
  if (
    given.durationSeconds !== undefined &&
    Math.abs(spanSeconds - given.durationSeconds) >= 1
  ) {
    throw new HabitTimeError(
      "durationSeconds does not match startedAt and completedAt; leave one out",
    );
  }
  if (endedAt.getTime() > now.getTime() + HABIT_TIME_SKEW_MS) {
    throw new HabitTimeError("A habit cannot end in the future");
  }
  return { startedAt, endedAt };
}

async function getHabitTimeEntry(
  workspaceId: string,
  taskId: string,
  executor: Executor,
): Promise<TimeEntryRow | null> {
  const [row] = await executor
    .select()
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, habitTimeEntryId(workspaceId, taskId)),
        isNull(timeEntries.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Times for `POST /habits/{id}/days`; `task` is that day's task, if any. */
export async function planHabitDayEntryTime(
  workspaceId: string,
  input: RecordHabitDayInput,
  task: DbTask | null,
  executor: Executor = db,
): Promise<HabitEntryTime | undefined> {
  if (input.status !== "completed") return undefined;
  const time = resolveHabitEntryTime({
    given: input,
    entry: task ? await getHabitTimeEntry(workspaceId, task.id, executor) : null,
    checkedOffAt: task?.status === "completed" ? task.completedAt : null,
    now: new Date(),
  });
  return time ?? undefined;
}

/** Times a leader-first write carries along in its task payload. */
export function habitEntryTimeToPayload(time: HabitEntryTime | undefined) {
  return time
    ? {
        habit_entry_started_at: time.startedAt.toISOString(),
        habit_entry_ended_at: time.endedAt.toISOString(),
      }
    : {};
}

export function habitEntryTimeFromPayload(
  payload: Record<string, unknown>,
): HabitEntryTime | undefined {
  const { habit_entry_started_at: start, habit_entry_ended_at: end } = payload;
  if (typeof start !== "string" || typeof end !== "string") return undefined;
  const time = { startedAt: new Date(start), endedAt: new Date(end) };
  return time.endedAt > time.startedAt ? time : undefined;
}

/** Create the entry, or give the existing (or removed) one these times. */
export async function saveHabitTimeEntry(
  workspaceId: string,
  task: DbTask,
  time: HabitEntryTime,
  now: Date,
  executor: Executor,
): Promise<void> {
  const ledger = executor as DbExecutor;
  const { projectId, organizationId } = await resolveEntityContext(
    workspaceId,
    "task",
    task.id,
    ledger,
  );
  // The time belongs to whoever does the habit, not to the agent noting it.
  let ownerUserId: string | null = null;
  if (!task.assigneeId) {
    const [workspace] = await executor
      .select({ ownerUserId: workspaces.ownerUserId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    ownerUserId = workspace?.ownerUserId ?? null;
  }
  const values = {
    ...time,
    durationSeconds: Math.round(
      (time.endedAt.getTime() - time.startedAt.getTime()) / 1000,
    ),
    deletedAt: null,
    updatedAt: now,
  };
  await executor
    .insert(timeEntries)
    .values({
      id: habitTimeEntryId(workspaceId, task.id),
      workspaceId,
      entityType: "task",
      entityId: task.id,
      actorUserId: ownerUserId,
      actorContactId: task.assigneeId,
      source: "habit",
      projectId,
      organizationId,
      createdAt: now,
      ...values,
    })
    .onConflictDoUpdate({ target: timeEntries.id, set: values });
  await recomputeEntityTrackedDurationCache(workspaceId, "task", task.id, ledger, now);
}

/** Remove the entry of a day that is no longer checked off, edited or not. */
export async function removeHabitTimeEntry(
  workspaceId: string,
  taskId: string,
  now: Date,
  executor: Executor,
): Promise<boolean> {
  const [removed] = await executor
    .update(timeEntries)
    .set({ deletedAt: now, updatedAt: now })
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.id, habitTimeEntryId(workspaceId, taskId)),
        isNull(timeEntries.deletedAt),
      ),
    )
    .returning({ id: timeEntries.id });
  if (!removed) return false;
  await recomputeEntityTrackedDurationCache(
    workspaceId,
    "task",
    taskId,
    executor as DbExecutor,
    now,
  );
  return true;
}

/** Task id → id of its live habit entry. Queries only when there are habit days. */
export async function habitTimeEntryIdsByTask(
  workspaceId: string,
  tasks: readonly { id: string; habitId?: string | null }[],
): Promise<Map<string, string>> {
  const ids = tasks
    .filter((task) => task.habitId)
    .map((task) => habitTimeEntryId(workspaceId, task.id));
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: timeEntries.id, taskId: timeEntries.entityId })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        inArray(timeEntries.id, ids),
        isNull(timeEntries.deletedAt),
      ),
    );
  return new Map(rows.map((row) => [row.taskId, row.id]));
}
