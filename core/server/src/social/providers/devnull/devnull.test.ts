import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { describe, it } from "node:test";

import { socialFeedPostSchema, socialNotificationSchema } from "@backsteros/contracts";

import { DEVNULL_REDIRECT_URI, deviceFingerprint, generateDeviceKey, parseDevnullCallback, pkcePair, sshSign } from "./client.js";
import { devnullCommitId, devnullCommitToPost, devnullNotifications, devnullPostId, devnullToFeedPost } from "./service.js";

const ID = "0198f2a4-1c2b-7d3e-8f40-123456789abc";
const AUTHOR = { id: "devnull-account:u", userId: "u", name: "Remon", handle: "remon", avatarUrl: null, followersCount: 5 };

function readString(buffer: Buffer, offset: number) {
  const length = buffer.readUInt32BE(offset);
  return { value: buffer.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}
function sshString(value: Buffer | string) {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

describe("dev-null", () => {
  it("makes a fingerprint and PKCE pair the server's rules take", () => {
    assert.match(deviceFingerprint(generateDeviceKey()), /^SHA256:[A-Za-z0-9+/]{43}$/);
    const { verifier, challenge } = pkcePair();
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  });

  it("signs an SSHSIG blob that verifies with the device key", () => {
    const key = generateDeviceKey();
    const message = "1\nn\nGET\n/api/v1/me\n";
    const blob = Buffer.from(sshSign(key, "devnull-api", message), "base64");
    assert.equal(blob.subarray(0, 6).toString(), "SSHSIG");
    assert.equal(blob.readUInt32BE(6), 1);
    const namespace = readString(blob, readString(blob, 10).next);
    assert.equal(namespace.value.toString(), "devnull-api");
    const hash = readString(blob, readString(blob, namespace.next).next);
    assert.equal(hash.value.toString(), "sha512");
    const signature = readString(blob, hash.next).value;
    const raw = readString(signature, readString(signature, 0).next).value;
    const digest = createHash("sha512").update(message).digest();
    const signed = Buffer.concat([Buffer.from("SSHSIG"), sshString("devnull-api"), sshString(""), sshString("sha512"), sshString(digest)]);
    assert.ok(verify(null, signed, createPublicKey(createPrivateKey(key.privateKeyPem)), raw));
  });

  it("reads the return link and refuses others", () => {
    assert.deepEqual(parseDevnullCallback(`${DEVNULL_REDIRECT_URI}?code=abc&state=def`), { code: "abc", state: "def" });
    assert.throws(() => parseDevnullCallback("https://example.com/devnull/callback?code=a&state=b"), /return link/);
    assert.throws(() => parseDevnullCallback(`${DEVNULL_REDIRECT_URI}?error=access_denied&state=b`), /cancelled/);
    assert.throws(() => parseDevnullCallback("not a link"), /whole link/);
  });

  it("maps commits and notifications to Firm's shapes", () => {
    assert.equal(devnullCommitId(devnullPostId(ID)), ID);
    assert.equal(devnullCommitId("dev-null:../me"), null);
    const post = devnullToFeedPost(
      { id: ID, body: "shipped", created_at: "2026-12-26T10:00:00Z", stars_count: 3, replies_count: 2, starred: false, html_url: "https://dev-null.sh/@remon/x", images: [{ url: "https://img" }] },
      AUTHOR,
      "personal",
    );
    socialFeedPostSchema.parse(post);
    assert.equal(post.likeCount, 3);
    assert.equal(post.imageUrl, "https://img");
    const [reply, star] = devnullNotifications(
      [
        { id: "1", type: "replied", created_at: "2026-12-26T11:00:00Z", actor: { handle: "a", name: "A" }, commit: { id: ID, parent_id: ID, body: "nice" } },
        { id: "2", type: "starred", created_at: "2026-12-20T11:00:00Z", actor: { handle: "b" }, commit: { id: ID } },
      ],
      new Date("2026-12-26T12:00:00Z"),
    );
    socialNotificationSchema.parse(reply);
    assert.equal(reply!.reason, "reply");
    assert.equal(reply!.read, false);
    assert.equal(star!.reason, "like");
    assert.equal(star!.read, true);
  });
});

describe("dev-null explore", () => {
  it("maps someone else's commit with its author", () => {
    const post = devnullCommitToPost(
      { id: ID, body: "hello", starred: true, author: { handle: "nunomaduro", name: "Nuno", avatar_url: "https://a" } },
      { accountKind: "personal", ownHandle: "remon" },
    );
    socialFeedPostSchema.parse(post);
    assert.equal(post.authorHandle, "nunomaduro");
    assert.equal(post.viewerLiked, true);
    assert.equal(post.own, false);
  });
});
