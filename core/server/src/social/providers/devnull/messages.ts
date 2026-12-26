/** dev-null DMs ("remotes"): one thread per partner, addressed by their handle. */
import { randomUUID } from "node:crypto";

import type { SocialConversation, SocialConversationMessages, SocialConversationsList, SocialDirectMessage } from "@backsteros/contracts";

import { DevnullApiError, devnullRequest } from "./client.js";
import { devnullTargetFor, type AccountKind } from "./store.js";

const HANDLE = /^[A-Za-z0-9-]{1,39}$/;

type User = { id: number | string; handle: string; name?: string | null; avatar_url?: string | null };
type Message = {
  id: number | string;
  user_id?: number | string | null;
  body?: string | null;
  event?: string | null;
  created_at?: string;
  images?: Array<{ url?: string }>;
};
type Remote = {
  id: string;
  kind?: string;
  partner?: User | null;
  last_message?: Message | null;
  last_message_at?: string | null;
  ahead?: number | null;
};

export function devnullRemoteToConversation(remote: Remote, ownUserId: string, accountKind: AccountKind): SocialConversation | null {
  const partner = remote.partner;
  if (!partner?.handle) return null; // org rooms aren't DMs
  const last = remote.last_message;
  return {
    id: partner.handle,
    platform: "dev-null",
    accountKind,
    participantId: String(partner.id),
    participantName: partner.name?.trim() || partner.handle,
    participantHandle: partner.handle,
    participantAvatarUrl: partner.avatar_url ?? null,
    snippet: last?.body?.trim() || (last?.images?.length ? "Image" : null),
    snippetFromMe: last?.user_id != null && String(last.user_id) === ownUserId,
    updatedAt: remote.last_message_at ?? last?.created_at ?? new Date(0).toISOString(),
    unreadCount: remote.ahead ?? 0,
  };
}

export function devnullDirectMessage(message: Message, ownUserId: string): SocialDirectMessage {
  return {
    id: String(message.id),
    fromMe: message.user_id != null && String(message.user_id) === ownUserId,
    text: message.body ?? "",
    imageUrl: message.images?.[0]?.url ?? null,
    createdAt: message.created_at ?? new Date(0).toISOString(),
  };
}

function remotesError(error: unknown): never {
  if (error instanceof DevnullApiError && error.status === 404) {
    throw new DevnullApiError(404, "Remotes (dev-null DMs) aren't turned on for this account.", "remotes_disabled");
  }
  throw error;
}

function requireHandle(handle: string) {
  if (!HANDLE.test(handle)) throw new DevnullApiError(400, "Not a dev-null handle", "bad_request");
  return handle;
}

export async function listDevnullConversations(workspaceId: string, input: { accountKind: AccountKind }): Promise<SocialConversationsList> {
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  const body = await devnullRequest<{ data?: Remote[] }>(target.key, "GET", "/api/v1/remotes").catch(remotesError);
  return {
    source: "live",
    platform: "dev-null",
    conversations: (body.data ?? []).flatMap(remote => devnullRemoteToConversation(remote, target.account.userId, input.accountKind) ?? []),
  };
}

export async function getDevnullConversation(
  workspaceId: string,
  input: { accountKind: AccountKind; conversationId: string },
): Promise<SocialConversationMessages> {
  const handle = requireHandle(input.conversationId);
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  const body = await devnullRequest<{ data?: { messages?: Message[] }; messages?: Message[] }>(
    target.key,
    "GET",
    `/api/v1/remotes/@${handle}/messages`,
  ).catch(remotesError);
  const messages = (body.data?.messages ?? body.messages ?? []).filter(message => !message.event);
  await devnullRequest(target.key, "PUT", `/api/v1/remotes/@${handle}/read`).catch(() => undefined);
  return { conversationId: handle, messages: messages.map(message => devnullDirectMessage(message, target.account.userId)) };
}

export async function sendDevnullDirectMessage(
  workspaceId: string,
  input: { accountKind: AccountKind; conversationId: string; text: string },
): Promise<SocialDirectMessage> {
  const handle = requireHandle(input.conversationId);
  const target = await devnullTargetFor(workspaceId, input.accountKind);
  const sent = await devnullRequest<{ data?: Message } & Message>(target.key, "POST", `/api/v1/remotes/@${handle}/messages`, {
    body: { body: input.text, client_id: randomUUID() },
  }).catch(remotesError);
  return devnullDirectMessage(sent.data ?? sent, target.account.userId);
}
