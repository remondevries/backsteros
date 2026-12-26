/**
 * Facebook Page and Instagram direct messages (Messenger Platform through the
 * Page token). Meta only allows a reply within 24 hours of the person's last message.
 */
import type { SocialConversation, SocialConversationMessages, SocialConversationsList, SocialDirectMessage } from "@backsteros/contracts";

import { MetaApiError, metaGraph } from "./client.js";
import { metaTargetFor, type AccountKind, type MetaPlatform, type MetaTarget } from "./store.js";

type Input = { platform: MetaPlatform; accountKind: AccountKind };
type Participant = { id: string; name?: string; username?: string };
type MessageNode = {
  id: string;
  message?: string;
  created_time?: string;
  from?: Participant;
  attachments?: { data?: Array<{ image_data?: { url?: string; preview_url?: string }; file_url?: string }> };
};
type ConversationNode = {
  id: string;
  updated_time?: string;
  unread_count?: number;
  participants?: { data?: Participant[] };
  messages?: { data?: MessageNode[] };
};

const CONVERSATION_ID = /^[A-Za-z0-9_:=-]{1,200}$/;

function ownIds(target: MetaTarget) {
  return new Set([target.pageId, target.objectId].filter(Boolean));
}

export function toConversation(node: ConversationNode, target: Pick<MetaTarget, "pageId" | "objectId">, input: Input): SocialConversation {
  const mine = new Set([target.pageId, target.objectId]);
  const other = node.participants?.data?.find(person => !mine.has(person.id)) ?? node.participants?.data?.[0];
  const last = node.messages?.data?.[0];
  return {
    id: node.id,
    platform: input.platform,
    accountKind: input.accountKind,
    participantId: other?.id ?? "",
    participantName: other?.name?.trim() || other?.username || "Someone",
    participantHandle: other?.username ?? null,
    snippet: last?.message?.trim() || (last?.attachments?.data?.length ? "Attachment" : null),
    snippetFromMe: Boolean(last?.from && mine.has(last.from.id)),
    updatedAt: node.updated_time ?? last?.created_time ?? new Date(0).toISOString(),
    unreadCount: node.unread_count ?? 0,
  };
}

export function toMessage(node: MessageNode, mine: ReadonlySet<string>): SocialDirectMessage {
  const attachment = node.attachments?.data?.[0];
  return {
    id: node.id,
    fromMe: Boolean(node.from && mine.has(node.from.id)),
    text: node.message ?? "",
    imageUrl: attachment?.image_data?.url ?? attachment?.image_data?.preview_url ?? null,
    createdAt: node.created_time ?? new Date(0).toISOString(),
  };
}

export async function listMetaConversations(workspaceId: string, input: Input): Promise<SocialConversationsList> {
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  const body = await metaGraph.get<{ data?: ConversationNode[] }>(
    `${target.pageId}/conversations`,
    {
      platform: input.platform === "instagram" ? "instagram" : "messenger",
      fields: "id,updated_time,unread_count,participants,messages.limit(1){message,created_time,from,attachments}",
      limit: 25,
    },
    target.auth,
  );
  return {
    source: "live",
    platform: input.platform,
    conversations: (body.data ?? []).map(node => toConversation(node, target, input)),
  };
}

export async function getMetaConversation(
  workspaceId: string,
  input: Input & { conversationId: string },
): Promise<SocialConversationMessages> {
  if (!CONVERSATION_ID.test(input.conversationId)) throw new MetaApiError(400, "Not a conversation id", "bad_request");
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  const body = await metaGraph.get<{ messages?: { data?: MessageNode[] } }>(
    input.conversationId,
    { fields: "messages.limit(40){id,message,created_time,from,attachments}" },
    target.auth,
  );
  const mine = ownIds(target);
  // Meta lists newest first; show oldest first like a chat.
  return {
    conversationId: input.conversationId,
    messages: (body.messages?.data ?? []).map(node => toMessage(node, mine)).reverse(),
  };
}

export async function sendMetaDirectMessage(
  workspaceId: string,
  input: Input & { recipientId: string; text: string },
): Promise<SocialDirectMessage> {
  if (!/^[0-9]{1,30}$/.test(input.recipientId)) throw new MetaApiError(400, "Not a recipient id", "bad_request");
  const target = await metaTargetFor(workspaceId, input.platform, input.accountKind);
  const sent = await metaGraph
    .post<{ message_id?: string }>(
      `${target.pageId}/messages`,
      {
        recipient: JSON.stringify({ id: input.recipientId }),
        messaging_type: "RESPONSE",
        message: JSON.stringify({ text: input.text }),
      },
      target.auth,
    )
    .catch((error: unknown) => {
      if (error instanceof MetaApiError && /window|24|outside/i.test(error.message)) {
        throw new MetaApiError(400, "Meta only allows a reply within 24 hours of their last message.", "meta_dm_window");
      }
      throw error;
    });
  return { id: sent.message_id ?? `sent:${Date.now()}`, fromMe: true, text: input.text, imageUrl: null, createdAt: new Date().toISOString() };
}
