/**
 * Shell chat threads (OS-150) — Remon sends; agent API key replies.
 */
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  answerChatThreadMessageInputSchema,
  createChatThreadMessageInputSchema,
  deleteChatThreadMessagesInputSchema,
  getOrCreateChatThreadInputSchema,
  getOrCreateFirmChatThreadInputSchema,
  updateFirmChatThreadInputSchema,
  markChatThreadMessagesReadInputSchema,
  createFirmChatMessageInputSchema,
  updateFirmChatMessageRecipientInputSchema,
  toggleChatThreadMessageReactionInputSchema,
  proactiveChatMessageInputSchema,
  updateChatThreadAgentStatusInputSchema,
  updateChatThreadMessageInputSchema,
} from "@backsteros/contracts";

import * as agentChat from "../services/agent-chat.js";
import * as firmChat from "../services/firm-chat.js";
import { fireFirmChatReactionWebhook } from "../services/firm-chat-reaction-webhook.js";
import * as chatAttachments from "../services/chat-attachments.js";
import {
  AGENT_SHELL_CHAT_SSE_EVENT,
  AGENT_SHELL_CHAT_STATUS_SSE_EVENT,
  subscribeAgentShellChatMessage,
  subscribeAgentShellChatStatus,
} from "../lib/agent-shell-chat-events.js";
import { MAX_CHAT_ATTACHMENT_BYTES } from "../lib/chat-attachment-content-type.js";
import {
  can,
  forbidden,
  getAuth,
  isAgentPersonaAuth,
  notFound,
} from "./route-helpers.js";

function canReadChat(auth: ReturnType<typeof getAuth>): boolean {
  return (
    can(auth, "chat:read") ||
    can(auth, "chat:write") ||
    can(auth, "settings:read")
  );
}

/** Owner / Access door keys only — never agent persona keys. */
function canSubscribeShellChatEvents(
  auth: ReturnType<typeof getAuth>,
): boolean {
  if (isAgentPersonaAuth(auth)) return false;
  return canReadChat(auth);
}

function canWriteUserMessage(auth: ReturnType<typeof getAuth>): boolean {
  if (isAgentPersonaAuth(auth)) return false;
  return can(auth, "chat:write") || can(auth, "settings:write");
}

function canWriteAgentReply(auth: ReturnType<typeof getAuth>): boolean {
  return isAgentPersonaAuth(auth) && Boolean(auth.apiKeyId);
}

function errorStatus(error: unknown): 400 | 403 | 404 | 409 {
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
  ) {
    const status = (error as { status: number }).status;
    if (status === 404) return 404;
    if (status === 403) return 403;
    if (status === 409) return 409;
  }
  return 400;
}

function errorCode(status: 400 | 403 | 404 | 409): string {
  if (status === 404) return "not_found";
  if (status === 403) return "forbidden";
  if (status === 409) return "conflict";
  return "bad_request";
}

