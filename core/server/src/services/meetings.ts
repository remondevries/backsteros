import {
  and,
  asc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import type {
  CreateMeetingInput,
  EnsureMeetingForExternalCalendarEventInput,
  Meeting,
  UpdateMeetingInput,
} from "@backsteros/contracts";
import {
  normalizeMeetingAttendeePortalEmails,
  shouldClearInboxUpdatedOnUserWrite,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import {
  entityCounters,
  externalCalendarEvents,
  meetings,
  type DbExternalCalendarEvent,
  type DbMeeting,
} from "../db/schema.js";
import { newId } from "../lib/crypto.js";
import * as timeEntryService from "./time-entries/index.js";
import { externalCalendarEventId as hashExternalCalendarEventId } from "../lib/google-calendar-client.js";
import {
  decodeUpdatedAtCursor,
  encodeUpdatedAtCursor,
  type ParsedMeetingsListQuery,
} from "../lib/list-query.js";
import { toIso } from "../lib/mappers.js";
import {
  softDeleteMeetingCrmActivities,
  syncMeetingCrmActivities,
} from "./crm-activities.js";
import {
  GOOGLE_CALENDAR_PROVIDER,
  syncMeetingAttendeesToGoogleCalendar,
} from "./google-calendar-settings.js";
import {
  assertTaskLabelIds,
  normalizeTaskLabelIds,
  touchTaskLabelsUsed,
} from "./task-labels.js";

function contactIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (id): id is string => typeof id === "string" && id.trim().length > 0,
  );
}

