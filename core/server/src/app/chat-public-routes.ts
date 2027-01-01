import type { Context, Hono } from "hono";

import { resolveAvatarContentType } from "../lib/avatar-content-type.js";
import { getAvatarUrlSigningSecret } from "../lib/avatar-signed-url.js";
import {
  createChatAssigneePhotoToken,
  readChatAssigneePhotoToken,
} from "../lib/chat-assignee-photo-token.js";
import {
  type ChatPerson,
  parseChatAssigneeRequest,
  resolveChatAssignee,
} from "../services/chat-public-assignee.js";
import { getAvatar } from "../services/crm-domain/avatars.js";
import { notFound } from "./route-helpers.js";

type ChatPublicDeps = {
  resolveChatAssignee: typeof resolveChatAssignee;
  getAvatar: typeof getAvatar;
};

/**
 * Routes for website visitors, without login (see the exemption in withAuth).
 * POST keeps the visitor's key out of URLs and request logs. The widget sends the
 * JSON as text/plain, so browsers skip the extra CORS preflight request.
 */
export function registerChatPublicRoutes(
  app: Hono,
  deps: ChatPublicDeps = { resolveChatAssignee, getAvatar },
) {
  const unknownChat = (c: Context) => c.json(notFound("Chat"), 404);

  app.post("/api/v1/public/chat/assignee", async (c) => {
    // Any site may call this: access depends on the visitor's key, not the origin.
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Cache-Control", "no-store");

    const request = parseChatAssigneeRequest(await c.req.text());
    if (!request) return unknownChat(c);

    const result = await deps.resolveChatAssignee(request);
    if (result.kind === "not_found") return unknownChat(c);
    if (result.kind === "rate_limited") {
      c.header("Retry-After", String(result.retryAfterSec));
      return c.json(
        { error: "Rate limit exceeded", code: "rate_limited" as const },
        429,
      );
    }
    if (result.kind === "unavailable") {
      return c.json(
        { error: "Chat is unavailable", code: "service_unavailable" as const },
        503,
      );
    }

    const secret = getAvatarUrlSigningSecret();
    // Only a name and photo leave core, never the contact id.
    const toPublic = (person: ChatPerson) => ({
      name: person.name,
      // A path, not a URL: PUBLIC_API_URL is a private address on cloud-core.
      // The caller resolves it against the host it used for this request.
      avatarPath:
        person.hasPhoto && secret
          ? `/api/v1/public/chat/assignee-photo/${createChatAssigneePhotoToken(
              { workspaceId: result.workspaceId, contactId: person.contactId },
              secret,
            )}`
          : null,
    });

    // `replies` maps Chatwoot message ids to an index in `people`.
    const indexByContact = new Map<string, number>();
    const people: ReturnType<typeof toPublic>[] = [];
    const replies: Record<string, number> = {};
    for (const { messageId, person } of result.senders) {
      let index = indexByContact.get(person.contactId);
      if (index === undefined) {
        index = people.push(toPublic(person)) - 1;
        indexByContact.set(person.contactId, index);
      }
      replies[messageId] = index;
    }
    return c.json({
      assignee: result.assignee ? toPublic(result.assignee) : null,
      people,
      replies,
    });
  });

  app.get("/api/v1/public/chat/assignee-photo/:token", async (c) => {
    const secret = getAvatarUrlSigningSecret();
    const payload = secret
      ? readChatAssigneePhotoToken(c.req.param("token"), secret)
      : null;
    if (!payload) return c.json(notFound("Photo"), 404);

    // Chat is the only public place that may fall back to the personal contact
    // photo (owner's decision, Jan 2027). Everywhere else clients see only the
    // portal photo.
    const { workspaceId, contactId } = payload;
    const photo =
      (await deps.getAvatar(workspaceId, "avatar_portal", contactId)) ??
      (await deps.getAvatar(workspaceId, "contact", contactId));
    if (!photo) return c.json(notFound("Photo"), 404);

    const remaining = Math.max(0, payload.exp - Math.floor(Date.now() / 1000));
    c.header(
      "Content-Type",
      resolveAvatarContentType(photo.row.contentType, photo.bytes),
    );
    c.header("Cache-Control", `private, max-age=${Math.min(1800, remaining)}`);
    // Uploads may be SVG: never let one run script when opened directly.
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    return c.body(Uint8Array.from(photo.bytes).buffer);
  });
}
