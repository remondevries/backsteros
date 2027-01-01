import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Hono } from "hono";

import { resetApiKeyRateLimitForTests } from "../lib/api-key-rate-limit.js";
import {
  createChatAssigneePhotoToken,
  readChatAssigneePhotoToken,
} from "../lib/chat-assignee-photo-token.js";

process.env.DATABASE_URL ??=
  "postgres://backsteros:backsteros@127.0.0.1:5433/backsteros_test";
process.env.AVATAR_URL_SIGNING_SECRET = "test-secret";

const { registerChatPublicRoutes } = await import("./chat-public-routes.js");
const service = await import("../services/chat-public-assignee.js");

const INBOX = "inboxIdentifier0000000001";
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const URL_ = "/api/v1/public/chat/assignee";

type Candidate = Awaited<
  ReturnType<import("../services/chat-public-assignee.js").ChatAssigneeDeps["findCandidates"]>
>[number];

/** Chatwoot double: conversation 7 belongs to OWNER, 8 to OTHER. */
function setup(options: { assignee?: Candidate["assignee"]; inboxId?: number; down?: boolean } = {}) {
  const chatwootCalls: string[] = [];
  const state = {
    assignee:
      options.assignee === undefined
        ? { contactId: "contact-secret-id", name: "Alex Doe", hasPhoto: true }
        : options.assignee,
    senders: [] as import("../services/chat-public-assignee.js").ChatReplySender[],
  };
  const app = new Hono();
  registerChatPublicRoutes(app, {
    resolveChatAssignee: (request) =>
      service.resolveChatAssignee(request, {
        findCandidates: async (id) =>
          id === 7 || id === 8
            ? [{ workspaceId: "ws-secret", conversationRowId: "row", inboxId: "3", chatwootBaseUrl: "https://cw.test/", assignee: state.assignee }]
            : [],
        listSenders: async () => state.senders,
        fetch: (async (input: unknown) => {
          const url = String(input);
          chatwootCalls.push(url);
          if (options.down) throw new Error("offline");
          const ok =
            url.endsWith(`/inboxes/${INBOX}/contacts/${OWNER}/conversations/7`) ||
            url.endsWith(`/inboxes/${INBOX}/contacts/${OTHER}/conversations/8`);
          return ok
            ? Response.json({ id: Number(url.split("/").pop()), inbox_id: options.inboxId ?? 3 })
            : Response.json({ error: "not found" }, { status: 404 });
        }) as typeof fetch,
      }),
    getAvatar: (async (ws: string, type: string, id: string) =>
      ws === "ws-secret" && type === "avatar_portal" && id === "contact-secret-id"
        ? { row: { contentType: "image/png" }, bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }
        : null) as never,
  });
  const ask = (body: unknown) =>
    app.request(URL_, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  return { app, ask, chatwootCalls, state };
}

beforeEach(() => {
  resetApiKeyRateLimitForTests();
  service.resetChatAssigneeCacheForTests();
});

test("the chat's owner gets only the assignee's name and photo", async () => {
  const { app, ask } = setup();
  const res = await ask({ inbox: INBOX, contactKey: OWNER, conversationId: 7 });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const text = await res.text();
  assert.doesNotMatch(text, /contact-secret-id|ws-secret/);
  const { assignee } = JSON.parse(text);
  assert.deepEqual(Object.keys(assignee).sort(), ["avatarPath", "name"]);
  assert.equal(assignee.name, "Alex Doe");

  const photo = await app.request(assignee.avatarPath);
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get("content-type"), "image/png");
});

test("wrong key, someone else's chat, missing key and unknown chat look identical", async () => {
  const { ask } = setup();
  // Prime the cache: the owner's access must not leak to other keys.
  assert.equal((await ask({ inbox: INBOX, contactKey: OWNER, conversationId: 7 })).status, 200);
  const bodies = new Set<string>();
  for (const body of [
    { inbox: INBOX, contactKey: OTHER, conversationId: 7 },
    { inbox: INBOX, contactKey: OWNER, conversationId: 8 },
    { inbox: INBOX, conversationId: 7 },
    { inbox: INBOX, contactKey: "", conversationId: 7 },
    { inbox: INBOX, contactKey: OWNER, conversationId: 999 },
    { inbox: INBOX, contactKey: "../../../../api/v1/x", conversationId: 7 },
    { inbox: INBOX, contactKey: OWNER, conversationId: "7" },
    "not json",
    "null",
  ]) {
    const res = await ask(body);
    assert.equal(res.status, 404, JSON.stringify(body));
    bodies.add(await res.text());
  }
  assert.equal(bodies.size, 1);
});