export function registerAgentChatRoutes(app: Hono) {
  /**
   * Live shell DM hints for the desktop sidebar (owner SSE via agents door).
   * Agents posting replies cannot subscribe.
   */
  app.get("/api/v1/chat/threads/events", async (c) => {
    const auth = getAuth(c);
    if (!canSubscribeShellChatEvents(auth)) return c.json(forbidden(), 403);
    const workspaceId = auth.workspaceId;
    return streamSSE(c, async (stream) => {
      let closed = false;
      let pendingWrites = 0;
      const MAX_PENDING_WRITES = 16;
      const writeEvent = (event: string, data: unknown) => {
        if (closed || pendingWrites >= MAX_PENDING_WRITES) return;
        pendingWrites += 1;
        void stream
          .writeSSE({
            event,
            data: JSON.stringify(data),
          })
          .catch(() => {
            closed = true;
            unsubscribeMessage();
            unsubscribeStatus();
          })
          .finally(() => {
            pendingWrites = Math.max(0, pendingWrites - 1);
          });
      };
      const unsubscribeMessage = subscribeAgentShellChatMessage(
        workspaceId,
        (event) => {
          writeEvent(AGENT_SHELL_CHAT_SSE_EVENT, {
            threadId: event.threadId,
            agentId: event.agentId,
            message: event.message,
          });
        },
      );
      const unsubscribeStatus = subscribeAgentShellChatStatus(
        workspaceId,
        (event) => {
          writeEvent(AGENT_SHELL_CHAT_STATUS_SSE_EVENT, {
            threadId: event.threadId,
            agentId: event.agentId,
            state: event.state,
            at: event.at,
            pendingReplyAt: event.pendingReplyAt,
            label: event.label,
          });
        },
      );
      stream.onAbort(() => {
        closed = true;
        unsubscribeMessage();
        unsubscribeStatus();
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
      unsubscribeMessage();
      unsubscribeStatus();
    });
  });

  app.get("/api/v1/chat/threads", async (c) => {
    const auth = getAuth(c);
    if (!canReadChat(auth)) return c.json(forbidden(), 403);
    const agentId = c.req.query("agentId")?.trim() || undefined;
    const page = await agentChat.listChatThreads(auth.workspaceId, agentId);
    return c.json({ threads: page.threads, has_more: page.hasMore });
  });

  app.post("/api/v1/chat/threads", async (c) => {
    const auth = getAuth(c);
    if (!canWriteUserMessage(auth) && !canReadChat(auth)) {
      return c.json(forbidden(), 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = getOrCreateChatThreadInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid thread payload", code: "bad_request" },
        400,
      );
    }
    try {
      const thread = await agentChat.getOrCreateChatThread(
        auth.workspaceId,
        {
          agentId: parsed.data.agentId,
          projectId: parsed.data.projectId,
        },
      );
      return c.json(thread);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not open thread";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  app.get("/api/v1/chat/threads/:threadId", async (c) => {
    const auth = getAuth(c);
    if (!canReadChat(auth)) return c.json(forbidden(), 403);
    const thread = await agentChat.getChatThreadWithMessages(
      auth.workspaceId,
      c.req.param("threadId"),
    );
    if (!thread) return c.json(notFound("Thread"), 404);
    return c.json(thread);
  });

  app.get("/api/v1/chat/threads/:threadId/messages", async (c) => {
    const auth = getAuth(c);
    if (!canReadChat(auth)) return c.json(forbidden(), 403);
    const page = await agentChat.listChatThreadMessages(
      auth.workspaceId,
      c.req.param("threadId"),
    );
    if (!page) return c.json(notFound("Thread"), 404);
    return c.json({ messages: page.messages, has_more: page.hasMore });
  });

  app.post("/api/v1/chat/threads/:threadId/messages", async (c) => {
    const auth = getAuth(c);
    const asAgent = canWriteAgentReply(auth);
    const asUser = canWriteUserMessage(auth);
    if (!asAgent && !asUser) return c.json(forbidden(), 403);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = createChatThreadMessageInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid message payload", code: "bad_request" },
        400,
      );
    }

    try {
      const result = await agentChat.postChatThreadMessage(
        auth.workspaceId,
        c.req.param("threadId"),
        parsed.data.body,
        {
          apiKeyId: asAgent ? (auth.apiKeyId ?? null) : null,
          authorContactId: auth.contactId ?? null,
          authorName: asAgent ? null : "Remon",
        },
        undefined,
        {
          choices: parsed.data.choices,
          approval: parsed.data.approval,
          form: parsed.data.form,
          emailDraft: parsed.data.emailDraft,
          progress: parsed.data.progress,
          attachmentIds: parsed.data.attachmentIds,
          skipLinkPreviews: parsed.data.skipLinkPreviews,
          speakerKind: parsed.data.speakerKind,
          source: parsed.data.source,
          cards: parsed.data.cards,
          replyToMessageId: parsed.data.replyToMessageId ?? null,
        },
      );
      return c.json(result, 201);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not post message";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  /**
   * Upload a chat attachment (raw body + X-Filename). Link via `attachmentIds`
   * on the subsequent message POST. Owner or the agent for this thread.
   */
  app.post("/api/v1/chat/threads/:threadId/attachments", async (c) => {
    const auth = getAuth(c);
    const asAgent = canWriteAgentReply(auth);
    const asUser = canWriteUserMessage(auth);
    if (!asAgent && !asUser) return c.json(forbidden(), 403);

    const threadId = c.req.param("threadId");
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_CHAT_ATTACHMENT_BYTES) {
      return c.json(
        {
          error: "Attachment must be between 1 byte and 25 MB",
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
      const attachment = await chatAttachments.uploadChatThreadAttachment(
        auth.workspaceId,
        threadId,
        bytes,
        filename,
        c.req.header("Content-Type"),
        asAgent ? (auth.apiKeyId ?? null) : null,
      );
      return c.json(attachment, 201);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not upload attachment";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  app.get(
    "/api/v1/chat/threads/:threadId/attachments/:attachmentId",
    async (c) => {
      const auth = getAuth(c);
      if (!canReadChat(auth) && !canWriteAgentReply(auth)) {
        return c.json(forbidden(), 403);
      }
      let result: Awaited<
        ReturnType<typeof chatAttachments.getChatThreadAttachmentBytes>
      >;
      try {
        result = await chatAttachments.getChatThreadAttachmentBytes(
          auth.workspaceId,
          c.req.param("threadId"),
          c.req.param("attachmentId"),
          isAgentPersonaAuth(auth) ? (auth.apiKeyId ?? null) : null,
        );
      } catch (error) {
        const status = errorStatus(error);
        const message =
          error instanceof Error ? error.message : "Could not read attachment";
        return c.json({ error: message, code: errorCode(status) }, status);
      }
      if (!result) return c.json(notFound("Attachment"), 404);
      const { row, bytes } = result;
      const disposition =
        row.kind === "image" || row.kind === "pdf" ? "inline" : "attachment";
      const safeName = row.originalFilename.replace(/[^\w.\- ()[\]]+/g, "_");
      return new Response(Buffer.from(bytes), {
        status: 200,
        headers: {
          "content-type": row.contentType || "application/octet-stream",
          "content-length": String(bytes.byteLength),
          "content-disposition": `${disposition}; filename="${safeName}"`,
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=3600",
        },
      });
    },
  );

  /**
   * Answer assistant choices, approval, form, or email draft once — owner /
   * Access keys only. Records the answer and posts a normal user message
   * (webhook path unchanged). Agents get 403 (cannot send their own draft).
   */
  app.post(
    "/api/v1/chat/threads/:threadId/messages/:messageId/answer",
    async (c) => {
      const auth = getAuth(c);
      if (!canWriteUserMessage(auth)) return c.json(forbidden(), 403);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
      }
      const parsed = answerChatThreadMessageInputSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid answer payload", code: "bad_request" },
          400,
        );
      }
      const postAuth = {
        apiKeyId: null as string | null,
        authorContactId: auth.contactId ?? null,
        authorName: "Remon",
      };
      try {
        if ("decision" in parsed.data) {
          const result = await agentChat.answerChatThreadMessageApproval(
            auth.workspaceId,
            c.req.param("threadId"),
            c.req.param("messageId"),
            parsed.data.decision,
            parsed.data.note,
            postAuth,
            undefined,
            auth,
            parsed.data.approverCode,
            parsed.data.confirmNewPayee,
          );
          return c.json(result, 201);
        }
        if ("emailAction" in parsed.data) {
          const result = await agentChat.answerChatThreadMessageEmailDraft(
            auth.workspaceId,
            c.req.param("threadId"),
            c.req.param("messageId"),
            parsed.data.emailAction,
            parsed.data.edits,
            postAuth,
          );
          return c.json(result, 201);
        }
        if (!Array.isArray(parsed.data.values)) {
          const result = await agentChat.answerChatThreadMessageForm(
            auth.workspaceId,
            c.req.param("threadId"),
            c.req.param("messageId"),
            parsed.data.values,
            postAuth,
          );
          return c.json(result, 201);
        }
        const result = await agentChat.answerChatThreadMessageChoices(
          auth.workspaceId,
          c.req.param("threadId"),
          c.req.param("messageId"),
          parsed.data.values,
          postAuth,
        );
        return c.json(result, 201);
      } catch (error) {
        const status = errorStatus(error);
        const message =
          error instanceof Error ? error.message : "Could not answer message";
        return c.json({ error: message, code: errorCode(status) }, status);
      }
    },
  );

  /**
   * Agent-only: update own assistant message progress (and optional body).
   * SSE push only — never fires agent.chat.message webhook.
   */
  app.patch(
    "/api/v1/chat/threads/:threadId/messages/:messageId",
    async (c) => {
      const auth = getAuth(c);
      if (!canWriteAgentReply(auth) || !auth.apiKeyId) {
        return c.json(forbidden(), 403);
      }
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
      }
      const parsed = updateChatThreadMessageInputSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid update payload", code: "bad_request" },
          400,
        );
      }
      try {
        const result = await agentChat.updateChatThreadMessage(
          auth.workspaceId,
          c.req.param("threadId"),
          c.req.param("messageId"),
          {
            progress: parsed.data.progress,
            body: parsed.data.body,
          },
          { apiKeyId: auth.apiKeyId },
        );
        return c.json(result);
      } catch (error) {
        const status = errorStatus(error);
        const message =
          error instanceof Error ? error.message : "Could not update message";
        return c.json({ error: message, code: errorCode(status) }, status);
      }
    },
  );

  /** Soft-delete one message — owner / Access keys only. */
  app.delete(
    "/api/v1/chat/threads/:threadId/messages/:messageId",
    async (c) => {
      const auth = getAuth(c);
      if (!canWriteUserMessage(auth)) return c.json(forbidden(), 403);
      try {
        const ok = await agentChat.softDeleteChatThreadMessage(
          auth.workspaceId,
          c.req.param("threadId"),
          c.req.param("messageId"),
        );
        if (!ok) return c.json(notFound("Message"), 404);
        return c.body(null, 204);
      } catch (error) {
        const status = errorStatus(error);
        const message =
          error instanceof Error ? error.message : "Could not delete message";
        return c.json({ error: message, code: errorCode(status) }, status);
      }
    },
  );

  /** Soft-delete many messages — owner / Access keys only. */
  app.post("/api/v1/chat/threads/:threadId/messages/delete", async (c) => {
    const auth = getAuth(c);
    if (!canWriteUserMessage(auth)) return c.json(forbidden(), 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = deleteChatThreadMessagesInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid delete payload", code: "bad_request" },
        400,
      );
    }
    try {
      const result = await agentChat.softDeleteChatThreadMessages(
        auth.workspaceId,
        c.req.param("threadId"),
        parsed.data.messageIds,
      );
      return c.json(result);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not delete messages";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  /**
   * Agent working/idle presence for a shell DM thread.
   * Only the agent's own API key for that thread's agent.
   */
  app.post("/api/v1/chat/threads/:threadId/status", async (c) => {
    const auth = getAuth(c);
    if (!canWriteAgentReply(auth) || !auth.apiKeyId) {
      return c.json(forbidden(), 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = updateChatThreadAgentStatusInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid status payload", code: "bad_request" },
        400,
      );
    }
    try {
      const result = await agentChat.setChatThreadAgentStatus(
        auth.workspaceId,
        c.req.param("threadId"),
        parsed.data.state,
        { apiKeyId: auth.apiKeyId },
        parsed.data.label,
      );
      return c.json(result);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not update status";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  app.get("/api/v1/chat/firm/threads", async (c) => {
    const auth = getAuth(c);
    if (!canReadChat(auth)) return c.json(forbidden(), 403);
    const scopeRaw = c.req.query("scope")?.trim();
    const scope =
      scopeRaw === "global" || scopeRaw === "project" ? scopeRaw : undefined;
    if (scopeRaw && !scope) {
      return c.json({ error: "Invalid scope", code: "bad_request" }, 400);
    }
    const limitRaw = c.req.query("limit");
    const page = await firmChat.listFirmChatThreads(auth.workspaceId, {
      scope,
      projectId: c.req.query("projectId")?.trim() || undefined,
      limit: limitRaw ? Number(limitRaw) : undefined,
      cursor: c.req.query("cursor")?.trim() || undefined,
    });
    return c.json(page);
  });

  app.post("/api/v1/chat/firm/threads", async (c) => {
    const auth = getAuth(c);
    if (!canWriteUserMessage(auth) && !canReadChat(auth)) {
      return c.json(forbidden(), 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = getOrCreateFirmChatThreadInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid Firm thread payload", code: "bad_request" },
        400,
      );
    }
    try {
      const thread = await firmChat.getOrCreateFirmChatThread(auth.workspaceId, {
        scope: parsed.data.scope,
        projectId: parsed.data.projectId,
        title: parsed.data.title,
      });
      return c.json(thread);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not open Firm thread";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  app.patch("/api/v1/chat/threads/:threadId", async (c) => {
    const auth = getAuth(c);
    if (!canWriteUserMessage(auth)) return c.json(forbidden(), 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = updateFirmChatThreadInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid thread update", code: "bad_request" },
        400,
      );
    }
    try {
      const thread = await firmChat.updateFirmChatThread(
        auth.workspaceId,
        c.req.param("threadId"),
        parsed.data,
      );
      return c.json(thread);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not update thread";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  app.get("/api/v1/chat/firm/threads/:threadId/messages", async (c) => {
    const auth = getAuth(c);
    if (!canReadChat(auth)) return c.json(forbidden(), 403);
    const limitRaw = c.req.query("limit");
    const contextKind = c.req.query("contextKind")?.trim();
    let context: firmChat.FirmChatMessageContext | undefined;
    if (contextKind === "claude") {
      context = { kind: "claude" };
    } else if (contextKind === "webhook") {
      const contextId = c.req.query("contextId")?.trim();
      if (!contextId) {
        return c.json(
          { error: "contextId is required", code: "bad_request" },
          400,
        );
      }
      context = {
        kind: "webhook",
        id: contextId,
        contactId: c.req.query("contextContactId")?.trim() || null,
        name: c.req.query("contextName")?.trim() || null,
      };
    } else if (contextKind) {
      return c.json(
        { error: "contextKind must be claude or webhook", code: "bad_request" },
        400,
      );
    }
    const page = await firmChat.listFirmChatMessages(
      auth.workspaceId,
      c.req.param("threadId"),
      {
        limit: limitRaw ? Number(limitRaw) : undefined,
        cursor: c.req.query("cursor")?.trim() || undefined,
        context,
        q: c.req.query("q")?.trim().slice(0, 200) || undefined,
      },
    );
    if (!page) return c.json(notFound("Thread"), 404);
    return c.json({
      messages: page.messages,
      has_more: page.hasMore,
      nextCursor: page.nextCursor,
    });
  });

  app.post("/api/v1/chat/firm/threads/:threadId/messages", async (c) => {
    const auth = getAuth(c);
    const asAgent = canWriteAgentReply(auth);
    const asUser = canWriteUserMessage(auth);
    if (!asAgent && !asUser) return c.json(forbidden(), 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = createFirmChatMessageInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid message payload", code: "bad_request" },
        400,
      );
    }
    const speakerKind = asAgent
      ? "agent"
      : (parsed.data.speakerKind ?? "user");
    if (!asAgent && speakerKind === "agent") {
      return c.json(forbidden(), 403);
    }
    if (asAgent && parsed.data.speakerKind && parsed.data.speakerKind !== "agent") {
      return c.json(forbidden(), 403);
    }
    try {
      let authorName = parsed.data.authorName ?? (asAgent ? null : "Remon");
      if (asAgent && auth.apiKeyId) {
        const agent = await firmChat.resolveAgentForApiKey(
          auth.workspaceId,
          auth.apiKeyId,
        );
        authorName = agent.name;
      }
      const result = await firmChat.postFirmChatMessage(
        auth.workspaceId,
        c.req.param("threadId"),
        {
          body: parsed.data.body,
          speakerKind,
          source: parsed.data.source ?? "firm_chat",
          cards: parsed.data.cards ?? null,
          authorContactId: auth.contactId ?? null,
          authorName,
          replyToMessageId: parsed.data.replyToMessageId ?? null,
          attachmentIds: parsed.data.attachmentIds,
          recipient: parsed.data.recipientKind
            ? {
                recipientKind: parsed.data.recipientKind,
                recipientId: parsed.data.recipientId ?? null,
                recipientName: parsed.data.recipientName ?? null,
              }
            : null,
        },
      );
      return c.json(result, 201);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not post message";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  app.patch(
    "/api/v1/chat/firm/threads/:threadId/messages/:messageId",
    async (c) => {
      const auth = getAuth(c);
      if (!canWriteUserMessage(auth)) return c.json(forbidden(), 403);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
      }
      const parsed = updateFirmChatMessageRecipientInputSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid recipient payload", code: "bad_request" },
          400,
        );
      }
      try {
        const message = await firmChat.updateFirmChatMessageRecipient(
          auth.workspaceId,
          c.req.param("threadId"),
          c.req.param("messageId"),
          {
            recipientKind: parsed.data.recipientKind,
            recipientId: parsed.data.recipientId ?? null,
            recipientName: parsed.data.recipientName ?? null,
          },
        );
        return c.json(message);
      } catch (error) {
        const status = errorStatus(error);
        const message =
          error instanceof Error ? error.message : "Could not update recipient";
        return c.json({ error: message, code: errorCode(status) }, status);
      }
    },
  );

  app.delete(
    "/api/v1/chat/firm/threads/:threadId/messages/:messageId",
    async (c) => {
      const auth = getAuth(c);
      if (!canWriteUserMessage(auth)) return c.json(forbidden(), 403);
      try {
        const ok = await firmChat.deleteFirmChatMessage(
          auth.workspaceId,
          c.req.param("threadId"),
          c.req.param("messageId"),
        );
        if (!ok) return c.json(notFound("Message"), 404);
        return c.body(null, 204);
      } catch (error) {
        const status = errorStatus(error);
        const message =
          error instanceof Error ? error.message : "Could not delete message";
        return c.json({ error: message, code: errorCode(status) }, status);
      }
    },
  );

  app.post(
    "/api/v1/chat/threads/:threadId/messages/:messageId/reactions",
    async (c) => {
      const auth = getAuth(c);
      const isAgent = canWriteAgentReply(auth);
      const isOwner = canWriteUserMessage(auth);
      if (!isOwner && !isAgent) return c.json(forbidden(), 403);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
      }
      const parsed = toggleChatThreadMessageReactionInputSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid reaction payload", code: "bad_request" },
          400,
        );
      }
      try {
        const actor = {
          actorKey: isAgent ? `agent:${auth.apiKeyId ?? "bot"}` : "user",
          actorKind: isAgent ? ("agent" as const) : ("user" as const),
          actorName: isAgent ? null : "Remon",
        };
        const message = await firmChat.toggleFirmChatMessageReaction(
          auth.workspaceId,
          c.req.param("threadId"),
          c.req.param("messageId"),
          {
            emoji: parsed.data.emoji,
            ...actor,
            apiKeyId: isAgent ? (auth.apiKeyId ?? null) : null,
          },
        );
        // OS-224: tell the authoring bot about a user-added reaction.
        fireFirmChatReactionWebhook(
          auth.workspaceId,
          message,
          parsed.data.emoji,
          actor,
        );
        return c.json(message);
      } catch (error) {
        const status = errorStatus(error);
        const message =
          error instanceof Error ? error.message : "Could not toggle reaction";
        return c.json({ error: message, code: errorCode(status) }, status);
      }
    },
  );

  app.post("/api/v1/chat/threads/:threadId/messages/read", async (c) => {
    const auth = getAuth(c);
    if (!canWriteUserMessage(auth) && !canReadChat(auth)) {
      return c.json(forbidden(), 403);
    }
    if (isAgentPersonaAuth(auth)) return c.json(forbidden(), 403);
    let body: unknown = {};
    try {
      const text = await c.req.text();
      body = text ? JSON.parse(text) : {};
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = markChatThreadMessagesReadInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid read payload", code: "bad_request" }, 400);
    }
    try {
      const result = await firmChat.markChatThreadMessagesRead(
        auth.workspaceId,
        c.req.param("threadId"),
        parsed.data.messageIds,
      );
      return c.json(result);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not mark messages read";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  app.post("/api/v1/chat/proactive", async (c) => {
    const auth = getAuth(c);
    if (!canWriteAgentReply(auth) || !auth.apiKeyId) {
      return c.json(forbidden(), 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }
    const parsed = proactiveChatMessageInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid proactive payload", code: "bad_request" },
        400,
      );
    }
    try {
      const result = await firmChat.postProactiveChatMessage(auth.workspaceId, {
        apiKeyId: auth.apiKeyId,
        contactId: auth.contactId ?? null,
        body: parsed.data.body,
        threadId: parsed.data.threadId,
        projectId: parsed.data.projectId,
        cards: parsed.data.cards,
        title: parsed.data.title,
      });
      return c.json(result, 201);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not post wake-up";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });

  app.get("/api/v1/chat/messages/search", async (c) => {
    const auth = getAuth(c);
    if (!canReadChat(auth) && !can(auth, "search:query")) {
      return c.json(forbidden(), 403);
    }
    const q = c.req.query("q")?.trim() ?? "";
    if (!q) {
      return c.json({ error: "Query parameter q is required", code: "bad_request" }, 400);
    }
    const limitRaw = c.req.query("limit");
    try {
      const result = await firmChat.searchFirmChatMessages(auth.workspaceId, {
        q,
        projectId: c.req.query("projectId")?.trim() || undefined,
        threadId: c.req.query("threadId")?.trim() || undefined,
        limit: limitRaw ? Number(limitRaw) : undefined,
        cursor: c.req.query("cursor")?.trim() || undefined,
      });
      return c.json(result);
    } catch (error) {
      const status = errorStatus(error);
      const message =
        error instanceof Error ? error.message : "Could not search chat";
      return c.json({ error: message, code: errorCode(status) }, status);
    }
  });
}
