import { z } from "zod";

import type {
  ChatResolvedMention,
  ChatThreadMessage,
  ChatThreadMessageSource,
  ChatThreadMessageSpeakerKind,
} from "./schemas.js";

/**
 * OS-224: sent to an agent's chat webhook when Remon adds an emoji reaction
 * to a message that agent wrote.
 *
 * Uses the regular `agent.chat.message` envelope so existing BacksterChat
 * routines handle it; `type: "reaction"` tells it apart.
 */
export const FIRM_CHAT_REACTION_WEBHOOK_TYPE = "reaction" as const;

export const firmChatReactionActorSchema = z.object({
  key: z.string(),
  kind: z.literal("user"),
  name: z.string().nullable(),
});
export type FirmChatReactionActor = z.infer<typeof firmChatReactionActorSchema>;

/** One entity the reacted-to message points at (email, task, thread, ...). */
export const firmChatReactionReferenceSchema = z.object({
  kind: z.string(),
  id: z.string().nullable(),
  displayId: z.string().nullable(),
  title: z.string().nullable().optional(),
  path: z.string().nullable().optional(),
});
export type FirmChatReactionReference = z.infer<
  typeof firmChatReactionReferenceSchema
>;

export type FirmChatReactionMessageMetadata = {
  speakerKind: ChatThreadMessageSpeakerKind | null;
  authorContactId: string | null;
  authorName: string | null;
  replyToMessageId: string | null;
  /** Resolved mentions and entity cards from the message. */
  references: FirmChatReactionReference[];
  /** Ids of `references` that are emails. */
  emailIds: string[];
  /** Ids of `references` that are email threads or conversations. */
  emailThreadIds: string[];
  cards: NonNullable<ChatThreadMessage["cards"]>;
  mentions: ChatResolvedMention[];
};

export const firmChatReactionFieldsSchema = z.object({
  type: z.literal(FIRM_CHAT_REACTION_WEBHOOK_TYPE),
  emoji: z.string(),
  action: z.literal("added"),
  threadId: z.string(),
  projectId: z.string().nullable(),
  actor: firmChatReactionActorSchema,
});
export type FirmChatReactionFields = z.infer<typeof firmChatReactionFieldsSchema>;

export type FirmChatReactionWebhookMessage = {
  id: string;
  /** Original body of the reacted-to message. */
  body: string;
  /**
   * What existing BacksterChat routines read: a plain description of the
   * reaction followed by the original body.
   */
  text: string;
  source: ChatThreadMessageSource;
  metadata: FirmChatReactionMessageMetadata;
};

export type FirmChatReactionWebhookEvent = FirmChatReactionFields & {
  event: "agent.chat.message";
  workspaceId: string;
  agentId: string;
  agentName: string;
  replyUrl: string;
  deliveryId: string;
  timestamp: string;
  message: FirmChatReactionWebhookMessage;
};
