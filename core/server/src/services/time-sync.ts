/**
 * Sends finished time entries to the time tracker chosen on their project.
 *
 * Cloud-core only: one sender, so an entry can never be sent by both cores.
 * `time_entry_syncs` remembers the outside id and which version of the entry
 * was sent; anything newer is sent again as an update.
 */
import { and, eq, gt, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import type { ProjectTimeSyncStatus } from "@backsteros/contracts";

import { db } from "../db/index.js";
import {
  documents,
  meetings,
  projects,
  taskLabels,
  tasks,
  timeEntries,
  timeEntrySyncs,
  workspaceIntegrationSecrets,
} from "../db/schema.js";
import {
  KimaiApiError,
  KimaiClient,
  type KimaiTimesheetInput,
} from "../lib/kimai-client.js";
import { getBinarycocoaCredentials } from "./binarycocoa-settings.js";
import { createPeriodicSync } from "./integration-sync/periodic-sync.js";
import { normalizeTaskLabelIds } from "./task-labels.js";
import { meetingCalendarIds } from "./time-entries/index.js";

const PROVIDER = "binarycocoa";
/** Kimai counts in minutes; anything shorter is an accidental click. */
const MIN_SECONDS = 60;
const BATCH_SIZE = 50;
/** An entry without an activity is looked at again soon; linking a label fixes it. */
const NO_ACTIVITY_RETRY_MS = 2 * 60_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;

/** Entries on a linked project, added or finished since it was linked. */
const linkedEntry = and(
  isNull(timeEntries.deletedAt),
  isNotNull(timeEntries.endedAt),
  gte(timeEntries.durationSeconds, MIN_SECONDS),
  // Corrections of a total are not work someone did at that time.
  inArray(timeEntries.source, ["timer", "manual"]),
  isNull(projects.deletedAt),
  eq(projects.timeSyncProvider, PROVIDER),
  isNotNull(projects.timeSyncProjectId),
  or(
    gte(timeEntries.createdAt, projects.timeSyncSince),
    gte(timeEntries.endedAt, projects.timeSyncSince),
  ),
);

const notSentYet = or(
  isNull(timeEntrySyncs.syncedEntryAt),
  // JS dates carry milliseconds, Postgres microseconds.
  sql`${timeEntrySyncs.syncedEntryAt} <> date_trunc('milliseconds', ${timeEntries.updatedAt})`,
);

const removedAfterSending = and(
  isNotNull(timeEntries.deletedAt),
  isNotNull(timeEntrySyncs.externalId),
);

/**
 * Moved to a project that sends nothing: the hours leave the old one. Turning
 * time sync off on a project moves no entries, so what was sent stays there.
 */
const movedAfterSending = and(
  isNull(timeEntries.deletedAt),
  isNotNull(timeEntrySyncs.externalId),
  isNotNull(projects.id),
  isNull(projects.timeSyncProvider),
  sql`${timeEntrySyncs.projectId} <> ${timeEntries.projectId}`,
);

const pending = or(
  removedAfterSending,
  movedAfterSending,
  and(linkedEntry, notSentYet),
);

/**
 * Kimai refuses an end time in the future, which an edited entry can have.
 * Waiting until it has passed keeps that from counting as a failure.
 */
const endHasPassed = or(
  isNotNull(timeEntries.deletedAt),
  sql`${timeEntries.startedAt} + ${timeEntries.durationSeconds} * interval '1 second' <= now()`,
);

/** The retry delay belongs to the version that failed; an edit goes out at once. */
const mayTryNow = or(
  isNull(timeEntrySyncs.nextAttemptAt),
  sql`${timeEntrySyncs.nextAttemptAt} <= now()`,
  gt(timeEntries.updatedAt, timeEntrySyncs.updatedAt),
);

function pendingEntries(workspaceId?: string) {
  return db
    .select({ entry: timeEntries, project: projects, sync: timeEntrySyncs })
    .from(timeEntries)
    .leftJoin(projects, eq(projects.id, timeEntries.projectId))
    .leftJoin(timeEntrySyncs, eq(timeEntrySyncs.timeEntryId, timeEntries.id))
    .where(
      and(
        pending,
        endHasPassed,
        mayTryNow,
        ...(workspaceId ? [eq(timeEntries.workspaceId, workspaceId)] : []),
      ),
    )
    .orderBy(timeEntries.startedAt)
    .limit(BATCH_SIZE);
}

type PendingEntry = Awaited<ReturnType<typeof pendingEntries>>[number];

/** "ZN-12 Task title: note", or the title alone. */
async function describeEntry({ entry, project }: PendingEntry): Promise<string> {
  let title = "";
  if (entry.entityType === "task") {
    const [task] = await db
      .select({ title: tasks.title, number: tasks.number })
      .from(tasks)
      .where(eq(tasks.id, entry.entityId))
      .limit(1);
    if (task) {
      title = project && task.number != null
        ? `${project.key}-${String(task.number).padStart(2, "0")} ${task.title}`
        : task.title;
    }
  } else {
    const table = entry.entityType === "meeting" ? meetings : documents;
    const [row] = await db
      .select({ title: table.title })
      .from(table)
      .where(eq(table.id, entry.entityId))
      .limit(1);
    title = row?.title ?? "";
  }
  return [title.trim(), entry.note?.trim()].filter(Boolean).join(": ");
}

class NoActivityError extends Error {}

/** Labels for an event without one of its own: its calendar's, then the general one. */
async function eventLabelIds(workspaceId: string, meetingId: string): Promise<string[]> {
  const [row] = await db
    .select({
      prefs: workspaceIntegrationSecrets.googleCalendarAgendaPrefs,
      labelId: workspaceIntegrationSecrets.googleCalendarEventLabelId,
    })
    .from(workspaceIntegrationSecrets)
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId))
    .limit(1);
  const calendarId = (await meetingCalendarIds(workspaceId, [meetingId])).get(meetingId);
  const calendarLabelId = calendarId ? row?.prefs?.dockLabels?.[calendarId] : null;
  return [calendarLabelId, row?.labelId].filter((id) => id != null);
}

