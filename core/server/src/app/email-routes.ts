import {
  chatEnvironmentEventFilter,
  requestedChatEnvironment,
} from "../lib/chat-environment.js";
import type { WorkspaceUpdatedEvent } from "../lib/workspace-events.js";
import { getChatThreadEnvironment } from "../services/firm-chat.js";
/**
 * email-routes routes (OS-73 split from routes.ts).
 */
import {
  AgentMailApiError,
  EMAIL_MESSAGES_LIST_PAGINATED_ONLY_KEYS,
  ListQueryError,
  agentmailSettingsService,
  buildEmailThreadCommentRestPayload,
  buildEmailThreadRestPayload,
  can,
  collectQueryParams,
  commitRestEntityWrite,
  createEmailThreadCommentSchema,
  emailAgentDraftInputSchema,
  emailComposeDraftInputSchema,
  emailConceptReplyInputSchema,
  emailStartThreadInputSchema,
  emailThreadsService,
  forbidden,
  getAuth,
  handleAgentMailWebhookDelivery,
  ignoredLegacyListKeys,
  isRestLeaderFirstWrite,
  listQueryErrorBody,
  newId,
  paginateByUpdatedAtId,
  parseEmailMessagesListQuery,
  recordEmailThreadCommentRestSyncEvent,
  recordEmailThreadRestSyncEvent,
  requireScope,
  streamSSE,
  subscribeEmailUpdated,
  subscribeWorkspaceUpdated,
  svixHeadersFromRequest,
  unauthorized,
  updateAgentMailDraftSchema,
  updateEmailThreadCommentSchema,
  updateEmailThreadMetadataSchema,
  zValidator,
} from "./route-deps.js";
import type {
  Hono,
} from "./route-deps.js";
import {
  readIdempotencyKey,
  withIdempotency,
} from "../lib/idempotency.js";
import { latestAgentMailOutboundAt } from "../lib/email-status-labels.js";
import { resolveActingUserId } from "../lib/acting-user.js";
import { emailThreadCommentClientMutationAllowed } from "../services/sync/powersync-email-upload.js";
import { listEmailSignOffOptions } from "../services/agentmail-settings/sign-offs.js";

