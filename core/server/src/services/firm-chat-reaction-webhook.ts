/**
 * OS-224: forward emoji reactions Remon adds on an agent's chat message to
 * that agent's webhook. Removal and agent-authored reactions are never sent.
 */
import { and, asc, desc, eq, isNull } from "drizzle-orm";

import {
  FIRM_CHAT_REACTION_WEBHOOK_TYPE,
  firmChatReactionFieldsSchema,
  type ChatResolvedMention,
  type ChatThreadMessage,
  type FirmChatReactionMessageMetadata,
  type FirmChatReactionReference,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import {
  agents,
  chatThreadMessages,
  chatThreads,
  contacts,
  projects,
} from "../db/schema.js";
import { shouldForwardAgentChatWebhookToCloud } from "../lib/agent-chat-cloud-forward.js";
import {
  AGENT_CHAT_WEBHOOK_EVENT,
  buildAgentChatReplyUrl,
  type AgentChatReactionWebhookPayload,
  type AgentChatWebhookMessage,
  type AgentChatWebhookProject,
} from "../lib/agent-chat-webhook.js";
import { newId } from "../lib/crypto.js";
import { logger } from "../lib/logger.js";
import { deliverAgentChatWebhook, toMessage } from "./agent-chat.js";
import { resolveChatMentionsInBody } from "./resolve-chat-mentions.js";

const CONTEXT_SCAN = 60;
const CONTEXT_LIMIT = 10;

type ReactionActor = {
  actorKey: string;
  actorKind: "user" | "agent";
  actorName?: string | null;
};

type ReactionAgent = {
  id: string;
  name: string;
  contactId: string | null;
  contactName: string | null;
  webhookUrl: string | null;
  webhookSecretCiphertext: string | null;
};

/** True when the message was written by a bot (including Firm Grok handoffs). */
export function isAgentAuthoredMessage(message: ChatThreadMessage): boolean {
  if (message.role !== "assistant") return false;
  return (
    message.speakerKind === "agent" ||
    message.source === "grok_handoff" ||
    message.source === "proactive_routine"
  );
}

function sameName(a: string | null | undefined, b: string | null | undefined) {
  const left = a?.trim().toLowerCase();
  return Boolean(left) && left === b?.trim().toLowerCase();
}

function pickAgent(
  roster: ReactionAgent[],
  message: ChatThreadMessage,
  threadAgentId: string | null,
): ReactionAgent | null {
  if (threadAgentId) {
    return roster.find((agent) => agent.id === threadAgentId) ?? null;
  }
  // Firm stores handoff replies with its own auth contact, so only the name counts.
  if (message.source !== "grok_handoff" && message.authorContactId) {
    const byContact = roster.find(
      (agent) => agent.contactId === message.authorContactId,
    );
    if (byContact) return byContact;
  }
  return (
    roster.find(
      (agent) =>
        sameName(agent.name, message.authorName) ||
        sameName(agent.contactName, message.authorName),
    ) ?? null
  );
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function collectReferences(
  message: ChatThreadMessage,
  mentions: ChatResolvedMention[],
): FirmChatReactionReference[] {
  const refs: FirmChatReactionReference[] = [];
  const seen = new Set<string>();
  const add = (ref: FirmChatReactionReference) => {
    if (!ref.id && !ref.displayId) return;
    const key = `${ref.kind}:${ref.displayId ?? ref.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  for (const mention of mentions) {
    add({
      kind: mention.kind,
      id: mention.id ?? null,
      displayId: mention.displayId ?? null,
      title: mention.title ?? null,
      path: mention.path ?? null,
    });
  }
  for (const card of message.cards ?? []) {
    const type = str(card.type);
    const displayId = str(card.displayId);
    const title = str(card.title);
    if (type === "entity") {
      add({ kind: str(card.kind) ?? "entity", id: str(card.entityId), displayId, title });
    } else if (type === "letter") {
      add({ kind: "letter", id: str(card.letterId), displayId, title });
    } else if (type === "meeting") {
      add({ kind: "meeting", id: str(card.meetingId), displayId, title });
    }
    for (const [field, kind] of [
      ["emailId", "email"],
      ["emailThreadId", "email_thread"],
      ["conversationId", "email_conversation"],
      ["replyToConversationId", "email_conversation"],
    ] as const) {
      const id = str(card[field]);
      if (id) add({ kind, id, displayId: null });
    }
  }
  const draftConversation = str(message.emailDraft?.replyToConversationId);
  if (draftConversation) {
    add({ kind: "email_conversation", id: draftConversation, displayId: null });
  }
  const resultConversation = str(message.emailDraftResult?.conversationId);
  if (resultConversation) {
    add({ kind: "email_conversation", id: resultConversation, displayId: null });
  }
  return refs;
}

function idsOf(refs: FirmChatReactionReference[], kinds: string[]): string[] {
  return [
    ...new Set(
      refs
        .filter((ref) => kinds.includes(ref.kind))
        .map((ref) => ref.id ?? ref.displayId!)
        .filter(Boolean),
    ),
  ];
}

function buildMetadata(
  message: ChatThreadMessage,
  mentions: ChatResolvedMention[],
): FirmChatReactionMessageMetadata {
  const references = collectReferences(message, mentions);
  return {
    speakerKind: message.speakerKind ?? null,
    authorContactId: message.authorContactId,
    authorName: message.authorName,
    replyToMessageId: message.replyToMessageId ?? null,
    references,
    emailIds: idsOf(references, ["email"]),
    emailThreadIds: idsOf(references, [
      "email_thread",
      "email_conversation",
    ]),
    cards: (message.cards ?? []).filter((card) => card.type !== "handoff-raw"),
    mentions,
  };
}

function toWebhookMessage(message: ChatThreadMessage): AgentChatWebhookMessage {
  return {
    id: message.id,
    role: message.role,
    text: message.body,
    createdAt: message.createdAt,
    ...(message.mentions?.length ? { mentions: message.mentions } : {}),
    ...(message.choices
      ? { choices: message.choices, choicesAnswer: message.choicesAnswer ?? null }
      : {}),
    ...(message.approval
      ? {
          approval: message.approval,
          approvalAnswer: message.approvalAnswer ?? null,
        }
      : {}),
    ...(message.form
      ? { form: message.form, formAnswer: message.formAnswer ?? null }
      : {}),
    ...(message.emailDraft
      ? {
          emailDraft: message.emailDraft,
          emailDraftResult: message.emailDraftResult ?? null,
        }
      : {}),
    ...(message.progress ? { progress: message.progress } : {}),
    ...(message.attachments?.length ? { attachments: message.attachments } : {}),
    ...(message.linkPreviews?.length
      ? { linkPreviews: message.linkPreviews }
      : {}),
    ...(message.reactions?.length ? { reactions: message.reactions } : {}),
    ...(message.replyToMessageId
      ? { replyToMessageId: message.replyToMessageId, replyTo: message.replyTo ?? null }
      : {}),
  };
}

function reactionText(actorName: string, emoji: string, body: string): string {
  return [
    `${actorName} reacted ${emoji} to your message below in Firm chat.`,
    "Treat this emoji as their reply to that message. If it asks for an action, do it and confirm in this thread.",
    "",
    body,
  ].join("\n");
}

/** Recent messages between Remon and this agent in the thread. */
async function agentContext(
  workspaceId: string,
  threadId: string,
  agent: ReactionAgent,
  bound: boolean,
): Promise<AgentChatWebhookMessage[]> {
  const rows = await db
    .select()
    .from(chatThreadMessages)
    .where(
      and(
        eq(chatThreadMessages.workspaceId, workspaceId),
        eq(chatThreadMessages.threadId, threadId),
        isNull(chatThreadMessages.deletedAt),
      ),
    )
    .orderBy(desc(chatThreadMessages.createdAt))
    .limit(bound ? CONTEXT_LIMIT : CONTEXT_SCAN);
  return rows
    .map((row) => toMessage(row))
    .filter((message) => {
      if (bound) return true;
      if (isAgentAuthoredMessage(message)) {
        return pickAgent([agent], message, null) != null;
      }
      return (
        message.speakerKind === "user" &&
        message.recipientKind === "webhook" &&
        (sameName(message.recipientName, agent.name) ||
          sameName(message.recipientName, agent.contactName))
      );
    })
    .slice(0, CONTEXT_LIMIT)
    .reverse()
    .map(toWebhookMessage);
}

/**
 * Dispatch a reaction webhook when `message` (the state after the toggle)
 * shows a user-added reaction on a bot message. Fire-and-forget.
 */
export function fireFirmChatReactionWebhook(
  workspaceId: string,
  message: ChatThreadMessage,
  emojiInput: string,
  actor: ReactionActor,
): void {
  if (actor.actorKind !== "user" || !isAgentAuthoredMessage(message)) return;
  const emoji = emojiInput.trim();
  const added = message.reactions?.some(
    (reaction) =>
      reaction.emoji === emoji &&
      reaction.actorKey === actor.actorKey &&
      reaction.actorKind === "user",
  );
  if (!added) return;
  void sendReactionWebhook(workspaceId, message, emoji, actor).catch(
    (error: unknown) => {
      logger.warn(
        {
          threadId: message.threadId,
          messageId: message.id,
          error: error instanceof Error ? error.message : String(error),
        },
        "firm chat reaction webhook failed",
      );
    },
  );
}

async function sendReactionWebhook(
  workspaceId: string,
  message: ChatThreadMessage,
  emoji: string,
  actor: ReactionActor,
): Promise<void> {
  const threadId = message.threadId;
  const [thread] = await db
    .select({
      agentId: chatThreads.agentId,
      projectId: chatThreads.projectId,
    })
    .from(chatThreads)
    .where(
      and(eq(chatThreads.workspaceId, workspaceId), eq(chatThreads.id, threadId)),
    )
    .limit(1);
  if (!thread) return;

  const roster = await db
    .select({
      id: agents.id,
      name: agents.name,
      contactId: agents.contactId,
      contactName: contacts.name,
      webhookUrl: agents.webhookUrl,
      webhookSecretCiphertext: agents.webhookSecretCiphertext,
    })
    .from(agents)
    .leftJoin(contacts, eq(contacts.id, agents.contactId))
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.enabled, true)))
    .orderBy(asc(agents.sortOrder), asc(agents.id));
  const agent = pickAgent(roster, message, thread.agentId);
  if (!agent) return;
  const webhookUrl = agent.webhookUrl?.trim() ?? "";
  if (!webhookUrl && !shouldForwardAgentChatWebhookToCloud()) {
    logger.warn(
      { agentId: agent.id, threadId },
      "firm chat reaction webhook skipped: no webhook URL",
    );
    return;
  }

  let project: AgentChatWebhookProject | undefined;
  if (thread.projectId) {
    const [row] = await db
      .select({ id: projects.id, key: projects.key, name: projects.name })
      .from(projects)
      .where(
        and(
          eq(projects.workspaceId, workspaceId),
          eq(projects.id, thread.projectId),
        ),
      )
      .limit(1);
    if (!row) return;
    project = row;
  }

  const mentions =
    message.mentions ??
    (message.body
      ? await resolveChatMentionsInBody(workspaceId, message.body)
      : []);
  const target: ChatThreadMessage = { ...message, mentions };
  const context = await agentContext(
    workspaceId,
    threadId,
    agent,
    Boolean(thread.agentId),
  );
  if (!context.some((entry) => entry.id === message.id)) {
    context.push(toWebhookMessage(target));
  }
  const actorName = actor.actorName?.trim() || null;
  const fields = firmChatReactionFieldsSchema.parse({
    type: FIRM_CHAT_REACTION_WEBHOOK_TYPE,
    emoji,
    action: "added",
    threadId,
    projectId: thread.projectId ?? null,
    actor: { key: actor.actorKey, kind: "user", name: actorName },
  });
  const payload: AgentChatReactionWebhookPayload = {
    event: AGENT_CHAT_WEBHOOK_EVENT,
    ...fields,
    workspaceId,
    agentId: agent.id,
    agentName: agent.name,
    replyUrl: buildAgentChatReplyUrl(threadId),
    message: {
      ...toWebhookMessage(target),
      text: reactionText(actorName ?? "Remon", emoji, message.body),
      body: message.body,
      source: message.source ?? "firm_chat",
      metadata: buildMetadata(message, mentions),
    },
    context,
    deliveryId: newId(),
    timestamp: new Date().toISOString(),
    ...(project ? { project } : {}),
  };
  const result = await deliverAgentChatWebhook(payload, {
    id: agent.id,
    webhookUrl: webhookUrl || "https://agent-chat.forward.local",
    webhookSecretCiphertext: agent.webhookSecretCiphertext ?? null,
  });
  if (!result.ok) {
    logger.warn(
      { agentId: agent.id, threadId, error: result.error },
      "firm chat reaction webhook delivery failed",
    );
  }
}