/**
 * The activity linked to the entry's work: the first label of the task or
 * meeting that has one, itself or on a parent label. Then the labels set
 * for its calendar and for all events, and last the project's labels.
 */
async function resolveActivityId({ entry, project }: PendingEntry): Promise<number> {
  let ownLabelIds: string[] = [];
  if (entry.entityType === "task" || entry.entityType === "meeting") {
    const table = entry.entityType === "task" ? tasks : meetings;
    const [row] = await db
      .select({ labelIds: table.labelIds })
      .from(table)
      .where(eq(table.id, entry.entityId))
      .limit(1);
    ownLabelIds = normalizeTaskLabelIds(row?.labelIds);
  }
  const labels = new Map(
    (
      await db
        .select({
          id: taskLabels.id,
          name: taskLabels.name,
          parentId: taskLabels.parentId,
          activityId: taskLabels.timeSyncActivityId,
        })
        .from(taskLabels)
        .where(
          and(eq(taskLabels.workspaceId, entry.workspaceId), isNull(taskLabels.deletedAt)),
        )
    ).map((label) => [label.id, label]),
  );
  const activityOf = (labelIds: string[]): string | null => {
    for (const labelId of labelIds) {
      const seen = new Set<string>();
      let label = labels.get(labelId);
      while (label && !seen.has(label.id)) {
        if (label.activityId) return label.activityId;
        seen.add(label.id);
        label = label.parentId ? labels.get(label.parentId) : undefined;
      }
    }
    return null;
  };
  const activityId =
    activityOf(ownLabelIds) ??
    (entry.entityType === "meeting"
      ? activityOf(await eventLabelIds(entry.workspaceId, entry.entityId))
      : null) ??
    activityOf(normalizeTaskLabelIds(project?.labelIds));
  if (activityId) return Number(activityId);
  const own = ownLabelIds.map((id) => labels.get(id)?.name).find(Boolean);
  throw new NoActivityError(
    own
      ? `The label "${own}" has no BinaryCocoa activity.`
      : `This ${entry.entityType} has no label with a BinaryCocoa activity.`,
  );
}

async function remember(
  item: PendingEntry,
  changes: Partial<typeof timeEntrySyncs.$inferInsert>,
): Promise<void> {
  await db
    .insert(timeEntrySyncs)
    .values({
      timeEntryId: item.entry.id,
      workspaceId: item.entry.workspaceId,
      projectId: item.entry.projectId,
      provider: PROVIDER,
      ...changes,
    })
    .onConflictDoUpdate({
      target: timeEntrySyncs.timeEntryId,
      set: { projectId: item.entry.projectId, ...changes, updatedAt: new Date() },
    });
}

