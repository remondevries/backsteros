import assert from "node:assert/strict";
import { test } from "node:test";

import { blueskyChatMessage, blueskyConvoToConversation } from "./providers/bluesky/messages.js";
import { devnullDirectMessage, devnullRemoteToConversation } from "./providers/devnull/messages.js";
import { mastodonConversation, mastodonDirectMessage } from "./providers/mastodon/messages.js";

test("Bluesky convo: other member, last sender, unread", () => {
  const convo = blueskyConvoToConversation(
    {
      id: "c1",
      members: [{ did: "did:me" }, { did: "did:ana", handle: "ana.bsky.social", displayName: "Ana", avatar: "https://a" }],
      lastMessage: { id: "m1", text: "hey", sender: { did: "did:me" }, sentAt: "2026-12-26T10:00:00Z" },
      unreadCount: 3,
    },
    "did:me",
    "personal",
  );
  assert.equal(convo.participantName, "Ana");
  assert.equal(convo.participantHandle, "ana.bsky.social");
  assert.equal(convo.snippetFromMe, true);
  assert.equal(convo.unreadCount, 3);
  assert.equal(blueskyChatMessage({ id: "m2", text: "yo", sender: { did: "did:ana" } }, "did:me").fromMe, false);
});

test("Mastodon conversation is addressed by its conversation id and strips DM mentions", () => {
  const convo = mastodonConversation(
    {
      id: "9",
      unread: true,
      accounts: [{ id: "2", acct: "ana@fosstodon.org", display_name: "Ana" }],
      last_status: { id: "555", content: "<p>@ana hello</p>", account: { id: "2", acct: "ana@fosstodon.org" } },
    },
    "1",
    "personal",
  );
  assert.ok(convo);
  assert.equal(convo.id, "9");
  assert.equal(convo.participantHandle, "ana@fosstodon.org");
  assert.equal(convo.unreadCount, 1);
  assert.equal(mastodonConversation({ id: "x", last_status: null }, "1", "personal"), null);
  const message = mastodonDirectMessage({ id: "556", content: "<p>@ana@fosstodon.org thanks!</p>", account: { id: "1", acct: "me" } }, "1");
  assert.equal(message.text, "thanks!");
  assert.equal(message.fromMe, true);
});

test("dev-null remote uses the partner handle and skips org rooms", () => {
  const convo = devnullRemoteToConversation(
    {
      id: "uuid",
      partner: { id: 42, handle: "nuno", name: "Nuno" },
      last_message: { id: 7, user_id: 1, body: "ship it" },
      last_message_at: "2026-12-26T10:00:00Z",
      ahead: 2,
    },
    "1",
    "personal",
  );
  assert.ok(convo);
  assert.equal(convo.id, "nuno");
  assert.equal(convo.snippetFromMe, true);
  assert.equal(convo.unreadCount, 2);
  assert.equal(devnullRemoteToConversation({ id: "org", partner: null }, "1", "personal"), null);
  assert.equal(devnullDirectMessage({ id: 8, user_id: 42, body: "ok" }, "1").fromMe, false);
});