/** Best-effort Google guest sync — never fails the Backster write. */
async function pushAttendeesToGoogleQuietly(
  workspaceId: string,
  meeting: Pick<DbMeeting, "externalCalendarEventId" | "attendeeContactIds">,
  previousAttendeeContactIds: readonly string[] = [],
): Promise<void> {
  const linkId = meeting.externalCalendarEventId?.trim();
  if (!linkId) return;
  try {
    await syncMeetingAttendeesToGoogleCalendar(workspaceId, {
      externalCalendarEventId: linkId,
      attendeeContactIds: contactIdList(meeting.attendeeContactIds),
      previousAttendeeContactIds,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "unknown Google Calendar error";
    console.warn(
      `[meetings] silent Google attendee sync failed for ${linkId}: ${message}`,
    );
  }
}

type DbExecutor = Pick<typeof db, "select" | "insert" | "update">;

const EXTERNAL_CALENDAR_EVENT_ID_MAX = 512;

export const MEETING_DISPLAY_KEY = "M";

/** Map create/update meeting link errors to HTTP status + API error body. */
export function meetingExternalCalendarHttpError(error: unknown): {
  status: 400 | 409 | 422;
  body: { error: { code: string; message: string } };
} | null {
  if (!(error instanceof Error)) return null;
  switch (error.message) {
    case "EXTERNAL_CALENDAR_EVENT_ALREADY_LINKED":
      return {
        status: 409,
        body: {
          error: {
            code: "EXTERNAL_CALENDAR_EVENT_ALREADY_LINKED",
            message: "This Google Calendar event already has Backster notes.",
          },
        },
      };
    case "UNKNOWN_EXTERNAL_CALENDAR_EVENT":
      return {
        status: 422,
        body: {
          error: {
            code: "unknown_external_calendar_event",
            message:
              "No synced Google Calendar event matches this id. Sync Google Calendar first, or pass the stored Backster event id.",
          },
        },
      };
    case "AMBIGUOUS_EXTERNAL_CALENDAR_EVENT":
      return {
        status: 422,
        body: {
          error: {
            code: "ambiguous_external_calendar_event",
            message:
              "Multiple synced Google Calendar events share this id. Pass calendarId to disambiguate.",
          },
        },
      };
    case "INVALID_EXTERNAL_CALENDAR_EVENT_ID":
      return {
        status: 400,
        body: {
          error: {
            code: "INVALID_EXTERNAL_CALENDAR_EVENT_ID",
            message:
              "externalCalendarEventId must be a non-empty string (or null to unlink).",
          },
        },
      };
    case "ENRICHMENT_REQUIRED":
      return {
        status: 400,
        body: {
          error: {
            code: "ENRICHMENT_REQUIRED",
            message:
              "Set a Backster field (notes, project, attendees, …) before creating a meeting shell.",
          },
        },
      };
    default:
      return null;
  }
}

export function formatMeetingDisplayId(number: number): string {
  return `${MEETING_DISPLAY_KEY}-${number}`;
}

export function parseMeetingDisplayId(displayId: string): number | null {
  const match = displayId.trim().match(/^M-(\d+)$/i);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function nextMeetingNumber(
  workspaceId: string,
  executor: DbExecutor = db,
): Promise<number> {
  const [maxRow] = await executor
    .select({
      maxNumber: sql<number>`coalesce(max(${meetings.number}), 0)`,
    })
    .from(meetings)
    .where(eq(meetings.workspaceId, workspaceId));
  const minNext = Number(maxRow?.maxNumber ?? 0) + 1;

  const [counter] = await executor
    .insert(entityCounters)
    .values({
      workspaceId,
      entity: "meeting",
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

export function toMeeting(row: DbMeeting): Meeting {
  const attendeeIds = Array.isArray(row.attendeeContactIds)
    ? row.attendeeContactIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
  return {
    id: row.id,
    number: row.number ?? 0,
    title: row.title,
    summary: row.summary ?? null,
    notes: row.notes ?? null,
    transcription: row.transcription ?? null,
    recordingUrl: row.recordingUrl ?? null,
    status: (row.status ?? "ready_to_start") as Meeting["status"],
    projectId: row.projectId ?? null,
    organizationId: row.organizationId ?? null,
    attendeeContactIds: attendeeIds,
    attendeePortalEmails: normalizeMeetingAttendeePortalEmails(
      row.attendeePortalEmails,
    ),
    labelIds: normalizeTaskLabelIds(row.labelIds),
    startAt: row.startAt ? row.startAt.toISOString() : null,
    endAt: row.endAt ? row.endAt.toISOString() : null,
    format: (row.format ?? "video_call") as Meeting["format"],
    location: row.location ?? null,
    locationOrganizationId: row.locationOrganizationId ?? null,
    trackedMinutes: row.trackedMinutes ?? null,
    trackedDurationSeconds: row.trackedDurationSeconds ?? null,
    externalCalendarEventId: row.externalCalendarEventId ?? null,
    inboxUpdatedAt: toIso(row.inboxUpdatedAt),
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: toIso(row.deletedAt),
  };
}

/** List rows omit transcription (OS-59) — fetch via GET /meetings/:id. */
export function toMeetingListItem(row: DbMeeting): Meeting {
  return { ...toMeeting(row), transcription: null };
}

/** Series key for a calendar event: only recurring instances get one. */
export function meetingSeriesIdFromEvent(
  event: Pick<DbExternalCalendarEvent, "calendarId" | "icalUid" | "raw">,
): string | null {
  const raw = event.raw;
  const recurring =
    raw != null &&
    typeof raw === "object" &&
    typeof (raw as Record<string, unknown>).recurringEventId === "string";
  const icalUid = event.icalUid?.trim();
  if (!recurring || !icalUid) return null;
  return `${event.calendarId}:${icalUid}`;
}

/** Adds `seriesId` to meetings linked to a recurring calendar event. */
async function withSeriesIds(
  workspaceId: string,
  items: Meeting[],
  executor: DbExecutor = db,
): Promise<Meeting[]> {
  const eventIds = [
    ...new Set(
      items
        .map((item) => item.externalCalendarEventId?.trim())
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (eventIds.length === 0) {
    return items.map((item) => ({ ...item, seriesId: null }));
  }
  const events = await executor
    .select({
      id: externalCalendarEvents.id,
      calendarId: externalCalendarEvents.calendarId,
      icalUid: externalCalendarEvents.icalUid,
      raw: externalCalendarEvents.raw,
    })
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.workspaceId, workspaceId),
        inArray(externalCalendarEvents.id, eventIds),
      ),
    );
  const seriesByEvent = new Map(
    events.map((event) => [event.id, meetingSeriesIdFromEvent(event)]),
  );
  return items.map((item) => ({
    ...item,
    seriesId: item.externalCalendarEventId
      ? (seriesByEvent.get(item.externalCalendarEventId) ?? null)
      : null,
  }));
}

function buildMeetingListConditions(
  workspaceId: string,
  filters: ParsedMeetingsListQuery,
): SQL[] {
  const conditions: SQL[] = [eq(meetings.workspaceId, workspaceId)];
  if (filters.updatedSince) {
    conditions.push(gte(meetings.updatedAt, filters.updatedSince));
  } else {
    conditions.push(isNull(meetings.deletedAt));
  }
  if (filters.projectId) {
    conditions.push(eq(meetings.projectId, filters.projectId));
  }
  if (filters.organizationId) {
    conditions.push(eq(meetings.organizationId, filters.organizationId));
  }
  if (filters.contactId) {
    conditions.push(
      sql`${meetings.attendeeContactIds} @> ${JSON.stringify([filters.contactId])}::jsonb`,
    );
  }
  if (filters.statuses.length) {
    conditions.push(inArray(meetings.status, filters.statuses));
  }
  if (filters.from) {
    conditions.push(gte(meetings.startAt, filters.from));
  }
  if (filters.to) {
    conditions.push(lte(meetings.startAt, filters.to));
  }
  if (filters.q) {
    const pattern = `%${filters.q}%`;
    conditions.push(
      or(
        ilike(meetings.title, pattern),
        ilike(meetings.summary, pattern),
        ilike(meetings.notes, pattern),
      )!,
    );
  }
  return conditions;
}

export async function listMeetings(
  workspaceId: string,
  filters: ParsedMeetingsListQuery = {
    mode: "legacy",
    limit: 50,
    statuses: [],
  },
  executor: DbExecutor = db,
): Promise<Meeting[]> {
  const conditions = buildMeetingListConditions(workspaceId, filters);
  const rows = await executor
    .select()
    .from(meetings)
    .where(and(...conditions))
    .orderBy(asc(meetings.startAt), asc(meetings.number));
  return withSeriesIds(workspaceId, rows.map(toMeetingListItem), executor);
}

export type ListMeetingsPaginatedResult = {
  items: Meeting[];
  nextCursor: string | null;
};

export async function listMeetingsPaginated(
  workspaceId: string,
  filters: ParsedMeetingsListQuery,
  executor: DbExecutor = db,
  nowMs: number = Date.now(),
): Promise<ListMeetingsPaginatedResult> {
  const conditions = buildMeetingListConditions(workspaceId, filters);
  if (filters.cursor?.trim()) {
    const cursor = decodeUpdatedAtCursor(filters.cursor, nowMs);
    conditions.push(
      sql`(
        date_trunc('milliseconds', ${meetings.updatedAt}) < date_trunc('milliseconds', ${cursor.updatedAt}::timestamptz)
        OR (
          date_trunc('milliseconds', ${meetings.updatedAt}) = date_trunc('milliseconds', ${cursor.updatedAt}::timestamptz)
          AND ${meetings.id} > ${cursor.id}
        )
      )`,
    );
  }
  const rows = await executor
    .select()
    .from(meetings)
    .where(and(...conditions))
    .orderBy(
      sql`date_trunc('milliseconds', ${meetings.updatedAt}) desc`,
      asc(meetings.id),
    )
    .limit(filters.limit + 1);
  const hasMore = rows.length > filters.limit;
  const page = hasMore ? rows.slice(0, filters.limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map(toMeetingListItem),
    nextCursor:
      hasMore && last
        ? encodeUpdatedAtCursor(
            { id: last.id, updatedAt: last.updatedAt },
            nowMs,
          )
        : null,
  };
}

export async function getMeetingRow(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
): Promise<DbMeeting | null> {
  const [row] = await executor
    .select()
    .from(meetings)
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        eq(meetings.id, id),
        isNull(meetings.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function getMeetingById(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
): Promise<Meeting | null> {
  const row = await getMeetingRow(workspaceId, id, executor);
  if (!row) return null;
  const [meeting] = await withSeriesIds(workspaceId, [toMeeting(row)], executor);
  return meeting ?? null;
}

async function loadExternalCalendarEventRow(
  workspaceId: string,
  eventId: string,
  executor: DbExecutor = db,
): Promise<DbExternalCalendarEvent | null> {
  const [row] = await executor
    .select()
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.workspaceId, workspaceId),
        eq(externalCalendarEvents.id, eventId),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Denormalized Google schedule fields copied onto a linked meeting shell. */
function scheduleFromExternalEvent(event: DbExternalCalendarEvent): {
  title: string;
  location: string | null;
  startAt: Date | null;
  endAt: Date | null;
} {
  return {
    title: (event.title?.trim() || "Meeting").slice(0, 500),
    location: event.location ?? null,
    startAt: event.startAt ?? null,
    endAt: event.endAt ?? null,
  };
}

type MeetingWriteOptions = {
  /** Skip Google Calendar guest sync (series fan-out is Backster-only). */
  skipGoogleAttendeeSync?: boolean;
  /**
   * Replaying the other core's write. Each core syncs Google on its own, so
   * the linked agenda block may be missing or soft-deleted here: keep this
   * core's link and take the schedule from the write instead of failing.
   */
  peerReplay?: boolean;
};

/** Resolve a link, or `undefined` when a peer replay names an unknown block. */
async function resolveLinkForWrite(
  workspaceId: string,
  input: { externalCalendarEventId?: string | null; calendarId?: string },
  executor: DbExecutor,
  options: MeetingWriteOptions,
): Promise<string | null | undefined> {
  try {
    return await resolveExternalCalendarEventLink(
      workspaceId,
      input.externalCalendarEventId,
      input.calendarId,
      executor,
    );
  } catch (error) {
    if (
      options.peerReplay &&
      error instanceof Error &&
      error.message === "UNKNOWN_EXTERNAL_CALENDAR_EVENT"
    ) {
      return undefined;
    }
    throw error;
  }
}

export async function createMeetingRow(
  workspaceId: string,
  input: CreateMeetingInput,
  id = newId(),
  executor: DbExecutor = db,
  number?: number,
  options: MeetingWriteOptions = {},
): Promise<DbMeeting> {
  const externalCalendarEventId = await resolveLinkForWrite(
    workspaceId,
    input,
    executor,
    options,
  );
  if (externalCalendarEventId) {
    await assertExternalCalendarEventAvailable(
      workspaceId,
      externalCalendarEventId,
      undefined,
      executor,
    );
  }

  // Linked meetings take title/schedule/location from Google (ADR-037 overlay).
  let title = (input.title?.trim() || "New meeting").slice(0, 500);
  let location = input.location ?? null;
  let startAt: Date | null =
    input.startAt === undefined || input.startAt === null
      ? null
      : new Date(input.startAt);
  let endAt: Date | null =
    input.endAt === undefined || input.endAt === null
      ? null
      : new Date(input.endAt);

  if (externalCalendarEventId) {
    const external = await loadExternalCalendarEventRow(
      workspaceId,
      externalCalendarEventId,
      executor,
    );
    if (!external) throw new Error("UNKNOWN_EXTERNAL_CALENDAR_EVENT");
    const schedule = scheduleFromExternalEvent(external);
    title = schedule.title;
    location = schedule.location;
    startAt = schedule.startAt;
    endAt = schedule.endAt;
  }

  if (startAt && Number.isNaN(startAt.getTime())) {
    throw new Error("INVALID_MEETING_DATES");
  }
  if (endAt && Number.isNaN(endAt.getTime())) {
    throw new Error("INVALID_MEETING_DATES");
  }
  if (startAt && endAt && endAt <= startAt) {
    throw new Error("MEETING_END_BEFORE_START");
  }
  if (!startAt && endAt) {
    throw new Error("INVALID_MEETING_DATES");
  }

  const labelIds = normalizeTaskLabelIds(input.labelIds);
  await assertTaskLabelIds(workspaceId, labelIds, executor);

  const assignedNumber = number ?? (await nextMeetingNumber(workspaceId, executor));
  const [row] = await executor
    .insert(meetings)
    .values({
      id,
      workspaceId,
      number: assignedNumber,
      title,
      summary: input.summary ?? null,
      notes: input.notes ?? null,
      transcription: input.transcription ?? null,
      recordingUrl: input.recordingUrl ?? null,
      status: input.status ?? "ready_to_start",
      projectId: input.projectId ?? null,
      organizationId: input.organizationId ?? null,
      attendeeContactIds: input.attendeeContactIds ?? [],
      labelIds,
      format: input.format ?? "video_call",
      location,
      locationOrganizationId: input.locationOrganizationId ?? null,
      // Cache derived from time_entries after insert when a total is provided.
      trackedMinutes: null,
      trackedDurationSeconds: null,
      externalCalendarEventId: externalCalendarEventId ?? null,
      startAt,
      endAt,
      sortOrder: Date.now(),
    })
    .returning();
  const created = row!;
  if (labelIds.length > 0) {
    await touchTaskLabelsUsed(workspaceId, labelIds, executor);
  }
  await syncMeetingCrmActivities(
    workspaceId,
    {
      meetingId: created.id,
      startAt: created.startAt,
      attendeeContactIds: Array.isArray(created.attendeeContactIds)
        ? created.attendeeContactIds.filter(
            (cid): cid is string => typeof cid === "string",
          )
        : [],
      organizationId: created.organizationId,
    },
    executor,
  );
  if (
    !options.skipGoogleAttendeeSync &&
    created.externalCalendarEventId &&
    contactIdList(created.attendeeContactIds).length > 0
  ) {
    await pushAttendeesToGoogleQuietly(workspaceId, created, []);
  }
  if (
    input.trackedDurationSeconds != null &&
    input.trackedDurationSeconds > 0
  ) {
    await timeEntryService.applyEntityTrackedDuration(
      workspaceId,
      {
        entityType: "meeting",
        entityId: created.id,
        nextDurationSeconds: input.trackedDurationSeconds,
      },
      executor as unknown as timeEntryService.DbExecutor,
    );
    const refreshed = await executor
      .select()
      .from(meetings)
      .where(
        and(
          eq(meetings.workspaceId, workspaceId),
          eq(meetings.id, created.id),
        ),
      )
      .limit(1);
    if (refreshed[0]) return refreshed[0];
  }
  return created;
}

export async function createMeeting(
  workspaceId: string,
  input: CreateMeetingInput,
  id = input.id?.trim() || newId(),
  executor: DbExecutor = db,
): Promise<Meeting> {
  const row = await createMeetingRow(workspaceId, input, id, executor);
  return toMeeting(row);
}

/**
 * Resolve a meeting link target to `external_calendar_events.id`.
 * Accepts an already-hashed stored id, or a raw Google (etc.) event id.
 * Optional `calendarId` disambiguates when the raw id appears on multiple calendars.
 */
export async function resolveExternalCalendarEventLink(
  workspaceId: string,
  value: string | null | undefined,
  calendarId: string | undefined,
  executor: DbExecutor = db,
): Promise<string | null | undefined> {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > EXTERNAL_CALENDAR_EVENT_ID_MAX) {
    throw new Error("INVALID_EXTERNAL_CALENDAR_EVENT_ID");
  }

  const [byStoredId] = await executor
    .select({ id: externalCalendarEvents.id })
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.workspaceId, workspaceId),
        eq(externalCalendarEvents.id, trimmed),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .limit(1);
  if (byStoredId) return byStoredId.id;

  const calendar = calendarId?.trim() || "";
  if (calendar) {
    const hashed = hashExternalCalendarEventId(
      workspaceId,
      GOOGLE_CALENDAR_PROVIDER,
      calendar,
      trimmed,
    );
    const [byHash] = await executor
      .select({ id: externalCalendarEvents.id })
      .from(externalCalendarEvents)
      .where(
        and(
          eq(externalCalendarEvents.workspaceId, workspaceId),
          eq(externalCalendarEvents.id, hashed),
          isNull(externalCalendarEvents.deletedAt),
        ),
      )
      .limit(1);
    if (byHash) return byHash.id;

    const [byProviderKeys] = await executor
      .select({ id: externalCalendarEvents.id })
      .from(externalCalendarEvents)
      .where(
        and(
          eq(externalCalendarEvents.workspaceId, workspaceId),
          eq(externalCalendarEvents.provider, GOOGLE_CALENDAR_PROVIDER),
          eq(externalCalendarEvents.calendarId, calendar),
          eq(externalCalendarEvents.externalId, trimmed),
          isNull(externalCalendarEvents.deletedAt),
        ),
      )
      .limit(1);
    if (byProviderKeys) return byProviderKeys.id;

    throw new Error("UNKNOWN_EXTERNAL_CALENDAR_EVENT");
  }

  const matches = await executor
    .select({ id: externalCalendarEvents.id })
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.workspaceId, workspaceId),
        eq(externalCalendarEvents.externalId, trimmed),
        isNull(externalCalendarEvents.deletedAt),
      ),
    );
  if (matches.length === 0) {
    throw new Error("UNKNOWN_EXTERNAL_CALENDAR_EVENT");
  }
  if (matches.length > 1) {
    throw new Error("AMBIGUOUS_EXTERNAL_CALENDAR_EVENT");
  }
  return matches[0]!.id;
}

async function assertExternalCalendarEventAvailable(
  workspaceId: string,
  externalCalendarEventId: string,
  excludeMeetingId: string | undefined,
  executor: DbExecutor,
): Promise<void> {
  const filters: SQL[] = [
    eq(meetings.workspaceId, workspaceId),
    eq(meetings.externalCalendarEventId, externalCalendarEventId),
    isNull(meetings.deletedAt),
  ];
  if (excludeMeetingId) {
    filters.push(ne(meetings.id, excludeMeetingId));
  }
  const [existingLink] = await executor
    .select({ id: meetings.id })
    .from(meetings)
    .where(and(...filters))
    .limit(1);
  if (existingLink) {
    throw new Error("EXTERNAL_CALENDAR_EVENT_ALREADY_LINKED");
  }
}

export async function updateMeeting(
  workspaceId: string,
  id: string,
  input: UpdateMeetingInput,
  executor: DbExecutor = db,
  options: MeetingWriteOptions = {},
): Promise<Meeting | null> {
  const existing = await getMeetingRow(workspaceId, id, executor);
  if (!existing) return null;

  const externalCalendarEventId = await resolveLinkForWrite(
    workspaceId,
    input,
    executor,
    options,
  );
  if (externalCalendarEventId) {
    await assertExternalCalendarEventAvailable(
      workspaceId,
      externalCalendarEventId,
      id,
      executor,
    );
  }

  const nextLinkId =
    externalCalendarEventId === undefined
      ? existing.externalCalendarEventId
      : externalCalendarEventId;
  const linked = Boolean(nextLinkId?.trim());

  // Google owns title/start/end/location while linked. Seed from the event when
  // attaching; ignore client schedule patches otherwise.
  let title = existing.title;
  let location = existing.location ?? null;
  let startAt = existing.startAt;
  let endAt = existing.endAt;

  const external =
    linked && nextLinkId
      ? await loadExternalCalendarEventRow(workspaceId, nextLinkId, executor)
      : null;
  if (linked && nextLinkId && !external && !options.peerReplay) {
    throw new Error("UNKNOWN_EXTERNAL_CALENDAR_EVENT");
  }
  if (external) {
    const schedule = scheduleFromExternalEvent(external);
    title = schedule.title;
    location = schedule.location;
    startAt = schedule.startAt;
    endAt = schedule.endAt;
  } else {
    if (input.title != null) {
      title = input.title.trim().slice(0, 500);
    }
    if (input.location !== undefined) {
      location = input.location;
    }
    startAt =
      input.startAt === undefined
        ? existing.startAt
        : input.startAt === null
          ? null
          : new Date(input.startAt);
    endAt =
      input.endAt === undefined
        ? existing.endAt
        : input.endAt === null
          ? null
          : new Date(input.endAt);
  }

  if (startAt && Number.isNaN(startAt.getTime())) {
    throw new Error("INVALID_MEETING_DATES");
  }
  if (endAt && Number.isNaN(endAt.getTime())) {
    throw new Error("INVALID_MEETING_DATES");
  }
  if (startAt && endAt && endAt <= startAt) {
    throw new Error("MEETING_END_BEFORE_START");
  }
  if (!startAt && endAt) {
    throw new Error("INVALID_MEETING_DATES");
  }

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

  const nextLabelIds =
    input.labelIds === undefined
      ? undefined
      : normalizeTaskLabelIds(input.labelIds);
  if (nextLabelIds !== undefined) {
    await assertTaskLabelIds(workspaceId, nextLabelIds, executor);
  }

  const [updated] = await executor
    .update(meetings)
    .set({
      title,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.transcription !== undefined
        ? { transcription: input.transcription }
        : {}),
      ...(input.recordingUrl !== undefined
        ? { recordingUrl: input.recordingUrl }
        : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.organizationId !== undefined
        ? { organizationId: input.organizationId }
        : {}),
      ...(input.attendeeContactIds !== undefined
        ? { attendeeContactIds: input.attendeeContactIds }
        : {}),
      ...(nextLabelIds !== undefined ? { labelIds: nextLabelIds } : {}),
      ...(input.format !== undefined ? { format: input.format } : {}),
      location,
      ...(input.locationOrganizationId !== undefined
        ? { locationOrganizationId: input.locationOrganizationId }
        : {}),
      // Duration cache is recomputed from time_entries (apply below).
      ...(externalCalendarEventId !== undefined
        ? { externalCalendarEventId }
        : {}),
      ...(inboxUpdatedAt !== undefined ? { inboxUpdatedAt } : {}),
      startAt,
      endAt,
      updatedAt: new Date(),
    })
    .where(
      and(eq(meetings.workspaceId, workspaceId), eq(meetings.id, id)),
    )
    .returning();
  let row = updated;
  if (!row) return null;
  if (nextLabelIds !== undefined) {
    const previous = new Set(normalizeTaskLabelIds(existing.labelIds));
    const added = nextLabelIds.filter((labelId) => !previous.has(labelId));
    if (added.length > 0) {
      await touchTaskLabelsUsed(workspaceId, added, executor);
    }
  }
  await syncMeetingCrmActivities(workspaceId, {
    meetingId: row.id,
    startAt: row.startAt,
    attendeeContactIds: Array.isArray(row.attendeeContactIds)
      ? row.attendeeContactIds.filter(
          (cid): cid is string => typeof cid === "string",
        )
      : [],
    organizationId: row.organizationId,
  }, executor);

  if (
    !options.skipGoogleAttendeeSync &&
    input.attendeeContactIds !== undefined &&
    row.externalCalendarEventId
  ) {
    await pushAttendeesToGoogleQuietly(
      workspaceId,
      row,
      contactIdList(existing.attendeeContactIds),
    );
  }

  if (
    input.trackedDurationSeconds !== undefined &&
    input.trackedDurationSeconds !== (existing.trackedDurationSeconds ?? null)
  ) {
    await timeEntryService.applyEntityTrackedDuration(
      workspaceId,
      {
        entityType: "meeting",
        entityId: id,
        nextDurationSeconds: input.trackedDurationSeconds ?? 0,
      },
      executor as unknown as timeEntryService.DbExecutor,
    );
    const refreshed = await executor
      .select()
      .from(meetings)
      .where(and(eq(meetings.workspaceId, workspaceId), eq(meetings.id, id)))
      .limit(1);
    if (refreshed[0]) row = refreshed[0];
  }

  return toMeeting(row);
}

/** Series-safe fields only — never summary/notes/recording/transcription. */
function seriesEnrichmentInput(
  input: EnsureMeetingForExternalCalendarEventInput,
): EnsureMeetingForExternalCalendarEventInput | null {
  const next: EnsureMeetingForExternalCalendarEventInput = {};
  if (input.projectId !== undefined) next.projectId = input.projectId;
  if (input.labelIds !== undefined) next.labelIds = input.labelIds;
  if (input.format !== undefined) next.format = input.format;
  if (input.attendeeContactIds !== undefined) {
    next.attendeeContactIds = input.attendeeContactIds;
  }
  return Object.keys(next).length > 0 ? next : null;
}

async function ensureMeetingForExternalCalendarEventOnce(
  workspaceId: string,
  externalEventIdOrRaw: string,
  input: EnsureMeetingForExternalCalendarEventInput = {},
  executor: DbExecutor = db,
  options: MeetingWriteOptions = {},
): Promise<{ meeting: Meeting; created: boolean; row: DbMeeting }> {
  const resolvedId = await resolveExternalCalendarEventLink(
    workspaceId,
    externalEventIdOrRaw,
    input.calendarId,
    executor,
  );
  if (!resolvedId) {
    throw new Error("UNKNOWN_EXTERNAL_CALENDAR_EVENT");
  }

  const [existing] = await executor
    .select()
    .from(meetings)
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        eq(meetings.externalCalendarEventId, resolvedId),
        isNull(meetings.deletedAt),
      ),
    )
    .limit(1);

  const hasEnrichment =
    input.summary !== undefined ||
    input.notes !== undefined ||
    input.transcription !== undefined ||
    input.recordingUrl !== undefined ||
    input.status !== undefined ||
    input.projectId !== undefined ||
    input.organizationId !== undefined ||
    input.attendeeContactIds !== undefined ||
    input.labelIds !== undefined ||
    input.format !== undefined ||
    input.locationOrganizationId !== undefined ||
    input.trackedMinutes !== undefined ||
    input.trackedDurationSeconds !== undefined;

  if (existing) {
    if (!hasEnrichment) {
      return { meeting: toMeeting(existing), created: false, row: existing };
    }

    const updated = await updateMeeting(
      workspaceId,
      existing.id,
      {
        summary: input.summary,
        notes: input.notes,
        transcription: input.transcription,
        recordingUrl: input.recordingUrl,
        status: input.status,
        projectId: input.projectId,
        organizationId: input.organizationId,
        attendeeContactIds: input.attendeeContactIds,
        labelIds: input.labelIds,
        format: input.format,
        locationOrganizationId: input.locationOrganizationId,
        trackedMinutes: input.trackedMinutes,
        trackedDurationSeconds: input.trackedDurationSeconds,
      },
      executor,
      options,
    );
    const row =
      (updated
        ? await getMeetingRow(workspaceId, existing.id, executor)
        : existing) ?? existing;
    return {
      meeting: updated ?? toMeeting(row),
      created: false,
      row,
    };
  }

  // Lazy create only when the caller is actually enriching (no empty shells).
  if (!hasEnrichment) {
    throw new Error("ENRICHMENT_REQUIRED");
  }

  const created = await createMeetingRow(
    workspaceId,
    {
      id: input.id,
      externalCalendarEventId: resolvedId,
      summary: input.summary,
      notes: input.notes,
      transcription: input.transcription,
      recordingUrl: input.recordingUrl,
      status: input.status,
      projectId: input.projectId,
      organizationId: input.organizationId,
      attendeeContactIds: input.attendeeContactIds,
      labelIds: input.labelIds,
      format: input.format,
      locationOrganizationId: input.locationOrganizationId,
      trackedMinutes: input.trackedMinutes,
      trackedDurationSeconds: input.trackedDurationSeconds,
    },
    input.id?.trim() || newId(),
    executor,
    undefined,
    options,
  );
  return { meeting: toMeeting(created), created: true, row: created };
}

