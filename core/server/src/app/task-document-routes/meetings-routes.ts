import {
  GoogleCalendarApiError,
  GoogleDriveApiError,
  ListQueryError,
  MEETINGS_LIST_PAGINATED_ONLY_KEYS,
  buildMeetingRestPayload,
  can,
  collectQueryParams,
  commitRestEntityWrite,
  createMeetingRoomTokenBodySchema,
  createMeetingSchema,
  forbidden,
  getAuth,
  googleCalendarSettingsService,
  googleDriveSettingsService,
  ignoredLegacyListKeys,
  isForeignKeyViolation,
  isRestLeaderFirstWrite,
  listQueryErrorBody,
  meetingExternalCalendarHttpError,
  meetingSchedulingService,
  meetingService,
  newId,
  notFound,
  parseMeetingsListQuery,
  proxyErrorStatus,
  publishMeetingLive,
  recordMeetingDerivedCrmActivityRestSyncEvents,
  recordMeetingRestSyncEvent,
  requireResolvedRef,
  updateMeetingSchedulingSettingsSchema,
  updateMeetingSchema,
  zValidator,
} from "../route-deps.js";
import type { Hono } from "../route-deps.js";
import {
  canMintMeetingHostRoomToken,
  LiveKitNotConfiguredError,
  mintMeetingLiveKitToken,
  resolveMeetingRoomParticipantKey,
} from "../../services/livekit-room-token.js";
import {
  MeetingTranscriptionError,
  assertMeetingExists,
  deleteMeetingTranscriptionObject,
  loadMeetingTranscriptionJson,
  storeMeetingTranscriptionJson,
} from "../../services/meeting-transcription.js";
import {
  MeetingRecordingError,
  completeMeetingRecordingUpload,
  createMeetingRecordingUploadUrl,
  deleteMeetingRecordingObject,
  nodeReadableToWeb,
  replacePreviousMeetingRecordingObject,
  streamMeetingRecording,
} from "../../services/meeting-recording.js";

