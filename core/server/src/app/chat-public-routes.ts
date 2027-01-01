import type { Context, Hono } from "hono";

import { resolveAvatarContentType } from "../lib/avatar-content-type.js";
import { getAvatarUrlSigningSecret } from "../lib/avatar-signed-url.js";
import {
  createChatAssigneePhotoToken,
  readChatAssigneePhotoToken,
} from "../lib/chat-assignee-photo-token.js";
import {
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
    if (!result.assignee) return c.json({ assignee: null });

    const secret = getAvatarUrlSigningSecret();
    // A path, not a URL: PUBLIC_API_URL is a private address on cloud-core. The
    // caller resolves it against the host it used for this request.
    const avatarPath =
      result.assignee.hasPhoto && secret
        ? `/api/v1/public/chat/assignee-photo/${createChatAssigneePhotoToken(
            {
              workspaceId: result.workspaceId,
              contactId: result.assignee.contactId,
            },
            secret,
          )}`
        : null;
    return c.json({ assignee: { name: result.assignee.name, avatarPath } });
  });

  app.get("/api/v1/public/chat/assignee-photo/:token", async (c) => {
    const secret = getAvatarUrlSigningSecret();
    const payload = secret
      ? readChatAssigneePhotoToken(c.req.param("token"), secret)
      : null;
    if (!payload) return c.json(notFound("Photo"), 404);

    const photo = await deps.getAvatar(
      payload.workspaceId,
      "avatar_portal",
      payload.contactId,
    );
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
