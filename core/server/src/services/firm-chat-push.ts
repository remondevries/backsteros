import {
  buildFirmChatMessageNotification,
  type FirmChatMessageNotificationPayload,
} from "@backsteros/contracts";

import { notifyWorkspacePush } from "./push-inbox-triage.js";

const BODY_LIMIT = 180;

/** Strip light markdown and trim a chat body for a notification. */
export function firmChatNotificationBody(markdown: string): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>#-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "New message";
  if (text.length <= BODY_LIMIT) return text;
  return `${text.slice(0, BODY_LIMIT - 1).trimEnd()}…`;
}

/**
 * Push agent and handoff messages. Skip the user's own messages and the
 * Claude replies already on screen.
 */
export function shouldPushFirmChatMessage(input: {
  speakerKind: string;
  source: string;
}): boolean {
  if (input.speakerKind === "user") return false;
  if (input.source === "proactive_routine" || input.source === "grok_handoff") return true;
  return input.speakerKind === "agent";
}

export function firmChatPushPayload(input: {
  messageId: string;
  threadId: string;
  projectId: string | null;
  authorName: string | null;
  body: string;
}): FirmChatMessageNotificationPayload {
  return buildFirmChatMessageNotification({
    messageId: input.messageId,
    threadId: input.threadId,
    projectId: input.projectId,
    authorName: input.authorName?.trim() || "Firm",
    body: firmChatNotificationBody(input.body),
  });
}

/** Fire-and-forget. A push failure must not fail the chat write. */
export function fireFirmChatMessagePush(
  workspaceId: string,
  payload: FirmChatMessageNotificationPayload,
): void {
  void notifyWorkspacePush(workspaceId, payload).catch((error) => {
    console.warn(
      "firm chat push failed:",
      error instanceof Error ? error.message : error,
    );
  });
}