/** Wall-clock start for series/following fan-out (timed or all-day). */
function externalEventStartMs(row: {
  startAt: Date | null;
  startDate: string | null;
}): number | null {
  if (row.startAt instanceof Date && Number.isFinite(row.startAt.getTime())) {
    return row.startAt.getTime();
  }
  const day = row.startDate?.trim();
  if (!day) return null;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Get or lazily create the Backster meeting shell for a synced Google event.
 * Idempotent on `external_calendar_events.id` — no convert button required.
 * When `seriesApplyScope` is following/series (or legacy `applyToSeries`),
 * also ensures siblings that share `icalUid` with project/labels/format/attendees only.
 */
export async function ensureMeetingForExternalCalendarEvent(
  workspaceId: string,
  externalEventIdOrRaw: string,
  input: EnsureMeetingForExternalCalendarEventInput = {},
  executor: DbExecutor = db,
): Promise<{ meeting: Meeting; created: boolean; row: DbMeeting }> {
  const {
    applyToSeries: _applyToSeries,
    seriesApplyScope: _seriesApplyScope,
    ...onceInput
  } = input;
  const result = await ensureMeetingForExternalCalendarEventOnce(
    workspaceId,
    externalEventIdOrRaw,
    onceInput,
    executor,
  );

  const scope =
    input.seriesApplyScope ??
    (input.applyToSeries === true ? "series" : "this");
  if (scope === "this") {
    return result;
  }

  const seriesPatch = seriesEnrichmentInput(onceInput);
  if (!seriesPatch) {
    return result;
  }

  const primaryEventId = result.meeting.externalCalendarEventId?.trim();
  if (!primaryEventId) {
    return result;
  }

  const [primaryEvent] = await executor
    .select({
      id: externalCalendarEvents.id,
      calendarId: externalCalendarEvents.calendarId,
      icalUid: externalCalendarEvents.icalUid,
      startAt: externalCalendarEvents.startAt,
      startDate: externalCalendarEvents.startDate,
    })
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.workspaceId, workspaceId),
        eq(externalCalendarEvents.id, primaryEventId),
        isNull(externalCalendarEvents.deletedAt),
      ),
    )
    .limit(1);

  const icalUid = primaryEvent?.icalUid?.trim();
  const primaryCalendarId = primaryEvent?.calendarId?.trim() || "";
  if (!icalUid || !primaryCalendarId) {
    return result;
  }

  // Same calendar only — invitee sync copies (e.g. Work series mirrored onto
  // Personal) share icalUid but must not receive series enrichment or steal the
  // home calendar badge after a guest push.
  const siblings = await executor
    .select({
      id: externalCalendarEvents.id,
      startAt: externalCalendarEvents.startAt,
      startDate: externalCalendarEvents.startDate,
    })
    .from(externalCalendarEvents)
    .where(
      and(
        eq(externalCalendarEvents.workspaceId, workspaceId),
        eq(externalCalendarEvents.icalUid, icalUid),
        eq(externalCalendarEvents.calendarId, primaryCalendarId),
        isNull(externalCalendarEvents.deletedAt),
        ne(externalCalendarEvents.id, primaryEventId),
      ),
    );

  const primaryStartMs = primaryEvent
    ? externalEventStartMs(primaryEvent)
    : null;
  const targets =
    scope === "following" && primaryStartMs != null
      ? siblings.filter((sibling) => {
          const startMs = externalEventStartMs(sibling);
          // Unknown start → include (same as Firm optimistic following paint).
          if (startMs == null) return true;
          return startMs >= primaryStartMs;
        })
      : siblings;

  // Series fan-out is Backster enrichment only — never sync Google guests per
  // sibling (that timed out at ~100+ occurrences and left partial attendee sets).
  const seriesWrite: MeetingWriteOptions = { skipGoogleAttendeeSync: true };
  const SERIES_FANOUT_CONCURRENCY = 12;
  for (let i = 0; i < targets.length; i += SERIES_FANOUT_CONCURRENCY) {
    const batch = targets.slice(i, i + SERIES_FANOUT_CONCURRENCY);
    await Promise.all(
      batch.map(async (sibling) => {
        try {
          await ensureMeetingForExternalCalendarEventOnce(
            workspaceId,
            sibling.id,
            seriesPatch,
            executor,
            seriesWrite,
          );
        } catch (error) {
          console.warn(
            "[meetings] applyToSeries sibling ensure failed:",
            sibling.id,
            error instanceof Error ? error.message : error,
          );
        }
      }),
    );
  }

  return result;
}