export function registerEmailRoutes(app: Hono) {
  app.get("/api/v1/email/inboxes", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "email:read")) return c.json(forbidden(), 403);
    try {
      const inboxes = await agentmailSettingsService.listAgentMailInboxes(
        auth.workspaceId,
      );
      return c.json({ inboxes });
    } catch (error) {
      if (error instanceof AgentMailApiError) {
        return c.json(
          {
            error: error.message,
            code: error.status === 404 ? "not_found" : "bad_request",
          },
          error.status === 404 ? 404 : 400,
        );
      }
      const message =
        error instanceof Error ? error.message : "Could not list email inboxes";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });

  app.post("/api/v1/email/start", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "email:send")) return c.json(forbidden(), 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = emailStartThreadInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.message, code: "bad_request" },
        400,
      );
    }
    const validateQ = c.req.query("validate");
    const wantDryRun =
      Boolean(parsed.data.dryRun) ||
      Boolean(parsed.data.validate) ||
      validateQ === "1" ||
      validateQ === "true";
    const input = {
      ...parsed.data,
      dryRun: wantDryRun ? true : parsed.data.dryRun,
      validate: wantDryRun ? true : parsed.data.validate,
    };
    const idempotencyKey = readIdempotencyKey(
      c.req.header("Idempotency-Key") ?? c.req.header("idempotency-key"),
    );
    const runStart = async () => {
      try {
        const result = await agentmailSettingsService.startEmailThread(
          auth.workspaceId,
          input,
        );
        return { status: 200 as const, body: result };
      } catch (error) {
        if (error instanceof AgentMailApiError) {
          const status =
            error.status === 404 ? (404 as const) : (400 as const);
          const maybeCode = (error as unknown as { code?: unknown }).code;
          const code =
            typeof maybeCode === "string"
              ? maybeCode
              : status === 404
                ? "not_found"
                : "bad_request";
          return {
            status,
            body: {
              error: error.message,
              code,
            },
          };
        }
        const message =
          error instanceof Error ? error.message : "Could not start email thread";
        return {
          status: 400 as const,
          body: { error: message, code: "bad_request" },
        };
      }
    };
    if (idempotencyKey && !wantDryRun) {
      const scope =
        auth.apiKeyId != null
          ? `api_key:${auth.apiKeyId}:email`
          : `ws:${auth.workspaceId}:email`;
      const result = await withIdempotency(scope, idempotencyKey, runStart);
      return c.json(result.body, result.status as 200 | 400 | 404);
    }
    const result = await runStart();
    return c.json(result.body, result.status);
  });

  app.get("/api/v1/email/messages", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "email:read")) return c.json(forbidden(), 403);
    const raw = collectQueryParams(new URL(c.req.url));
    let parsed;
    try {
      parsed = parseEmailMessagesListQuery(raw);
    } catch (error) {
      if (error instanceof ListQueryError) {
        return c.json(listQueryErrorBody(error), 400);
      }
      throw error;
    }
    try {
      let messages = await agentmailSettingsService.listAgentMailMessages(
        auth.workspaceId,
        { notifications: parsed.notifications },
      );
      if (parsed.statuses.length) {
        messages = messages.filter((message) =>
          parsed.statuses.includes(message.status ?? "backlog"),
        );
      }
      if (parsed.updatedSince) {
        const since = parsed.updatedSince.getTime();
        messages = messages.filter(
          (message) => (Date.parse(message.timestamp) || 0) >= since,
        );
      }

      if (parsed.mode === "legacy") {
        const ignored = ignoredLegacyListKeys(
          raw,
          EMAIL_MESSAGES_LIST_PAGINATED_ONLY_KEYS,
        );
        if (ignored.length) {
          c.header(
            "X-BacksterOS-Hint",
            `Ignored without paginated=true: ${ignored.join(", ")}. Add paginated=true for { items, nextCursor }.`,
          );
        }
        return c.json({ messages });
      }

      // Map timestamp → updatedAt for shared keyset helper.
      const keyed = messages.map((message) => ({
        ...message,
        id: message.messageId,
        updatedAt: message.timestamp,
      }));
      const page = paginateByUpdatedAtId(keyed, {
        limit: parsed.limit,
        cursor: parsed.cursor,
      });
      return c.json({
        items: page.items.map(({ id: _id, updatedAt: _u, ...message }) => message),
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not list AgentMail messages";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });

  app.get("/api/v1/email/events", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "email:read")) return c.json(forbidden(), 403);
    const workspaceId = auth.workspaceId;
    return streamSSE(c, async (stream) => {
      let closed = false;
      let pendingWrites = 0;
      const MAX_PENDING_WRITES = 16;
      const unsubscribe = subscribeEmailUpdated(workspaceId, (event) => {
        if (closed || pendingWrites >= MAX_PENDING_WRITES) return;
        pendingWrites += 1;
        void stream
          .writeSSE({
            event: "email.updated",
            data: JSON.stringify({
              inboxId: event.inboxId,
              messageId: event.messageId,
            }),
          })
          .catch(() => {
            closed = true;
            unsubscribe();
          })
          .finally(() => {
            pendingWrites = Math.max(0, pendingWrites - 1);
          });
      });
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });
      await stream.writeSSE({
        event: "ready",
        data: JSON.stringify({ ok: true }),
      });
      while (!closed) {
        await stream.sleep(15_000);
        if (closed) break;
        try {
          await stream.writeSSE({ event: "ping", data: "{}" });
        } catch {
          closed = true;
          break;
        }
      }
      unsubscribe();
    });
  });

  /** Live entity hints for open shells (agent document writes → Tier D refetch). */
  app.get("/api/v1/workspace/events", async (c) => {
    const auth = getAuth(c);
    if (
      !requireScope("documents:read")(auth) &&
      !requireScope("chat:read")(auth)
    ) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }
    const workspaceId = auth.workspaceId;
    const chatEnv = requestedChatEnvironment(c) === "dev" ? "dev" : "production";
    return streamSSE(c, async (stream) => {
      let closed = false;
      /** Drop events when the client is slow — unbounded writeSSE filled TCP
       *  buffers (~1MB+) and, with HTTP/1.1's 6-conn limit, starved REST. */
      let pendingWrites = 0;
      const MAX_PENDING_WRITES = 16;
      const write = (event: WorkspaceUpdatedEvent) => {
        if (closed || pendingWrites >= MAX_PENDING_WRITES) return;
        pendingWrites += 1;
        void stream
          .writeSSE({
            event: "workspace.updated",
            data: JSON.stringify({
              kind: event.kind,
              entityId: event.entityId,
              projectId: event.projectId ?? null,
              reason: event.reason ?? null,
              contentVersion: event.contentVersion ?? null,
              operation: event.operation ?? "upsert",
            }),
          })
          .catch(() => {
            closed = true;
            unsubscribe();
          })
          .finally(() => {
            pendingWrites = Math.max(0, pendingWrites - 1);
          });
      };
      const unsubscribe = subscribeWorkspaceUpdated(
        workspaceId,
        chatEnvironmentEventFilter<WorkspaceUpdatedEvent>({
          environment: chatEnv,
          threadIdOf: (event) =>
            event.kind === "chat_thread_message" ? event.entityId : null,
          lookup: async (threadId) =>
            (await getChatThreadEnvironment(workspaceId, threadId)) ?? "production",
          forward: write,
        }),
      );
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });
      await stream.writeSSE({
        event: "ready",
        data: JSON.stringify({ ok: true }),
      });
      while (!closed) {
        await stream.sleep(15_000);
        if (closed) break;
        try {
          await stream.writeSSE({ event: "ping", data: "{}" });
        } catch {
          closed = true;
          break;
        }
      }
      unsubscribe();
    });
  });

  app.post("/api/v1/webhooks/agentmail", async (c) => {
    const rawBody = await c.req.text();
    const headers = svixHeadersFromRequest((name) => c.req.header(name));
    const secrets = await agentmailSettingsService.listAgentMailWebhookSecrets();
    const result = handleAgentMailWebhookDelivery({
      rawBody,
      headers,
      secrets,
      deliveryId: headers["svix-id"] ?? null,
    });
    if (!result.ok) {
      return c.body(null, 400);
    }
    // New inbound mail → move non-Triage threads back to Triage.
    if (
      result.published &&
      result.workspaceId &&
      result.inboxId &&
      (result.threadId || result.messageId)
    ) {
      const workspaceId = result.workspaceId;
      const inboxId = result.inboxId;
      const threadId = result.threadId;
      const messageId = result.messageId;
      const labels = result.labels;
      void (async () => {
        // Never invent `now` when the payload omits a timestamp — fetch or
        // treat as unknown so Waiting cannot bounce on a synthetic clock.
        // Also resolve last outbound/`sent` time (like poll ingest) so the
        // Waiting/Done cutoff does not fall back to updatedAt (bumped by edits).
        let messageAt: string | null = result.timestamp?.trim() || null;
        let lastOutboundAt: string | null = null;
        let from: string | null = result.from?.trim() || null;
        let headers: Record<string, string> | null = result.headers ?? null;
        const lookupThreadId = threadId?.trim() || null;
        if (lookupThreadId) {
          try {
            const thread = await agentmailSettingsService.getAgentMailThread(
              workspaceId,
              inboxId,
              lookupThreadId,
            );
            const outboundMs = latestAgentMailOutboundAt(thread.messages);
            if (outboundMs != null) {
              lastOutboundAt = new Date(outboundMs).toISOString();
            }
            if (messageId) {
              const match = thread.messages.find(
                (entry) => entry.messageId === messageId,
              );
              if (!messageAt) {
                messageAt = match?.timestamp?.trim() || null;
              }
              if (!from) {
                from = match?.from?.trim() || null;
              }
              if (!headers && match?.headers) {
                headers = match.headers;
              }
            }
          } catch {
            // Fall through to single-message fetch below.
          }
        }
        if ((!messageAt || !headers) && messageId) {
          try {
            const detail =
              await agentmailSettingsService.getAgentMailMessageForRetriage(
                workspaceId,
                inboxId,
                messageId,
              );
            if (!messageAt) {
              messageAt = detail.timestamp?.trim() || null;
            }
            if (!from) {
              from = detail.from?.trim() || null;
            }
            if (!headers && detail.headers) {
              headers = detail.headers;
            }
          } catch {
            // Keep whatever we already resolved.
          }
        }
        await emailThreadsService.retriageEmailThreadOnInbound(
          workspaceId,
          inboxId,
          {
            threadId,
            messageId,
            messageAt,
            lastOutboundAt,
            labels,
            from,
            headers,
            source: "event",
          },
        );
      })().catch(() => {
        // Best-effort; retriageEmailThreadOnInbound already logs.
      });
    }
    return c.body(null, 204);
  });

  app.get(
    "/api/v1/email/inboxes/:inboxId/messages/:messageId",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:read")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const messageId = decodeURIComponent(c.req.param("messageId"));
      try {
        return c.json(
          await agentmailSettingsService.getAgentMailMessage(
            auth.workspaceId,
            inboxId,
            messageId,
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not load AgentMail message";
        const status =
          error instanceof AgentMailApiError && error.status === 404
            ? 404
            : 400;
        return c.json(
          { error: message, code: status === 404 ? "not_found" : "bad_request" },
          status,
        );
      }
    },
  );
  app.get(
    "/api/v1/email/inboxes/:inboxId/messages/:messageId/attachments/:attachmentId",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:read")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const messageId = decodeURIComponent(c.req.param("messageId"));
      const attachmentId = decodeURIComponent(c.req.param("attachmentId"));
      try {
        const result = await agentmailSettingsService.getAgentMailMessageAttachment(
          auth.workspaceId,
          inboxId,
          messageId,
          attachmentId,
        );
        c.header("Content-Type", result.contentType);
        if (result.filename) {
          c.header(
            "Content-Disposition",
            `inline; filename="${result.filename.replaceAll('"', "")}"`,
          );
        }
        return c.body(Uint8Array.from(result.bytes).buffer);
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not load AgentMail attachment";
        const status =
          error instanceof AgentMailApiError && error.status === 404
            ? 404
            : 400;
        return c.json(
          { error: message, code: status === 404 ? "not_found" : "bad_request" },
          status,
        );
      }
    },
  );
  app.delete(
    "/api/v1/email/inboxes/:inboxId/messages/:messageId",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const messageId = decodeURIComponent(c.req.param("messageId"));
      const scope = c.req.query("scope");
      try {
        if (scope === "message") {
          return c.json(
            await agentmailSettingsService.deleteAgentMailThreadMessage(
              auth.workspaceId,
              inboxId,
              messageId,
            ),
          );
        }
        return c.json(
          await agentmailSettingsService.deleteAgentMailMessage(
            auth.workspaceId,
            inboxId,
            messageId,
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not delete AgentMail conversation";
        const status =
          error instanceof AgentMailApiError && error.status === 404
            ? 404
            : 400;
        return c.json(
          { error: message, code: status === 404 ? "not_found" : "bad_request" },
          status,
        );
      }
    },
  );
  app.post(
    "/api/v1/email/inboxes/:inboxId/messages/:messageId/report-spam",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const messageId = decodeURIComponent(c.req.param("messageId"));
      try {
        return c.json(
          await agentmailSettingsService.reportAgentMailMessageSpam(
            auth.workspaceId,
            inboxId,
            messageId,
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not report AgentMail message as spam";
        const status =
          error instanceof AgentMailApiError && error.status === 404
            ? 404
            : 400;
        return c.json(
          { error: message, code: status === 404 ? "not_found" : "bad_request" },
          status,
        );
      }
    },
  );
  app.get(
    "/api/v1/email/inboxes/:inboxId/messages/:messageId/source",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:read")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const messageId = decodeURIComponent(c.req.param("messageId"));
      try {
        return c.json(
          await agentmailSettingsService.getAgentMailMessageSource(
            auth.workspaceId,
            inboxId,
            messageId,
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not load AgentMail message source";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.post(
    "/api/v1/email/inboxes/:inboxId/messages/:messageId/mark-unread",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const messageId = decodeURIComponent(c.req.param("messageId"));
      try {
        return c.json(
          await agentmailSettingsService.markAgentMailMessageUnread(
            auth.workspaceId,
            inboxId,
            messageId,
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not mark AgentMail message unread";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.post(
    "/api/v1/email/inboxes/:inboxId/messages/:messageId/mark-read",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const messageId = decodeURIComponent(c.req.param("messageId"));
      try {
        return c.json(
          await agentmailSettingsService.markAgentMailMessageRead(
            auth.workspaceId,
            inboxId,
            messageId,
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not mark AgentMail message read";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.get("/api/v1/email/sign-offs", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "email:read")) return c.json(forbidden(), 403);
    const inboxId = c.req.query("inboxId")?.trim() || null;
    try {
      return c.json(
        await listEmailSignOffOptions(auth.workspaceId, inboxId),
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Could not list email sign-offs";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });

  app.get("/api/v1/email/inboxes/:inboxId/drafts/:draftId", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "email:read")) return c.json(forbidden(), 403);
    const inboxId = decodeURIComponent(c.req.param("inboxId"));
    const draftId = decodeURIComponent(c.req.param("draftId"));
    try {
      return c.json(
        await agentmailSettingsService.getAgentMailDraft(
          auth.workspaceId,
          inboxId,
          draftId,
        ),
      );
    } catch (error) {
      if (error instanceof AgentMailApiError && error.status === 404) {
        return c.json({ error: error.message, code: "not_found" }, 404);
      }
      const message =
        error instanceof Error ? error.message : "Could not load AgentMail draft";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });
  app.post(
    "/api/v1/email/inboxes/:inboxId/messages/:messageId/concept-reply",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const messageId = decodeURIComponent(c.req.param("messageId"));
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
      }
      const parsed = emailConceptReplyInputSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: parsed.error.message, code: "bad_request" },
          400,
        );
      }
      try {
        return c.json(
          await agentmailSettingsService.upsertEmailConceptReply(
            auth.workspaceId,
            inboxId,
            messageId,
            parsed.data,
          ),
        );
      } catch (error) {
        console.error("[email] concept-reply failed:", {
          inboxId,
          messageId,
          error:
            error instanceof Error
              ? {
                  name: error.name,
                  message: error.message,
                  status: (error as { status?: number }).status,
                }
              : error,
        });
        if (error instanceof AgentMailApiError) {
          const status =
            error.status >= 400 && error.status < 500 ? error.status : 400;
          return c.json(
            {
              error: error.message,
              code: status === 404 ? "not_found" : "bad_request",
            },
            status as 400 | 404 | 422,
          );
        }
        const message =
          error instanceof Error ? error.message : "Could not save reply concept";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.post(
    "/api/v1/email/inboxes/:inboxId/messages/:messageId/agent-draft",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const messageId = decodeURIComponent(c.req.param("messageId"));
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
      }
      const parsed = emailAgentDraftInputSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: parsed.error.message, code: "bad_request" },
          400,
        );
      }
      try {
        return c.json(
          await agentmailSettingsService.startEmailAgentDraft(
            auth.workspaceId,
            inboxId,
            messageId,
            parsed.data.prompt,
            parsed.data.intent,
            parsed.data.currentDraftBody,
          ),
        );
      } catch (error) {
        console.error("[email] agent-draft failed:", {
          inboxId,
          messageId,
          error:
            error instanceof Error
              ? {
                  name: error.name,
                  message: error.message,
                  status: (error as { status?: number }).status,
                }
              : error,
        });
        if (error instanceof AgentMailApiError) {
          return c.json(
            {
              error: error.message,
              code: error.status === 404 ? "not_found" : "bad_request",
            },
            error.status === 404 ? 404 : 400,
          );
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not start email agent draft";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.post(
    "/api/v1/email/inboxes/:inboxId/compose-draft",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
      }
      const parsed = emailComposeDraftInputSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: parsed.error.message, code: "bad_request" },
          400,
        );
      }
      try {
        return c.json(
          await agentmailSettingsService.upsertEmailComposeDraft(
            auth.workspaceId,
            inboxId,
            parsed.data,
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError) {
          return c.json(
            {
              error: error.message,
              code: error.status === 404 ? "not_found" : "bad_request",
            },
            error.status === 404 ? 404 : 400,
          );
        }
        const message =
          error instanceof Error ? error.message : "Could not save compose draft";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.post(
    "/api/v1/email/inboxes/:inboxId/drafts/:draftId/send",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const draftId = decodeURIComponent(c.req.param("draftId"));
      try {
        return c.json(
          await agentmailSettingsService.sendAgentMailDraft(
            auth.workspaceId,
            inboxId,
            draftId,
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError) {
          return c.json(
            {
              error: error.message,
              code: error.status === 404 ? "not_found" : "bad_request",
            },
            error.status === 404 ? 404 : 400,
          );
        }
        const message =
          error instanceof Error ? error.message : "Could not send draft";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.delete("/api/v1/email/inboxes/:inboxId/drafts/:draftId", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "email:send")) return c.json(forbidden(), 403);
    const inboxId = decodeURIComponent(c.req.param("inboxId"));
    const draftId = decodeURIComponent(c.req.param("draftId"));
    try {
      return c.json(
        await agentmailSettingsService.deleteAgentMailDraft(
          auth.workspaceId,
          inboxId,
          draftId,
        ),
      );
    } catch (error) {
      if (error instanceof AgentMailApiError) {
        return c.json(
          {
            error: error.message,
            code: error.status === 404 ? "not_found" : "bad_request",
          },
          error.status === 404 ? 404 : 400,
        );
      }
      const message =
        error instanceof Error ? error.message : "Could not delete draft";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });
  app.patch(
    "/api/v1/email/inboxes/:inboxId/drafts/:draftId",
    zValidator("json", updateAgentMailDraftSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const draftId = decodeURIComponent(c.req.param("draftId"));
      try {
        return c.json(
          await agentmailSettingsService.updateAgentMailDraft(
            auth.workspaceId,
            inboxId,
            draftId,
            c.req.valid("json"),
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error ? error.message : "Could not update draft";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.post(
    "/api/v1/email/inboxes/:inboxId/drafts/:draftId/attachments",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const draftId = decodeURIComponent(c.req.param("draftId"));
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      if (
        bytes.byteLength === 0 ||
        bytes.byteLength > agentmailSettingsService.MAX_EMAIL_DRAFT_ATTACHMENT_BYTES
      ) {
        return c.json(
          {
            error: `Attachment must be between 1 byte and ${agentmailSettingsService.MAX_EMAIL_DRAFT_ATTACHMENT_BYTES} bytes`,
            code: "bad_request",
          },
          400,
        );
      }
      const filename = (c.req.header("X-Filename") ?? "").trim();
      if (!filename) {
        return c.json(
          { error: "X-Filename is required", code: "bad_request" },
          400,
        );
      }
      try {
        return c.json(
          await agentmailSettingsService.addAgentMailDraftAttachment(
            auth.workspaceId,
            inboxId,
            draftId,
            {
              bytes,
              filename,
              contentType: c.req.header("Content-Type"),
            },
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not attach file to draft";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.delete(
    "/api/v1/email/inboxes/:inboxId/drafts/:draftId/attachments/:attachmentId",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const draftId = decodeURIComponent(c.req.param("draftId"));
      const attachmentId = decodeURIComponent(c.req.param("attachmentId"));
      try {
        return c.json(
          await agentmailSettingsService.removeAgentMailDraftAttachment(
            auth.workspaceId,
            inboxId,
            draftId,
            attachmentId,
          ),
        );
      } catch (error) {
        if (error instanceof AgentMailApiError && error.status === 404) {
          return c.json({ error: error.message, code: "not_found" }, 404);
        }
        const message =
          error instanceof Error
            ? error.message
            : "Could not remove draft attachment";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.get("/api/v1/email/threads/by-display-id/:displayId", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "email:read") && !can(auth, "email:send")) {
      return c.json(forbidden(), 403);
    }
    const displayId = decodeURIComponent(c.req.param("displayId"));
    const metadata = await emailThreadsService.getEmailThreadByDisplayId(
      auth.workspaceId,
      displayId,
    );
    if (!metadata) {
      return c.json({ error: "Email thread not found", code: "not_found" }, 404);
    }
    return c.json(metadata);
  });
  app.get(
    "/api/v1/email/threads/by-display-id/:displayId/preview",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:read")) return c.json(forbidden(), 403);
      try {
        const preview = await agentmailSettingsService.getEmailThreadPreview(
          auth.workspaceId,
          decodeURIComponent(c.req.param("displayId")),
        );
        return preview
          ? c.json(preview)
          : c.json({ error: "Email thread not found", code: "not_found" }, 404);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Could not load the email";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.patch(
    "/api/v1/email/inboxes/:inboxId/threads/:threadKey/metadata",
    zValidator("json", updateEmailThreadMetadataSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const threadKey = decodeURIComponent(c.req.param("threadKey"));
      const patch = c.req.valid("json");
      try {
        if (isRestLeaderFirstWrite()) {
          const existing = await emailThreadsService.getEmailThreadByInboxKey(
            auth.workspaceId,
            inboxId,
            threadKey,
          );
          const threadId = existing?.id ?? newId();
          await commitRestEntityWrite({
            workspaceId: auth.workspaceId,
            entity: "email_thread",
            entityId: threadId,
            operation: "upsert",
            payload: buildEmailThreadRestPayload(
              threadId,
              inboxId,
              threadKey,
              patch,
            ),
          });
          const row = await emailThreadsService.getEmailThreadById(
            auth.workspaceId,
            threadId,
          );
          if (!row) {
            return c.json({ error: "Thread not found", code: "not_found" }, 404);
          }
          const { invalidateAgentMailMessageListCache } = await import(
            "../lib/agentmail-message-list-cache.js"
          );
          invalidateAgentMailMessageListCache(auth.workspaceId);
          if (patch.status) {
            void agentmailSettingsService.syncAgentMailEmailStatusLabel(
              auth.workspaceId,
              inboxId,
              threadKey,
              patch.status,
            );
          }
          return c.json(
            await emailThreadsService.toEmailThreadMetadata(
              auth.workspaceId,
              row,
            ),
          );
        }
        const row = await emailThreadsService.updateEmailThreadMetadata(
          auth.workspaceId,
          inboxId,
          threadKey,
          patch,
        );
        if (!row) {
          return c.json({ error: "Thread not found", code: "not_found" }, 404);
        }
        const dbRow = await emailThreadsService.getEmailThreadById(
          auth.workspaceId,
          row.id,
        );
        if (dbRow) {
          await recordEmailThreadRestSyncEvent(
            auth.workspaceId,
            dbRow,
            "upsert",
          );
        }
        if (patch.status) {
          void agentmailSettingsService.syncAgentMailEmailStatusLabel(
            auth.workspaceId,
            inboxId,
            threadKey,
            patch.status,
          );
        }
        return c.json(row);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Could not update email thread metadata";
        const code =
          message.endsWith("_NOT_FOUND") ? "not_found" : "bad_request";
        return c.json({ error: message, code }, code === "not_found" ? 404 : 400);
      }
    },
  );
  app.get(
    "/api/v1/email/inboxes/:inboxId/threads/:threadKey/comments",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:read") && !can(auth, "email:send")) {
        return c.json(forbidden(), 403);
      }
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const threadKey = decodeURIComponent(c.req.param("threadKey"));
      const comments = await emailThreadsService.listEmailThreadComments(
        auth.workspaceId,
        inboxId,
        threadKey,
      );
      return c.json({ comments });
    },
  );
  app.post(
    "/api/v1/email/inboxes/:inboxId/threads/:threadKey/comments",
    zValidator("json", createEmailThreadCommentSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const threadKey = decodeURIComponent(c.req.param("threadKey"));
      const input = c.req.valid("json");
      const actingUserId = await resolveActingUserId(auth);
      const authorUserId =
        input.author === "agent" ? null : actingUserId;
      if (isRestLeaderFirstWrite()) {
        const commentId = newId();
        await commitRestEntityWrite({
          workspaceId: auth.workspaceId,
          entity: "email_thread_comment",
          entityId: commentId,
          operation: "upsert",
          payload: buildEmailThreadCommentRestPayload(
            commentId,
            inboxId,
            threadKey,
            {
              body: input.body,
              author: input.author,
              authorUserId,
            },
          ),
        });
        const row = await emailThreadsService.getEmailThreadCommentRow(
          auth.workspaceId,
          commentId,
        );
        if (!row) {
          return c.json(
            { error: "Comment create failed", code: "internal" },
            500,
          );
        }
        return c.json(
          {
            id: row.id,
            emailThreadId: row.emailThreadId,
            body: row.body ?? "",
            author: row.author === "agent" ? "agent" : "user",
            authorUserId: row.authorUserId ?? null,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          },
          201,
        );
      }
      const comment = await emailThreadsService.createEmailThreadComment(
        auth.workspaceId,
        inboxId,
        threadKey,
        { body: input.body, author: input.author, authorUserId },
      );
      const dbRow = await emailThreadsService.getEmailThreadCommentRow(
        auth.workspaceId,
        comment.id,
      );
      if (dbRow) {
        await recordEmailThreadCommentRestSyncEvent(
          auth.workspaceId,
          dbRow,
          "upsert",
        );
      }
      return c.json(comment, 201);
    },
  );
  app.patch(
    "/api/v1/email/inboxes/:inboxId/threads/:threadKey/comments/:commentId",
    zValidator("json", updateEmailThreadCommentSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const threadKey = decodeURIComponent(c.req.param("threadKey"));
      const commentId = decodeURIComponent(c.req.param("commentId"));
      const body = c.req.valid("json").body;
      const existingForAuth =
        await emailThreadsService.getEmailThreadCommentRow(
          auth.workspaceId,
          commentId,
        );
      if (!existingForAuth || existingForAuth.deletedAt) {
        return c.json({ error: "Comment not found", code: "not_found" }, 404);
      }
      const actingUserId = await resolveActingUserId(auth);
      if (
        !emailThreadCommentClientMutationAllowed({
          author: existingForAuth.author,
          authorUserId: existingForAuth.authorUserId,
          actingUserId,
        })
      ) {
        return c.json(
          { error: "Comment not owned", code: "forbidden" },
          403,
        );
      }
      if (isRestLeaderFirstWrite()) {
        await commitRestEntityWrite({
          workspaceId: auth.workspaceId,
          entity: "email_thread_comment",
          entityId: commentId,
          operation: "upsert",
          payload: buildEmailThreadCommentRestPayload(
            commentId,
            inboxId,
            threadKey,
            { body },
          ),
        });
        const row = await emailThreadsService.getEmailThreadCommentRow(
          auth.workspaceId,
          commentId,
        );
        if (!row || row.deletedAt) {
          return c.json({ error: "Comment not found", code: "not_found" }, 404);
        }
        return c.json({
          id: row.id,
          emailThreadId: row.emailThreadId,
          body: row.body ?? "",
          author: row.author === "agent" ? "agent" : "user",
          authorUserId: row.authorUserId ?? null,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        });
      }
      const comment = await emailThreadsService.updateEmailThreadComment(
        auth.workspaceId,
        commentId,
        body,
      );
      if (!comment) {
        return c.json({ error: "Comment not found", code: "not_found" }, 404);
      }
      const dbRow = await emailThreadsService.getEmailThreadCommentRow(
        auth.workspaceId,
        commentId,
      );
      if (dbRow) {
        await recordEmailThreadCommentRestSyncEvent(
          auth.workspaceId,
          dbRow,
          "upsert",
        );
      }
      return c.json(comment);
    },
  );
  app.delete(
    "/api/v1/email/inboxes/:inboxId/threads/:threadKey/comments/:commentId",
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "email:send")) return c.json(forbidden(), 403);
      const inboxId = decodeURIComponent(c.req.param("inboxId"));
      const threadKey = decodeURIComponent(c.req.param("threadKey"));
      const commentId = decodeURIComponent(c.req.param("commentId"));
      const existing = await emailThreadsService.getEmailThreadCommentRow(
        auth.workspaceId,
        commentId,
      );
      if (!existing || existing.deletedAt) {
        return c.json({ error: "Comment not found", code: "not_found" }, 404);
      }
      const actingUserId = await resolveActingUserId(auth);
      if (
        !emailThreadCommentClientMutationAllowed({
          author: existing.author,
          authorUserId: existing.authorUserId,
          actingUserId,
        })
      ) {
        return c.json(
          { error: "Comment not owned", code: "forbidden" },
          403,
        );
      }
      if (isRestLeaderFirstWrite()) {
        await commitRestEntityWrite({
          workspaceId: auth.workspaceId,
          entity: "email_thread_comment",
          entityId: commentId,
          operation: "delete",
          payload: buildEmailThreadCommentRestPayload(
            commentId,
            inboxId,
            threadKey,
            {},
          ),
        });
        return c.json({ ok: true });
      }
      const deleted = await emailThreadsService.deleteEmailThreadComment(
        auth.workspaceId,
        commentId,
      );
      if (!deleted) {
        return c.json({ error: "Comment not found", code: "not_found" }, 404);
      }
      const dbRow = await emailThreadsService.getEmailThreadCommentRow(
        auth.workspaceId,
        commentId,
      );
      if (dbRow) {
        await recordEmailThreadCommentRestSyncEvent(
          auth.workspaceId,
          dbRow,
          "delete",
        );
      }
      return c.json({ ok: true });
    },
  );
}