/** Meetings and meeting scheduling settings. */
export function registerMeetingsRoutes(app: Hono) {
  app.get("/api/v1/meetings", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:read")) return c.json(forbidden(), 403);
    const raw = collectQueryParams(new URL(c.req.url));
    let parsed;
    try {
      parsed = parseMeetingsListQuery(raw);
      parsed = {
        ...parsed,
        projectId: await requireResolvedRef(
          auth.workspaceId,
          parsed.projectId,
          "projectId",
        ),
        organizationId: await requireResolvedRef(
          auth.workspaceId,
          parsed.organizationId,
          "organizationId",
        ),
        contactId: await requireResolvedRef(
          auth.workspaceId,
          parsed.contactId,
          "contactId",
        ),
      };
    } catch (error) {
      if (error instanceof ListQueryError) {
        return c.json(listQueryErrorBody(error), 400);
      }
      throw error;
    }

    if (parsed.mode === "legacy") {
      const ignored = ignoredLegacyListKeys(
        raw,
        MEETINGS_LIST_PAGINATED_ONLY_KEYS,
      );
      if (ignored.length) {
        c.header(
          "X-BacksterOS-Hint",
          `Ignored without paginated=true: ${ignored.join(", ")}. Add paginated=true for { items, nextCursor }.`,
        );
      }
      return c.json({
        meetings: await meetingService.listMeetings(auth.workspaceId, parsed),
      });
    }

    return c.json(
      await meetingService.listMeetingsPaginated(auth.workspaceId, parsed),
    );
  });

  app.get("/api/v1/meetings/:id", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:read")) return c.json(forbidden(), 403);
    const row = await meetingService.getMeetingById(
      auth.workspaceId,
      c.req.param("id"),
    );
    if (!row) return c.json(notFound("Meeting"), 404);
    return c.json(row);
  });

  app.post(
    "/api/v1/meetings",
    zValidator("json", createMeetingSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
      try {
        const body = c.req.valid("json");
        if (isRestLeaderFirstWrite()) {
          const meetingId = body.id?.trim() || newId();
          await commitRestEntityWrite({
            workspaceId: auth.workspaceId,
            entity: "meeting",
            entityId: meetingId,
            operation: "upsert",
            payload: buildMeetingRestPayload(meetingId, body),
          });
          const dbRow = await meetingService.getMeetingRow(
            auth.workspaceId,
            meetingId,
          );
          if (!dbRow) {
            throw new Error("MEETING_CREATE_FAILED");
          }
          const row = await meetingService.getMeetingById(auth.workspaceId, meetingId);
          if (row) {
            publishMeetingLive(auth, row.id, {
              projectId: row.projectId ?? null,
              operation: "upsert",
            });
          }
          return c.json(row, 201);
        }
        const row = await meetingService.createMeeting(
          auth.workspaceId,
          body,
        );
        const dbRow = await meetingService.getMeetingRow(
          auth.workspaceId,
          row.id,
        );
        if (dbRow) {
          await recordMeetingRestSyncEvent(auth.workspaceId, dbRow, "upsert");
          await recordMeetingDerivedCrmActivityRestSyncEvents(
            auth.workspaceId,
            dbRow.id,
          );
        }
        publishMeetingLive(auth, row.id, {
          projectId: row.projectId ?? null,
          operation: "upsert",
        });
        return c.json(row, 201);
      } catch (error) {
        const linkError = meetingExternalCalendarHttpError(error);
        if (linkError) return c.json(linkError.body, linkError.status);
        if (isForeignKeyViolation(error)) {
          return c.json(
            {
              error: {
                code: "unknown_external_calendar_event",
                message:
                  "No synced Google Calendar event matches this id. Sync Google Calendar first, or pass the stored Backster event id.",
              },
            },
            422,
          );
        }
        if (
          error instanceof Error &&
          (error.message === "INVALID_MEETING_DATES" ||
            error.message === "MEETING_END_BEFORE_START")
        ) {
          return c.json(
            {
              error: {
                code: "INVALID_MEETING_DATES",
                message: "Meeting end must be after start.",
              },
            },
            400,
          );
        }
        throw error;
      }
    },
  );

  app.patch(
    "/api/v1/meetings/:id",
    zValidator("json", updateMeetingSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
      try {
        const meetingId = c.req.param("id");
        const patch = c.req.valid("json");
        if (isRestLeaderFirstWrite()) {
          const existing = await meetingService.getMeetingRow(
            auth.workspaceId,
            meetingId,
          );
          if (!existing) return c.json(notFound("Meeting"), 404);
          await commitRestEntityWrite({
            workspaceId: auth.workspaceId,
            entity: "meeting",
            entityId: meetingId,
            operation: "upsert",
            payload: buildMeetingRestPayload(meetingId, patch),
          });
          const dbRow = await meetingService.getMeetingRow(
            auth.workspaceId,
            meetingId,
          );
          const row = dbRow ? meetingService.toMeeting(dbRow) : null;
          if (row) {
            publishMeetingLive(auth, row.id, {
              projectId: row.projectId ?? null,
              operation: "upsert",
            });
          }
          return c.json(row);
        }
        const row = await meetingService.updateMeeting(
          auth.workspaceId,
          meetingId,
          patch,
        );
        if (!row) return c.json(notFound("Meeting"), 404);
        const dbRow = await meetingService.getMeetingRow(
          auth.workspaceId,
          row.id,
        );
        if (dbRow) {
          await recordMeetingRestSyncEvent(auth.workspaceId, dbRow, "upsert");
          await recordMeetingDerivedCrmActivityRestSyncEvents(
            auth.workspaceId,
            dbRow.id,
          );
        }
        publishMeetingLive(auth, row.id, {
          projectId: row.projectId ?? null,
          operation: "upsert",
        });
        return c.json(row);
      } catch (error) {
        const linkError = meetingExternalCalendarHttpError(error);
        if (linkError) return c.json(linkError.body, linkError.status);
        if (isForeignKeyViolation(error)) {
          return c.json(
            {
              error: {
                code: "unknown_external_calendar_event",
                message:
                  "No synced Google Calendar event matches this id. Sync Google Calendar first, or pass the stored Backster event id.",
              },
            },
            422,
          );
        }
        if (
          error instanceof Error &&
          (error.message === "INVALID_MEETING_DATES" ||
            error.message === "MEETING_END_BEFORE_START")
        ) {
          return c.json(
            {
              error: {
                code: "INVALID_MEETING_DATES",
                message: "Meeting end must be after start.",
              },
            },
            400,
          );
        }
        throw error;
      }
    },
  );

  app.get("/api/v1/meetings/:id/transcription", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:read")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    const meeting = await assertMeetingExists(auth.workspaceId, meetingId);
    if (!meeting) return c.json(notFound("Meeting"), 404);
    try {
      const loaded = await loadMeetingTranscriptionJson(
        auth.workspaceId,
        meeting.transcription,
      );
      return c.json({
        meeting,
        transcript: loaded?.transcript ?? null,
        storageKey: loaded?.storageKey ?? null,
      });
    } catch (error) {
      if (error instanceof MeetingTranscriptionError) {
        return c.json(
          { error: { code: error.code, message: error.message } },
          400,
        );
      }
      throw error;
    }
  });

  app.put("/api/v1/meetings/:id/transcription", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    const existing = await meetingService.getMeetingRow(
      auth.workspaceId,
      meetingId,
    );
    if (!existing) return c.json(notFound("Meeting"), 404);
    const raw = await c.req.text();
    try {
      const stored = await storeMeetingTranscriptionJson(
        auth.workspaceId,
        meetingId,
        raw,
      );
      let meeting;
      if (isRestLeaderFirstWrite()) {
        await commitRestEntityWrite({
          workspaceId: auth.workspaceId,
          entity: "meeting",
          entityId: meetingId,
          operation: "upsert",
          payload: buildMeetingRestPayload(meetingId, {
            transcription: stored.storageKey,
          }),
        });
        meeting = await meetingService.getMeetingById(
          auth.workspaceId,
          meetingId,
        );
      } else {
        meeting = await meetingService.updateMeeting(
          auth.workspaceId,
          meetingId,
          { transcription: stored.storageKey },
        );
        const dbRow = meeting
          ? await meetingService.getMeetingRow(auth.workspaceId, meeting.id)
          : null;
        if (dbRow) {
          await recordMeetingRestSyncEvent(auth.workspaceId, dbRow, "upsert");
          await recordMeetingDerivedCrmActivityRestSyncEvents(
            auth.workspaceId,
            dbRow.id,
          );
        }
      }
      if (!meeting) return c.json(notFound("Meeting"), 404);
      publishMeetingLive(auth, meeting.id, {
        projectId: meeting.projectId ?? null,
        operation: "upsert",
      });
      return c.json({
        meeting,
        transcript: stored.transcript,
        storageKey: stored.storageKey,
      });
    } catch (error) {
      if (error instanceof MeetingTranscriptionError) {
        const status = error.code === "TRANSCRIPT_TOO_LARGE" ? 413 : 400;
        return c.json(
          { error: { code: error.code, message: error.message } },
          status,
        );
      }
      throw error;
    }
  });

  app.delete("/api/v1/meetings/:id/transcription", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    const existing = await meetingService.getMeetingRow(
      auth.workspaceId,
      meetingId,
    );
    if (!existing) return c.json(notFound("Meeting"), 404);
    await deleteMeetingTranscriptionObject(
      auth.workspaceId,
      existing.transcription,
    );
    let meeting;
    if (isRestLeaderFirstWrite()) {
      await commitRestEntityWrite({
        workspaceId: auth.workspaceId,
        entity: "meeting",
        entityId: meetingId,
        operation: "upsert",
        payload: buildMeetingRestPayload(meetingId, { transcription: null }),
      });
      meeting = await meetingService.getMeetingById(
        auth.workspaceId,
        meetingId,
      );
    } else {
      meeting = await meetingService.updateMeeting(auth.workspaceId, meetingId, {
        transcription: null,
      });
      const dbRow = meeting
        ? await meetingService.getMeetingRow(auth.workspaceId, meeting.id)
        : null;
      if (dbRow) {
        await recordMeetingRestSyncEvent(auth.workspaceId, dbRow, "upsert");
        await recordMeetingDerivedCrmActivityRestSyncEvents(
          auth.workspaceId,
          dbRow.id,
        );
      }
    }
    if (!meeting) return c.json(notFound("Meeting"), 404);
    publishMeetingLive(auth, meeting.id, {
      projectId: meeting.projectId ?? null,
      operation: "upsert",
    });
    return c.json({ meeting, transcript: null, storageKey: null });
  });

  app.post("/api/v1/meetings/:id/recording/upload-url", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as {
      fileName?: unknown;
      contentType?: unknown;
      byteSize?: unknown;
    } | null;
    try {
      const result = await createMeetingRecordingUploadUrl(
        auth.workspaceId,
        meetingId,
        {
          fileName:
            typeof body?.fileName === "string" ? body.fileName : "recording.mp4",
          contentType:
            typeof body?.contentType === "string" ? body.contentType : null,
          byteSize:
            typeof body?.byteSize === "number" ? body.byteSize : Number.NaN,
        },
      );
      return c.json({
        uploadUrl: result.uploadUrl,
        storageKey: result.storageKey,
        contentType: result.contentType,
        headers: { "Content-Type": result.contentType },
      });
    } catch (error) {
      if (error instanceof MeetingRecordingError) {
        if (error.code === "MEETING_NOT_FOUND") {
          return c.json(notFound("Meeting"), 404);
        }
        const status =
          error.code === "RECORDING_TOO_LARGE"
            ? 413
            : error.code === "R2_NOT_CONFIGURED"
              ? 503
              : 400;
        return c.json(
          { error: { code: error.code, message: error.message } },
          status,
        );
      }
      throw error;
    }
  });

  app.post("/api/v1/meetings/:id/recording/complete", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as {
      storageKey?: unknown;
      contentType?: unknown;
      byteSize?: unknown;
    } | null;
    try {
      const completed = await completeMeetingRecordingUpload(
        auth.workspaceId,
        meetingId,
        {
          storageKey:
            typeof body?.storageKey === "string" ? body.storageKey : "",
          contentType:
            typeof body?.contentType === "string" ? body.contentType : null,
          byteSize:
            typeof body?.byteSize === "number" ? body.byteSize : undefined,
        },
      );
      let meeting;
      if (isRestLeaderFirstWrite()) {
        await commitRestEntityWrite({
          workspaceId: auth.workspaceId,
          entity: "meeting",
          entityId: meetingId,
          operation: "upsert",
          payload: buildMeetingRestPayload(meetingId, {
            recordingUrl: completed.storageKey,
          }),
        });
        meeting = await meetingService.getMeetingById(
          auth.workspaceId,
          meetingId,
        );
      } else {
        meeting = await meetingService.updateMeeting(
          auth.workspaceId,
          meetingId,
          { recordingUrl: completed.storageKey },
        );
        const dbRow = meeting
          ? await meetingService.getMeetingRow(auth.workspaceId, meeting.id)
          : null;
        if (dbRow) {
          await recordMeetingRestSyncEvent(auth.workspaceId, dbRow, "upsert");
          await recordMeetingDerivedCrmActivityRestSyncEvents(
            auth.workspaceId,
            dbRow.id,
          );
        }
      }
      if (!meeting) return c.json(notFound("Meeting"), 404);
      await replacePreviousMeetingRecordingObject(
        auth.workspaceId,
        completed.previousRecordingUrl,
        completed.storageKey,
      );
      publishMeetingLive(auth, meeting.id, {
        projectId: meeting.projectId ?? null,
        operation: "upsert",
      });
      return c.json({
        meeting,
        storageKey: completed.storageKey,
        recordingUrl: completed.storageKey,
      });
    } catch (error) {
      if (error instanceof MeetingRecordingError) {
        if (error.code === "MEETING_NOT_FOUND") {
          return c.json(notFound("Meeting"), 404);
        }
        const status =
          error.code === "R2_NOT_CONFIGURED"
            ? 503
            : error.code === "UPLOAD_MISSING"
              ? 404
              : 400;
        return c.json(
          { error: { code: error.code, message: error.message } },
          status,
        );
      }
      throw error;
    }
  });

  app.get("/api/v1/meetings/:id/recording", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:read")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    try {
      const result = await streamMeetingRecording(
        auth.workspaceId,
        meetingId,
        c.req.header("Range"),
      );
      if (result.kind === "missing") {
        return c.json(notFound("Recording"), 404);
      }
      if (result.kind === "not_recording") {
        return c.json(
          {
            error: {
              code: "NOT_UPLOADED_RECORDING",
              message: "Meeting recording is not an uploaded file.",
            },
          },
          400,
        );
      }
      if (result.kind === "drive") {
        const upstream = await googleDriveSettingsService.streamGoogleDriveFileContent(
          auth.workspaceId,
          result.fileId,
          { range: c.req.header("Range") },
        );
        const headers = new Headers();
        const passThrough = [
          "content-type",
          "content-length",
          "content-range",
          "accept-ranges",
          "etag",
        ] as const;
        for (const key of passThrough) {
          const value = upstream.headers.get(key);
          if (value) headers.set(key, value);
        }
        if (!headers.has("accept-ranges")) {
          headers.set("accept-ranges", "bytes");
        }
        headers.set("Cache-Control", "private, no-store");
        return new Response(upstream.body, {
          status: upstream.status,
          headers,
        });
      }
      const { stream } = result;
      const headers = new Headers();
      headers.set("Accept-Ranges", stream.acceptRanges);
      if (stream.contentType) headers.set("Content-Type", stream.contentType);
      if (stream.contentLength != null) {
        headers.set("Content-Length", String(stream.contentLength));
      }
      if (stream.contentRange) {
        headers.set("Content-Range", stream.contentRange);
      }
      if (stream.etag) headers.set("ETag", stream.etag);
      headers.set("Cache-Control", "private, no-cache");
      return new Response(nodeReadableToWeb(stream.body), {
        status: stream.statusCode,
        headers,
      });
    } catch (error) {
      if (error instanceof MeetingRecordingError) {
        const status = error.code === "R2_NOT_CONFIGURED" ? 503 : 400;
        return c.json(
          { error: { code: error.code, message: error.message } },
          status,
        );
      }
      if (error instanceof GoogleDriveApiError) {
        const status = error.status === 404 ? 404 : 400;
        return c.json(
          {
            error: {
              code: status === 404 ? "NOT_FOUND" : "DRIVE_RECORDING_UNAVAILABLE",
              message: error.message,
            },
          },
          status,
        );
      }
      throw error;
    }
  });

  app.delete("/api/v1/meetings/:id/recording", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    const existing = await meetingService.getMeetingRow(
      auth.workspaceId,
      meetingId,
    );
    if (!existing) return c.json(notFound("Meeting"), 404);
    await deleteMeetingRecordingObject(
      auth.workspaceId,
      existing.recordingUrl,
    );
    let meeting;
    if (isRestLeaderFirstWrite()) {
      await commitRestEntityWrite({
        workspaceId: auth.workspaceId,
        entity: "meeting",
        entityId: meetingId,
        operation: "upsert",
        payload: buildMeetingRestPayload(meetingId, { recordingUrl: null }),
      });
      meeting = await meetingService.getMeetingById(
        auth.workspaceId,
        meetingId,
      );
    } else {
      meeting = await meetingService.updateMeeting(auth.workspaceId, meetingId, {
        recordingUrl: null,
      });
      const dbRow = meeting
        ? await meetingService.getMeetingRow(auth.workspaceId, meeting.id)
        : null;
      if (dbRow) {
        await recordMeetingRestSyncEvent(auth.workspaceId, dbRow, "upsert");
        await recordMeetingDerivedCrmActivityRestSyncEvents(
          auth.workspaceId,
          dbRow.id,
        );
      }
    }
    if (!meeting) return c.json(notFound("Meeting"), 404);
    publishMeetingLive(auth, meeting.id, {
      projectId: meeting.projectId ?? null,
      operation: "upsert",
    });
    return c.json({ meeting, storageKey: null, recordingUrl: null });
  });

  app.post("/api/v1/meetings/:id/sync-google-calendar", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write") && !can(auth, "settings:write")) {
      return c.json(forbidden(), 403);
    }
    try {
      const result =
        await googleCalendarSettingsService.syncMeetingToGoogleCalendar(
          auth.workspaceId,
          c.req.param("id"),
        );
      if (!result) return c.json(notFound("Meeting"), 404);

      if (!result.alreadySynced) {
        if (isRestLeaderFirstWrite()) {
          await commitRestEntityWrite({
            workspaceId: auth.workspaceId,
            entity: "meeting",
            entityId: result.meeting.id,
            operation: "upsert",
            payload: buildMeetingRestPayload(result.meeting.id, {
              externalCalendarEventId: result.externalCalendarEventId,
            }),
          });
        } else {
          await recordMeetingRestSyncEvent(
            auth.workspaceId,
            result.meeting,
            "upsert",
          );
        }
        publishMeetingLive(auth, result.meeting.id, {
          projectId: result.meeting.projectId ?? null,
          operation: "upsert",
        });
      }

      return c.json({
        meeting: meetingService.toMeeting(result.meeting),
        externalCalendarEventId: result.externalCalendarEventId,
        alreadySynced: result.alreadySynced,
        htmlLink: result.htmlLink,
      });
    } catch (error) {
      const message =
        error instanceof GoogleCalendarApiError || error instanceof Error
          ? error.message
          : "Could not sync meeting to Google Calendar";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });

  app.post(
    "/api/v1/meetings/:id/room-token",
    zValidator("json", createMeetingRoomTokenBodySchema),
    async (c) => {
      const auth = getAuth(c);
      const body = c.req.valid("json");
      const role = body.role === "guest" ? "guest" : "host";
      if (role === "host") {
        // Owner session / Access key only — agent keys must not mint publish host JWTs.
        if (!canMintMeetingHostRoomToken(auth)) {
          return c.json(
            {
              error: {
                code: "meeting_host_token_forbidden",
                message:
                  "Only the workspace owner may mint a meeting host room token",
              },
            },
            403,
          );
        }
      } else if (!can(auth, "tasks:read")) {
        return c.json(forbidden(), 403);
      }
      const meetingId = c.req.param("id");
      const meeting = await meetingService.getMeetingById(
        auth.workspaceId,
        meetingId,
      );
      if (!meeting) return c.json(notFound("Meeting"), 404);
      const participantKey = resolveMeetingRoomParticipantKey({
        role,
        participantKey: body.participantKey,
        auth,
      });
      try {
        const token = await mintMeetingLiveKitToken({
          meetingId: meeting.id,
          role,
          displayName: body.displayName,
          participantKey,
        });
        return c.json(token);
      } catch (error) {
        if (error instanceof LiveKitNotConfiguredError) {
          return c.json(
            {
              error: {
                code: error.code,
                message: error.message,
              },
            },
            503,
          );
        }
        throw error;
      }
    },
  );

  app.post("/api/v1/meetings/:id/send-invite", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as {
      contactId?: string;
    } | null;
    const contactId = body?.contactId?.trim() ?? "";
    if (!contactId) {
      return c.json({ error: "contactId is required" }, 400);
    }
    const meeting = await meetingService.getMeetingById(
      auth.workspaceId,
      meetingId,
    );
    if (!meeting) return c.json(notFound("Meeting"), 404);
    if (meeting.format !== "video_call") {
      return c.json(
        {
          error: "Meeting emails are only supported for video calls",
          code: "meeting_not_video_call",
        },
        400,
      );
    }
    if (!meeting.attendeeContactIds.includes(contactId)) {
      return c.json(
        {
          error: "Contact is not an attendee on this meeting",
          code: "contact_not_attendee",
        },
        400,
      );
    }
    const { sendMeetingPortalEmailToAttendee } = await import(
      "../../services/meeting-portal-emails.js"
    );
    const result = await sendMeetingPortalEmailToAttendee({
      workspaceId: auth.workspaceId,
      meetingId,
      contactId,
      kind: "invite",
    });
    if (!result.ok) {
      if (result.code === "not_found") {
        return c.json(notFound("Meeting"), 404);
      }
      return c.json(
        { error: result.error, code: result.code },
        proxyErrorStatus(result.status),
      );
    }
    return c.json({
      ok: true,
      email: result.email,
      message: result.message,
      attendeePortalEmails: result.attendeePortalEmails,
    });
  });

  app.post("/api/v1/meetings/:id/send-reminder", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as {
      contactId?: string;
    } | null;
    const contactId = body?.contactId?.trim() ?? "";
    if (!contactId) {
      return c.json({ error: "contactId is required" }, 400);
    }
    const meeting = await meetingService.getMeetingById(
      auth.workspaceId,
      meetingId,
    );
    if (!meeting) return c.json(notFound("Meeting"), 404);
    if (meeting.format !== "video_call") {
      return c.json(
        {
          error: "Meeting emails are only supported for video calls",
          code: "meeting_not_video_call",
        },
        400,
      );
    }
    if (!meeting.attendeeContactIds.includes(contactId)) {
      return c.json(
        {
          error: "Contact is not an attendee on this meeting",
          code: "contact_not_attendee",
        },
        400,
      );
    }
    const { sendMeetingPortalEmailToAttendee } = await import(
      "../../services/meeting-portal-emails.js"
    );
    const result = await sendMeetingPortalEmailToAttendee({
      workspaceId: auth.workspaceId,
      meetingId,
      contactId,
      kind: "reminder",
    });
    if (!result.ok) {
      if (result.code === "not_found") {
        return c.json(notFound("Meeting"), 404);
      }
      return c.json(
        { error: result.error, code: result.code },
        proxyErrorStatus(result.status),
      );
    }
    return c.json({
      ok: true,
      email: result.email,
      message: result.message,
      attendeePortalEmails: result.attendeePortalEmails,
    });
  });

  app.delete("/api/v1/meetings/:id", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write")) return c.json(forbidden(), 403);
    const meetingId = c.req.param("id");
    if (isRestLeaderFirstWrite()) {
      const existing = await meetingService.getMeetingRow(
        auth.workspaceId,
        meetingId,
      );
      if (!existing) return c.json(notFound("Meeting"), 404);
      await commitRestEntityWrite({
        workspaceId: auth.workspaceId,
        entity: "meeting",
        entityId: meetingId,
        operation: "delete",
        payload: { id: meetingId },
      });
      publishMeetingLive(auth, meetingId, {
        projectId: existing.projectId ?? null,
        operation: "delete",
      });
      return c.body(null, 204);
    }
    const dbRow = await meetingService.deleteMeetingRow(
      auth.workspaceId,
      meetingId,
    );
    if (!dbRow) return c.json(notFound("Meeting"), 404);
    await recordMeetingRestSyncEvent(auth.workspaceId, dbRow, "delete");
    await recordMeetingDerivedCrmActivityRestSyncEvents(
      auth.workspaceId,
      dbRow.id,
    );
    publishMeetingLive(auth, meetingId, {
      projectId: dbRow.projectId ?? null,
      operation: "delete",
    });
    return c.body(null, 204);
  });

  app.get("/api/v1/meeting-scheduling/settings", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(
      await meetingSchedulingService.getOrCreateSchedulingSettings(
        auth.workspaceId,
      ),
    );
  });

  app.patch(
    "/api/v1/meeting-scheduling/settings",
    zValidator("json", updateMeetingSchedulingSettingsSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
      return c.json(
        await meetingSchedulingService.updateSchedulingSettings(
          auth.workspaceId,
          c.req.valid("json"),
        ),
      );
    },
  );
}
