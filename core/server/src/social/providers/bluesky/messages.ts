/** Bluesky DMs through the chat service (needs an app password with DM access). */
import type { SocialConversation, SocialConversationMessages, SocialConversationsList, SocialDirectMessage } from "@backsteros/contracts";

import { BlueskyApiError, type BlueskyClient } from "./client.js";
import { blueskyClientFor, type AccountKind } from "./store.js";

const CHAT = { "atproto-proxy": "did:web:api.bsky.chat#bsky_chat" };
const CONVO_ID = /^[A-Za-z0-9_-]{1,100}$/;

type Member = { did: string; handle?: string; displayName?: string; avatar?: string };
type Message = { $type?: string; id: string; text?: string; sender?: { did: string }; sentAt?: string };
type Convo = { id: string; members?: Member[]; lastMessage?: Message; unreadCount?: number };

function chatError(error: unknown): never {
  if (error instanceof BlueskyApiError && (error.status === 401 || /scope|chat|not.?enabled/i.test(error.message))) {
    throw new BlueskyApiError(
      403,
      "Bluesky didn't allow access to your DMs. Make a new app password with \"Allow access to your direct messages\" on, and reconnect Bluesky.",
      "bluesky_dm_scope",
    );
  }
  throw error;
}

export function blueskyConvoToConversation(convo: Convo, ownDid: string, accountKind: AccountKind): SocialConversation {
  const other = convo.members?.find(member => member.did !== ownDid) ?? convo.members?.[0];
  const last = convo.lastMessage;
  return {
    id: convo.id,
    platform: "bluesky",
    accountKind,
    participantId: other?.did ?? "",
    participantName: other?.displayName?.trim() || other?.handle || "Someone",
    participantHandle: other?.handle ?? null,
    participantAvatarUrl: other?.avatar ?? null,
    snippet: last?.text?.trim() || (last ? "Message" : null),
    snippetFromMe: last?.sender?.did === ownDid,
    updatedAt: last?.sentAt ?? new Date(0).toISOString(),
    unreadCount: convo.unreadCount ?? 0,
  };
}

export function blueskyChatMessage(message: Message, ownDid: string): SocialDirectMessage {
  return {
    id: message.id,
    fromMe: message.sender?.did === ownDid,
    text: message.text ?? "",
    imageUrl: null,
    createdAt: message.sentAt ?? new Date(0).toISOString(),
  };
}

async function client(workspaceId: string, accountKind: AccountKind): Promise<BlueskyClient> {
  return blueskyClientFor(workspaceId, accountKind);
}

export async function listBlueskyConversations(workspaceId: string, input: { accountKind: AccountKind }): Promise<SocialConversationsList> {
  const bsky = await client(workspaceId, input.accountKind);
  const body = await bsky.get<{ convos?: Convo[] }>("chat.bsky.convo.listConvos", { limit: 30 }, CHAT).catch(chatError);
  return {
    source: "live",
    platform: "bluesky",
    conversations: (body.convos ?? []).map(convo => blueskyConvoToConversation(convo, bsky.did, input.accountKind)),
  };
}

export async function getBlueskyConversation(
  workspaceId: string,
  input: { accountKind: AccountKind; conversationId: string },
): Promise<SocialConversationMessages> {
  if (!CONVO_ID.test(input.conversationId)) throw new BlueskyApiError(400, "Not a conversation id", "bad_request");
  const bsky = await client(workspaceId, input.accountKind);
  const body = await bsky
    .get<{ messages?: Message[] }>("chat.bsky.convo.getMessages", { convoId: input.conversationId, limit: 50 }, CHAT)
    .catch(chatError);
  const messages = (body.messages ?? [])
    .filter(message => message.$type !== "chat.bsky.convo.defs#deletedMessageView")
    .map(message => blueskyChatMessage(message, bsky.did))
    .reverse();
  // Mark read; a failure here shouldn't hide the thread.
  await bsky.post("chat.bsky.convo.updateRead", { convoId: input.conversationId }, CHAT).catch(() => undefined);
  return { conversationId: input.conversationId, messages };
}

export async function sendBlueskyDirectMessage(
  workspaceId: string,
  input: { accountKind: AccountKind; conversationId: string; text: string },
): Promise<SocialDirectMessage> {
  if (!CONVO_ID.test(input.conversationId)) throw new BlueskyApiError(400, "Not a conversation id", "bad_request");
  if (input.text.length > 1000) throw new BlueskyApiError(400, "Bluesky DMs are at most 1000 characters", "too_long");
  const bsky = await client(workspaceId, input.accountKind);
  const sent = await bsky
    .post<Message>("chat.bsky.convo.sendMessage", { convoId: input.conversationId, message: { text: input.text } }, CHAT)
    .catch(chatError);
  return blueskyChatMessage(sent, bsky.did);
}
