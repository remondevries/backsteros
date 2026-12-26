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

/** Addressed by Mastodon's conversation id; its newest post can be gone (deleted remotely), so threads build from the conversation. */
export function mastodonConversation(conversation: Conversation, ownAccountId: string, accountKind: AccountKind): SocialConversation | null {
  const last = conversation.last_status;
  if (!last) return null;
  const others = (conversation.accounts ?? []).filter(account => account.id !== ownAccountId);
  const first = others[0];
  const name = others.map(account => account.display_name?.trim() || account.username || account.acct).join(", ");
  const text = mastodonText(last.content);
  return {
    id: conversation.id,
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

async function findConversation(target: MastodonTarget, conversationId: string): Promise<Conversation> {
  if (!STATUS_ID.test(conversationId)) throw new MastodonApiError(400, "Not a conversation id", "bad_request");
  const conversations = await api<Conversation[]>(target, "GET", "/api/v1/conversations", { query: { limit: 40 } });
  const found = conversations.find(conversation => conversation.id === conversationId);
  if (!found?.last_status) throw new MastodonApiError(404, "That conversation is gone", "not_found");
  return found;
}

export async function getMastodonConversation(
  workspaceId: string,
  input: { accountKind: AccountKind; conversationId: string },
): Promise<SocialConversationMessages> {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  const conversation = await findConversation(target, input.conversationId);
  const last = conversation.last_status as Status;
  // The rest of the thread, when the server still has it.
  const context = await api<{ ancestors?: Status[]; descendants?: Status[] }>(target, "GET", `/api/v1/statuses/${last.id}/context`).catch(() => null);
  const thread = [...(context?.ancestors ?? []), last, ...(context?.descendants ?? [])].filter(item => item.visibility === "direct");
  if (conversation.unread) {
    await api(target, "POST", `/api/v1/conversations/${conversation.id}/read`).catch(() => undefined);
  }
  return { conversationId: input.conversationId, messages: thread.map(item => mastodonDirectMessage(item, target.account.accountId)) };
}

export async function sendMastodonDirectMessage(
  workspaceId: string,
  input: { accountKind: AccountKind; conversationId: string; replyToId?: string; text: string },
): Promise<SocialDirectMessage> {
  const target = await mastodonTargetFor(workspaceId, input.accountKind);
  const conversation = await findConversation(target, input.conversationId);
  const own = target.account.accountId;
  const address = (conversation.accounts ?? [])
    .filter(account => account.id !== own)
    .map(account => `@${account.acct}`)
    .join(" ");
  const replyTo = input.replyToId && STATUS_ID.test(input.replyToId) ? input.replyToId : conversation.last_status?.id;
  const status = address ? `${address} ${input.text}` : input.text;
  const post = (inReplyTo?: string) =>
    api<Status>(target, "POST", "/api/v1/statuses", { body: { status, visibility: "direct", ...(inReplyTo ? { in_reply_to_id: inReplyTo } : {}) } });
  // A reply to a post the server lost fails; send it as a new DM to the same people instead.
  const sent = await post(replyTo).catch((error: unknown) => {
    if (replyTo && error instanceof MastodonApiError && (error.status === 404 || error.status === 400)) return post();
    throw error;
  });
  return mastodonDirectMessage(sent, own);
}
