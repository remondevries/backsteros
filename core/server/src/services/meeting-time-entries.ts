/**
 * Calendar events on a project count as tracked time once they are over.
 *
 * Every minute this compares the events with the entries made for them, so it
 * does not matter how an event changed: in a shell, in Google Calendar, by
 * moving it to another project or by deleting it. `meeting_time_entries`
 * remembers the values last taken from the event; an entry someone adjusted or
 * deleted by hand is left alone until the event itself changes.
 *
 * Cloud-core only: one writer, so an event can never get two entries.
 */
import { eq, sql } from "drizzle-orm";

import { announceTimeEntryWrite } from "../app/time-entry-live.js";
import { db } from "../db/index.js";
import { meetingTimeEntries, timeEntries, workspaces } from "../db/schema.js";
import { newId } from "../lib/crypto.js";
import { createPeriodicSync } from "./integration-sync/periodic-sync.js";
import {
  recomputeEntityTrackedDurationCache,
  resolveEntityContext,
  type TimeEntryRow,
} from "./time-entries/index.js";

/**
 * Events that ended before this feature existed (1 January 2027, Amsterdam)
 * are counted as `import`, which is never sent to an outside time tracker.
 */
const SENT_SINCE = new Date("2026-12-31T23:00:00Z");
const BATCH_SIZE = 200;

type ChangedEvent = {
  meetingId: string;
  workspaceId: string;
  /** What the event says now; null when it does not count. */
  wanted: { projectId: string; startAt: Date; endAt: Date } | null;
};

async function changedEvents(workspaceId?: string): Promise<ChangedEvent[]> {
  const rows = (await db.execute(sql`
    WITH events AS (
      SELECT m.id, m.workspace_id, m.project_id, m.created_at,
        e.start_at, e.end_at, coalesce(e.ical_uid, e.id) AS event_key,
        t.meeting_id IS NOT NULL AS known
      FROM meetings m
      JOIN external_calendar_events e ON e.id = m.external_calendar_event_id
      LEFT JOIN meeting_time_entries t ON t.meeting_id = m.id
      WHERE m.deleted_at IS NULL
        AND m.project_id IS NOT NULL
        AND e.deleted_at IS NULL
        AND NOT e.all_day
        AND e.end_at > e.start_at
        AND e.end_at <= now()
        AND coalesce(e.status, '') <> 'cancelled'
        AND NOT coalesce(
          e.raw->'attendees' @> '[{"self": true, "responseStatus": "declined"}]'::jsonb,
          false
        )
        -- Time someone already tracked on the event counts instead.
        AND (t.meeting_id IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM time_entries x
          WHERE x.workspace_id = m.workspace_id AND x.entity_type = 'meeting'
            AND x.entity_id = m.id AND x.deleted_at IS NULL
        ))
    ),
    -- The same event can sit in two calendars: count it once.
    wanted AS (
      SELECT DISTINCT ON (workspace_id, project_id, event_key, start_at) *
      FROM events
      ORDER BY workspace_id, project_id, event_key, start_at, known DESC, created_at, id
    )
    SELECT coalesce(w.id, t.meeting_id) AS meeting_id,
      coalesce(w.workspace_id, t.workspace_id) AS workspace_id,
      w.project_id, w.start_at, w.end_at
    FROM wanted w
    FULL JOIN meeting_time_entries t ON t.meeting_id = w.id
    WHERE (
        (t.meeting_id IS NULL)
        OR (w.project_id, w.start_at, w.end_at)
          IS DISTINCT FROM (t.project_id, t.start_at, t.end_at)
      )
      ${workspaceId ? sql`AND coalesce(w.workspace_id, t.workspace_id) = ${workspaceId}` : sql``}
    -- Entries that go first, so a copy of an event never counts twice.
    ORDER BY w.start_at NULLS FIRST
    LIMIT ${BATCH_SIZE}
  `)) as unknown as {
    meeting_id: string;
    workspace_id: string;
    project_id: string | null;
    start_at: string | Date | null;
    end_at: string | Date | null;
  }[];
  return rows.map((row) => ({
    meetingId: row.meeting_id,
    workspaceId: row.workspace_id,
    wanted:
      row.project_id && row.start_at && row.end_at
        ? {
            projectId: row.project_id,
            startAt: new Date(row.start_at),
            endAt: new Date(row.end_at),
          }
        : null,
  }));
}