test("same chat number in a different Chatwoot inbox is refused", async () => {
  const { ask } = setup({ inboxId: 99 });
  assert.equal((await ask({ inbox: INBOX, contactKey: OWNER, conversationId: 7 })).status, 404);
});

test("assignment changes show on the next check without asking Chatwoot again", async () => {
  const { ask, chatwootCalls, state } = setup({ assignee: null });
  const body = { inbox: INBOX, contactKey: OWNER, conversationId: 7 };
  assert.deepEqual(await (await ask(body)).json(), { assignee: null, people: [], replies: {} });
  state.assignee = { contactId: "c2", name: "Sam", hasPhoto: false };
  assert.deepEqual(await (await ask(body)).json(), { assignee: { name: "Sam", avatarPath: null }, people: [], replies: {} });
  assert.equal(chatwootCalls.length, 1);
});

test("repeated requests and key guessing are rate limited", async () => {
  const { ask, chatwootCalls } = setup();
  const body = { inbox: INBOX, contactKey: OWNER, conversationId: 7 };
  for (let i = 0; i < 30; i += 1) assert.equal((await ask(body)).status, 200);
  const limited = await ask(body);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);

  let blocked = 0;
  for (let i = 0; i < 200; i += 1) {
    const res = await ask({ inbox: INBOX, contactKey: `guess-${String(i).padStart(20, "0")}`, conversationId: 7 });
    if (res.status === 429) blocked += 1;
  }
  assert.equal(chatwootCalls.length, 120);
  assert.equal(blocked, 81);
});

test("Chatwoot being down is not reported as a missing chat", async () => {
  const { ask } = setup({ down: true });
  assert.equal((await ask({ inbox: INBOX, contactKey: OWNER, conversationId: 7 })).status, 503);
});

test("photo links expire, stay stable between checks, and cannot be altered", async () => {
  const now = 1_800_000_000;
  const input = { workspaceId: "ws", contactId: "contact-secret-id" };
  const token = createChatAssigneePhotoToken(input, "s", now);
  assert.equal(createChatAssigneePhotoToken(input, "s", now + 15), token);
  assert.equal(readChatAssigneePhotoToken(token, "s", now)?.contactId, "contact-secret-id");
  assert.equal(readChatAssigneePhotoToken(token, "s", now + 3601), null);
  assert.equal(readChatAssigneePhotoToken(token, "other-secret", now), null);
  const raw = Buffer.from(token, "base64url");
  raw[raw.length - 1]! ^= 1;
  assert.equal(readChatAssigneePhotoToken(raw.toString("base64url"), "s", now), null);
  assert.doesNotMatch(Buffer.from(token, "base64url").toString("latin1"), /contact-secret/);
  assert.equal((await setup().app.request("/api/v1/public/chat/assignee-photo/garbage")).status, 404);
});

test("the personal photo is used only when there is no portal photo", async () => {
  const ask = async (available: string[]) => {
    const asked: string[] = [];
    const app = new Hono();
    registerChatPublicRoutes(app, {
      resolveChatAssignee: service.resolveChatAssignee,
      getAvatar: (async (_ws: string, type: string) => {
        asked.push(type);
        return available.includes(type)
          ? { row: { contentType: "image/png" }, bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }
          : null;
      }) as never,
    });
    const token = createChatAssigneePhotoToken({ workspaceId: "ws", contactId: "c" }, "test-secret");
    const res = await app.request(`/api/v1/public/chat/assignee-photo/${token}`);
    return { status: res.status, asked };
  };
  assert.deepEqual(await ask(["avatar_portal", "contact"]), { status: 200, asked: ["avatar_portal"] });
  assert.deepEqual(await ask(["contact"]), { status: 200, asked: ["avatar_portal", "contact"] });
  assert.equal((await ask([])).status, 404);
});

test("replies list who sent them, once per person and without ids", async () => {
  const { ask, state } = setup({ assignee: null });
  const alex = { contactId: "contact-secret-id", name: "Alex Doe", hasPhoto: true };
  const sam = { contactId: "other-secret-id", name: "Sam", hasPhoto: false };
  state.senders = [
    { messageId: "12", person: sam },
    { messageId: "11", person: alex },
    { messageId: "10", person: alex },
  ];
  const text = await (await ask({ inbox: INBOX, contactKey: OWNER, conversationId: 7 })).text();
  assert.doesNotMatch(text, /secret/);
  const body = JSON.parse(text);
  assert.deepEqual(body.people.map((p: { name: string }) => p.name), ["Sam", "Alex Doe"]);
  assert.deepEqual(body.replies, { 12: 0, 11: 1, 10: 1 });
});