/**
 * @deprecated Google owns schedule for linked meetings — never push meeting → Google.
 * Kept as a no-op so older callers do not dual-write.
 */
export function meetingGoogleScheduleFieldsTouched(
  _input: Pick<
    UpdateMeetingInput,
    "title" | "startAt" | "endAt" | "location"
  >,
): boolean {
  return false;
}

/**
 * @deprecated No-op — Google Calendar is schedule SoR; pull updates meetings.
 */
export async function syncLinkedMeetingGoogleSchedule(
  _workspaceId: string,
  _meeting: Pick<
    DbMeeting,
    | "title"
    | "startAt"
    | "endAt"
    | "location"
    | "externalCalendarEventId"
  >,
): Promise<void> {
  return;
}

/** @deprecated No-op — see {@link syncLinkedMeetingGoogleSchedule}. */
export function queueLinkedMeetingGoogleScheduleSync(
  _workspaceId: string,
  _meeting: Pick<
    DbMeeting,
    | "title"
    | "startAt"
    | "endAt"
    | "location"
    | "externalCalendarEventId"
  >,
): void {
  return;
}

export async function recordAttendeePortalEmail(
  workspaceId: string,
  meetingId: string,
  contactId: string,
  kind: "invite" | "reminder",
  executor: DbExecutor = db,
): Promise<Meeting | null> {
  const existing = await getMeetingRow(workspaceId, meetingId, executor);
  if (!existing) return null;

  const current = normalizeMeetingAttendeePortalEmails(
    existing.attendeePortalEmails,
  );
  const now = new Date().toISOString();
  const entry = { ...(current[contactId] ?? {}) };
  if (kind === "invite") {
    entry.inviteSentAt = now;
  } else {
    entry.reminderSentAt = now;
  }

  const [row] = await executor
    .update(meetings)
    .set({
      attendeePortalEmails: { ...current, [contactId]: entry },
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        eq(meetings.id, meetingId),
        isNull(meetings.deletedAt),
      ),
    )
    .returning();
  return row ? toMeeting(row) : null;
}

export async function deleteMeetingRow(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
): Promise<DbMeeting | null> {
  const [row] = await executor
    .update(meetings)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        eq(meetings.id, id),
        isNull(meetings.deletedAt),
      ),
    )
    .returning();
  if (row) {
    await softDeleteMeetingCrmActivities(workspaceId, id, executor);
  }
  return row ?? null;
}

export async function deleteMeeting(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
): Promise<boolean> {
  const row = await deleteMeetingRow(workspaceId, id, executor);
  return Boolean(row);
}
