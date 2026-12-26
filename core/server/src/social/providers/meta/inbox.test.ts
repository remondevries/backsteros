import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

import { toConversation, toMessage } from "./messages.js";
import { mentionNotifications, mentionsIn, metaWebhookBaseUrl, metaWebhookVerifyToken } from "./webhook.js";

test("verify token is stable per app secret and differs between apps", () => {
  const a = metaWebhookVerifyToken("secret-one-1234567890");
  assert.equal(a, metaWebhookVerifyToken("secret-one-1234567890"));
  assert.notEqual(a, metaWebhookVerifyToken("secret-two-1234567890"));
  assert.match(a, /^[0-9a-f]{32}$/);
  // Signature format Meta uses, for reference against metaWebhookWorkspace.
  assert.match(`sha256=${createHmac("sha256", "s").update("{}").digest("hex")}`, /^sha256=[0-9a-f]{64}$/);
});

test("mentionsIn keeps only Instagram mention changes with numeric ids", () => {
  const found = mentionsIn({
    object: "instagram",
    entry: [
      {
        id: "1784",
        changes: [
          { field: "mentions", value: { media_id: "111", comment_id: "222" } },
          { field: "mentions", value: { media_id: "333" } },
          { field: "comments", value: { media_id: "444" } },
          { field: "mentions", value: { media_id: "../x" } },
        ],
      },
    ],
  });
  assert.deepEqual(found, [
    { igUserId: "1784", mediaId: "111", commentId: "222" },
    { igUserId: "1784", mediaId: "333", commentId: null },
  ]);
  assert.deepEqual(mentionsIn({ object: "page", entry: [] }), []);
});

test("mention notifications are replyable and unread for a day", () => {
  const now = new Date("2026-12-26T12:00:00Z");
  const [fresh, old] = mentionNotifications(
    [
      { id: "1:2", mediaId: "1", commentId: "2", username: null, text: "hi @me", permalink: "https://instagram.com/p/x", createdAt: "2026-12-26T10:00:00Z" },
      { id: "3:-", mediaId: "3", commentId: null, username: "ana", text: "", permalink: null, createdAt: "2026-12-20T10:00:00Z" },
    ],
    now,
  );
  assert.equal(fresh.id, "instagram:mention:1:2");
  assert.equal(fresh.reason, "mention");
  assert.equal(fresh.replyable, true);
  assert.equal(fresh.read, false);
  assert.equal(old.authorHandle, "ana");
  assert.equal(old.body, null);
  assert.equal(old.read, true);
});

test("conversation maps the other person and who sent the last message", () => {
  const conversation = toConversation(
    {
      id: "t_1",
      updated_time: "2026-12-26T09:00:00Z",
      unread_count: 2,
      participants: { data: [{ id: "page1", name: "Me" }, { id: "9001", name: "Ana", username: "ana" }] },
      messages: { data: [{ id: "m1", message: "Hello!", from: { id: "9001" } }] },
    },
    { pageId: "page1", objectId: "ig1" },
    { platform: "instagram", accountKind: "personal" },
  );
  assert.equal(conversation.participantId, "9001");
  assert.equal(conversation.participantName, "Ana");
  assert.equal(conversation.snippet, "Hello!");
  assert.equal(conversation.snippetFromMe, false);
  assert.equal(conversation.unreadCount, 2);
});

test("message marks own messages and picks up images", () => {
  const mine = new Set(["page1"]);
  assert.equal(toMessage({ id: "a", message: "yo", from: { id: "page1" } }, mine).fromMe, true);
  const image = toMessage({ id: "b", from: { id: "x" }, attachments: { data: [{ image_data: { url: "https://cdn/x.jpg" } }] } }, mine);
  assert.equal(image.fromMe, false);
  assert.equal(image.imageUrl, "https://cdn/x.jpg");
  assert.equal(image.text, "");
});

test("webhook address is a public https origin, else the agents door", () => {
  assert.equal(metaWebhookBaseUrl({ PUBLIC_API_URL: "http://127.0.0.1:8788" }), "https://agent.backsteros.com");
  assert.equal(metaWebhookBaseUrl({ CORE_PUBLIC_URL: "https://core.example.com/api" }), "https://core.example.com");
  assert.equal(metaWebhookBaseUrl({ CORE_PUBLIC_URL: "https://api.local.backsteros.local" }), "https://agent.backsteros.com");
  assert.equal(metaWebhookBaseUrl({}), "https://agent.backsteros.com");
});