async function applyEvent({
  meetingId,
  workspaceId,
  wanted,
}: ChangedEvent): Promise<TimeEntryRow | null> {
  return db.transaction(async (tx) => {
    const now = new Date();
    const [known] = await tx
      .select()
      .from(meetingTimeEntries)
      .where(eq(meetingTimeEntries.meetingId, meetingId))
      .for("update");
    const [entry] = known
      ? await tx.select().from(timeEntries).where(eq(timeEntries.id, known.timeEntryId))
      : [];
    const counted = known?.startAt != null;
    const timeEntryId = entry?.id ?? newId();

    const remembered = {
      timeEntryId,
      projectId: wanted?.projectId ?? null,
      startAt: wanted?.startAt ?? null,
      endAt: wanted?.endAt ?? null,
      updatedAt: now,
    };
    await tx
      .insert(meetingTimeEntries)
      .values({ meetingId, workspaceId, ...remembered })
      .onConflictDoUpdate({ target: meetingTimeEntries.meetingId, set: remembered });

    // Deleted by hand while the event counted: it stays deleted.
    if (entry?.deletedAt && counted) return null;

    let row: TimeEntryRow | undefined;
    if (!wanted) {
      if (!entry || entry.deletedAt) return null;
      [row] = await tx
        .update(timeEntries)
        .set({ deletedAt: now, updatedAt: now })
        .where(eq(timeEntries.id, entry.id))
        .returning();
    } else {
      const { organizationId } = await resolveEntityContext(
        workspaceId,
        "meeting",
        meetingId,
        tx,
      );
      const project = { projectId: wanted.projectId, organizationId };
      const time = {
        startedAt: wanted.startAt,
        endedAt: wanted.endAt,
        durationSeconds: Math.round(
          (wanted.endAt.getTime() - wanted.startAt.getTime()) / 1000,
        ),
      };
      const source = wanted.endAt < SENT_SINCE ? "import" : "manual";
      if (entry) {
        const timeChanged =
          !counted ||
          known?.startAt?.getTime() !== wanted.startAt.getTime() ||
          known?.endAt?.getTime() !== wanted.endAt.getTime();
        [row] = await tx
          .update(timeEntries)
          .set({
            ...project,
            ...(timeChanged ? time : {}),
            // Never back to `import`: what was sent must keep following.
            ...(timeChanged && source === "manual" ? { source } : {}),
            deletedAt: null,
            updatedAt: now,
          })
          .where(eq(timeEntries.id, entry.id))
          .returning();
      } else {
        const [workspace] = await tx
          .select({ ownerUserId: workspaces.ownerUserId })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId));
        [row] = await tx
          .insert(timeEntries)
          .values({
            id: timeEntryId,
            workspaceId,
            entityType: "meeting",
            entityId: meetingId,
            actorUserId: workspace?.ownerUserId ?? null,
            ...project,
            ...time,
            source,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
      }
    }
    await recomputeEntityTrackedDurationCache(workspaceId, "meeting", meetingId, tx, now);
    return row ?? null;
  });
}

/** Bring the entries of one workspace in line with its events. */
export async function syncMeetingTimeEntries(
  workspaceId: string,
): Promise<{ changed: number; failed: number }> {
  let changed = 0;
  let failed = 0;
  for (const event of await changedEvents(workspaceId)) {
    try {
      const entry = await applyEvent(event);
      if (!entry) continue;
      changed += 1;
      announceTimeEntryWrite(entry);
    } catch (error) {
      failed += 1;
      console.error(
        `[meeting-time] event ${event.meetingId} failed`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return { changed, failed };
}

const running = new Set<string>();

export const meetingTimeSync = createPeriodicSync<{ workspaceId: string }>({
  name: "meeting-time",
  intervalEnv: "MEETING_TIME_INTERVAL_MINUTES",
  defaultMinutes: 1,
  keyOf: (target) => target.workspaceId,
  listTargets: async () => [
    ...new Set((await changedEvents()).map((event) => event.workspaceId)),
  ].map((workspaceId) => ({ workspaceId })),
  sync: async ({ workspaceId }) => {
    running.add(workspaceId);
    try {
      const { changed, failed } = await syncMeetingTimeEntries(workspaceId);
      return { summary: `changed=${changed} failed=${failed}` };
    } finally {
      running.delete(workspaceId);
    }
  },
  isInFlight: ({ workspaceId }) => running.has(workspaceId),
  isBackoffError: () => true,
});
