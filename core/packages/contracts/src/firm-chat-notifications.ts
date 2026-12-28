export type FirmChatMessageNotificationPayload = {
  /** Stable dedupe key, scoped to the message so each message pushes once. */
  key: string;
  kind: "firm_chat_message";
  /** Same value as kind, for clients that read `type`. */
  type: "firm_chat_message";
  title: string;
  body: string;
  threadId: string;
  projectId?: string | null;
  messageId: string;
  authorName: string;
};

export function firmChatMessageNotificationKey(messageId: string): string {
  return `firm_chat_message:${messageId.trim()}`;
}

export function buildFirmChatMessageNotification(input: {
  messageId: string;
  threadId: string;
  projectId?: string | null;
  authorName: string;
  body: string;
}): FirmChatMessageNotificationPayload {
  const authorName = input.authorName.trim() || "Firm";
  return {
    key: firmChatMessageNotificationKey(input.messageId),
    kind: "firm_chat_message",
    type: "firm_chat_message",
    title: authorName,
    body: input.body,
    threadId: input.threadId,
    projectId: input.projectId ?? null,
    messageId: input.messageId,
    authorName,
  };
}