async function sendEntry(client: KimaiClient, item: PendingEntry): Promise<void> {
  const { entry, project, sync } = item;
  const done = {
    syncedEntryAt: entry.updatedAt,
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
  };

  if (entry.deletedAt || !project?.timeSyncProvider) {
    if (sync?.externalId) await client.deleteTimesheet(sync.externalId);
    await remember(item, { ...done, externalId: null });
    return;
  }

  const timesheet: KimaiTimesheetInput = {
    projectId: Number(project?.timeSyncProjectId),
    activityId: await resolveActivityId(item),
    begin: entry.startedAt,
    // The tracked time counts, not the clock: a paused timer ran shorter.
    end: new Date(entry.startedAt.getTime() + entry.durationSeconds * 1000),
    description: await describeEntry(item),
  };

  if (sync?.externalId) {
    const found = await client.updateTimesheet(sync.externalId, timesheet);
    await remember(item, {
      ...done,
      ...(found ? {} : { externalId: null, lastError: "Deleted in BinaryCocoa." }),
    });
    return;
  }

  // Written before sending: if the answer gets lost, the next attempt looks
  // for the entry instead of creating it twice.
  await remember(item, { attempts: (sync?.attempts ?? 0) + 1 });
  const existing = sync?.attempts ? await client.findTimesheet(timesheet) : null;
  const externalId = existing ?? (await client.createTimesheet(timesheet));
  await remember(item, { ...done, externalId });
}

/** Send everything that is waiting. One entry's failure does not stop the rest. */
export async function pushPendingTimeEntries(
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ sent: number; failed: number }> {
  const credentials = await getBinarycocoaCredentials(workspaceId);
  if (!credentials) return { sent: 0, failed: 0 };
  const client = new KimaiClient(credentials, fetchImpl);
  let sent = 0;
  let failed = 0;
  for (const item of await pendingEntries(workspaceId)) {
    try {
      await sendEntry(client, item);
      sent += 1;
    } catch (error) {
      failed += 1;
      if (error instanceof NoActivityError) {
        await remember(item, {
          nextAttemptAt: new Date(Date.now() + NO_ACTIVITY_RETRY_MS),
          lastError: error.message,
        });
        continue;
      }
      const attempts = (item.sync?.attempts ?? 0) + 1;
      await remember(item, {
        attempts,
        nextAttemptAt: new Date(
          Date.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts, 10)),
        ),
        lastError:
          error instanceof KimaiApiError
            ? error.message
            : "This time entry could not be sent.",
      });
      // Bad token or server down: the rest would fail the same way.
      if (
        !(error instanceof KimaiApiError) ||
        error.status == null ||
        error.status === 401 ||
        error.status >= 500
      ) {
        throw error;
      }
    }
  }
  return { sent, failed };
}

export async function getProjectTimeSyncStatus(
  workspaceId: string,
  projectId: string,
): Promise<ProjectTimeSyncStatus> {
  const [counts] = await db
    .select({
      sent: sql<number>`count(*) filter (where ${timeEntrySyncs.externalId} is not null and ${timeEntries.deletedAt} is null)`,
      waiting: sql<number>`count(*) filter (where ${pending})`,
    })
    .from(timeEntries)
    .leftJoin(projects, eq(projects.id, timeEntries.projectId))
    .leftJoin(timeEntrySyncs, eq(timeEntrySyncs.timeEntryId, timeEntries.id))
    .where(
      and(eq(timeEntries.workspaceId, workspaceId), eq(timeEntries.projectId, projectId)),
    );
  const [failure] = await db
    .select({ message: timeEntrySyncs.lastError })
    .from(timeEntrySyncs)
    .where(
      and(
        eq(timeEntrySyncs.workspaceId, workspaceId),
        eq(timeEntrySyncs.projectId, projectId),
        isNotNull(timeEntrySyncs.lastError),
        isNotNull(timeEntrySyncs.nextAttemptAt),
      ),
    )
    .orderBy(sql`${timeEntrySyncs.updatedAt} desc`)
    .limit(1);
  return {
    sent: Number(counts?.sent ?? 0),
    waiting: Number(counts?.waiting ?? 0),
    lastError: failure?.message ?? null,
  };
}

const running = new Set<string>();

export const timeEntryPush = createPeriodicSync<{ workspaceId: string }>({
  name: "time-entry-push",
  intervalEnv: "TIME_ENTRY_PUSH_INTERVAL_MINUTES",
  defaultMinutes: 1,
  keyOf: (target) => target.workspaceId,
  listTargets: async () => [
    ...new Set((await pendingEntries()).map(({ entry }) => entry.workspaceId)),
  ].map((workspaceId) => ({ workspaceId })),
  sync: async ({ workspaceId }) => {
    running.add(workspaceId);
    try {
      const { sent, failed } = await pushPendingTimeEntries(workspaceId);
      return { summary: `sent=${sent} failed=${failed}` };
    } finally {
      running.delete(workspaceId);
    }
  },
  isInFlight: ({ workspaceId }) => running.has(workspaceId),
  isBackoffError: () => true,
});
