/**
 * Mastodon DMs: posts with "direct" visibility, grouped by the server into
 * conversations. A thread is the context of its newest post; a reply is a
 * direct post that mentions everyone in it.
 */
import type { SocialConversation, SocialConversationMessages, SocialConversationsList, SocialDirectMessage } from "@backsteros/contracts";

import { MastodonApiError, mastodonRequest } from "./client.js";
import { mastodonText } from "./service.js";
import { mastodonTargetFor, type AccountKind, type MastodonTarget } from "./store.js";

const STATUS_ID = /^[0-9]{1,30}$/;

type Account = { id: string; acct: string; username?: string; display_name?: string; avatar?: string };
type Status = {
  id: string;
  content?: string;
  created_at?: string;
  visibility?: string;
  account?: Account;
  mentions?: Array<{ id: string; acct: string }>;
  media_attachments?: Array<{ type?: string; url?: string; preview_url?: string }>;
};
type Conversation = { id: string; unread?: boolean; accounts?: Account[]; last_status?: Status | null };

const api = <T>(target: MastodonTarget, method: "GET" | "POST", path: string, options: Parameters<typeof mastodonRequest>[3] = {}) =>
  mastodonRequest<T>(target.instance, method, path, { ...options, token: target.token });

/** The thread is addressed by its newest post id: that's what Mastodon can expand into a conversation. */
export function mastodonConversation(conversation: Conversation, ownAccountId: string, accountKind: AccountKind): SocialConversation | null {
  const last = conversation.last_status;
  if (!last) return null;
  const others = (conversation.accounts ?? []).filter(account => account.id !== ownAccountId);
  const first = others[0];
  const name = others.map(account => account.display_name?.trim() || account.username || account.acct).join(", ");
  const text = mastodonText(last.content);
  return {
    id: last.id,
    platform: "mastodon",
    accountKind,
    participantId: first?.id ?? "",
    participantName: name || "Someone",
    participantHandle: others.length === 1 ? (first?.acct ?? null) : null,
    participantAvatarUrl: first?.avatar ?? null,
    snippet: text || (last.media_attachments?.length ? "Attachment" : null),
    snippetFromMe: last.account?.id === ownAccountId,
    updatedAt: last.created_at ?? new Date(0).toISOString(),
    unreadCount: conversation.unread ? 1 : 0,
  };
}

export function mastodonDirectMessage(status: Status, ownAccountId: string): SocialDirectMessage {
  const image = status.media_attachments?.find(media => media.type === "image");
  return {
    id: status.id,
    fromMe: status.account?.id === ownAccountId,
    // Drop the leading @mentions Mastodon needs to address a DM.
    text: mastodonText(status.content).replace(/^(@[\w.-]+(@[\w.-]+)?\s*)+/, ""),
    imageUrl: image?.url ?? image?.preview_url ?? null,
    createdAt: status.created_at ?? new Date(0).toISOString(),
  };
}

export async function listMastodonConversations(workspaceId: string, input: { accountKind: AccountKind }): Promise<SocialConversationsList> {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  const conversations = await api<Conversation[]>(target, "GET", "/api/v1/conversations", { query: { limit: 30 } });
  return {
    source: "live",
    platform: "mastodon",
    conversations: conversations.flatMap(conversation => mastodonConversation(conversation, target.account.accountId, input.accountKind) ?? []),
  };
}

export async function getMastodonConversation(
  workspaceId: string,
  input: { accountKind: AccountKind; conversationId: string },
): Promise<SocialConversationMessages> {
  if (!STATUS_ID.test(input.conversationId)) throw new MastodonApiError(400, "Not a conversation id", "bad_request");
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  const [status, context] = await Promise.all([
    api<Status>(target, "GET", `/api/v1/statuses/${input.conversationId}`),
    api<{ ancestors?: Status[]; descendants?: Status[] }>(target, "GET", `/api/v1/statuses/${input.conversationId}/context`),
  ]);
  const thread = [...(context.ancestors ?? []), status, ...(context.descendants ?? [])].filter(item => item.visibility === "direct");
  return { conversationId: input.conversationId, messages: thread.map(item => mastodonDirectMessage(item, target.account.accountId)) };
}

export async function sendMastodonDirectMessage(
  workspaceId: string,
  input: { accountKind: AccountKind; conversationId: string; replyToId?: string; text: string },
): Promise<SocialDirectMessage> {
  const replyTo = input.replyToId && STATUS_ID.test(input.replyToId) ? input.replyToId : input.conversationId;
  if (!STATUS_ID.test(replyTo)) throw new MastodonApiError(400, "Not a conversation id", "bad_request");
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  const previous = await api<Status>(target, "GET", `/api/v1/statuses/${replyTo}`);
  const own = target.account.accountId;
  const people = new Map<string, string>();
  if (previous.account && previous.account.id !== own) people.set(previous.account.id, previous.account.acct);
  for (const mention of previous.mentions ?? []) if (mention.id !== own) people.set(mention.id, mention.acct);
  const address = [...people.values()].map(acct => `@${acct}`).join(" ");
  const sent = await api<Status>(target, "POST", "/api/v1/statuses", {
    body: { status: address ? `${address} ${input.text}` : input.text, visibility: "direct", in_reply_to_id: replyTo },
  });
  return mastodonDirectMessage(sent, own);
}
