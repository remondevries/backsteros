import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";

import {
  apnsConfigFromEnv,
  apnsHost,
  apnsJwt,
  dropDeadApnsToken,
  isDeadApnsToken,
  parseApnsPrivateKey,
  pushRouteForToken,
  resetApnsPushStateForTests,
  signApnsJwt,
} from "./apns-push.js";

function testP256Pem(): { pem: string; publicKey: ReturnType<typeof generateKeyPairSync>["publicKey"] } {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    pem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: pair.publicKey,
  };
}

test("parses a PEM whose newlines are literal \\\\n escapes", () => {
  const { pem } = testP256Pem();
  const escaped = pem.replace(/\n/g, "\\n");
  assert.equal(parseApnsPrivateKey(escaped).trim(), pem.trim());
});

test("parses a base64-encoded .p8", () => {
  const { pem } = testP256Pem();
  const encoded = Buffer.from(pem, "utf8").toString("base64");
  assert.equal(parseApnsPrivateKey(encoded).trim(), pem.trim());
});

test("signs an ES256 APNs JWT and reuses it for about 50 minutes", () => {
  resetApnsPushStateForTests();
  const { pem, publicKey } = testP256Pem();
  const nowMs = 1_700_000_000_000;
  const token = signApnsJwt({
    privateKey: pem,
    keyId: "KEY123",
    teamId: "TEAM123",
    nowMs,
  });
  const [headerPart, claimsPart, signaturePart] = token.split(".");
  assert.ok(headerPart && claimsPart && signaturePart);
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as {
    alg: string;
    kid: string;
  };
  const claims = JSON.parse(Buffer.from(claimsPart, "base64url").toString("utf8")) as {
    iss: string;
    iat: number;
  };
  assert.equal(header.alg, "ES256");
  assert.equal(header.kid, "KEY123");
  assert.equal(claims.iss, "TEAM123");
  assert.equal(claims.iat, Math.floor(nowMs / 1000));
  const signature = Buffer.from(signaturePart, "base64url");
  assert.equal(signature.length, 64);
  assert.equal(
    verify(
      "sha256",
      Buffer.from(`${headerPart}.${claimsPart}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      signature,
    ),
    true,
  );

  const first = apnsJwt({ privateKey: pem, keyId: "KEY123", teamId: "TEAM123", nowMs });
  const reused = apnsJwt({
    privateKey: pem,
    keyId: "KEY123",
    teamId: "TEAM123",
    nowMs: nowMs + 49 * 60 * 1000,
  });
  const refreshed = apnsJwt({
    privateKey: pem,
    keyId: "KEY123",
    teamId: "TEAM123",
    nowMs: nowMs + 51 * 60 * 1000,
  });
  assert.equal(reused, first);
  assert.notEqual(refreshed, first);
});

test("routes Expo tokens separately from sandbox and production APNs", () => {
  assert.equal(pushRouteForToken("ExponentPushToken[abc]", "ios"), "expo");
  assert.equal(pushRouteForToken("ExponentPushToken[abc]", "ios_apns"), "expo");
  assert.equal(pushRouteForToken("aa".repeat(32), "ios_apns_sandbox"), "apns_sandbox");
  assert.equal(pushRouteForToken("aa".repeat(32), "ios_apns"), "apns");
  assert.equal(apnsHost("sandbox"), "https://api.sandbox.push.apple.com");
  assert.equal(apnsHost("production"), "https://api.push.apple.com");
});

test("treats 410 and BadDeviceToken or Unregistered as dead tokens", async () => {
  assert.equal(isDeadApnsToken(410, "Unregistered"), true);
  assert.equal(isDeadApnsToken(400, "BadDeviceToken"), true);
  assert.equal(isDeadApnsToken(400, "Unregistered"), true);
  assert.equal(isDeadApnsToken(400, "BadTopic"), false);
  assert.equal(isDeadApnsToken(403, "InvalidProviderToken"), false);

  const deleted: string[] = [];
  const drop = async (token: string) => {
    deleted.push(token);
  };
  assert.equal(await dropDeadApnsToken(410, null, "dead-410", drop), true);
  assert.equal(await dropDeadApnsToken(400, "BadDeviceToken", "dead-bad", drop), true);
  assert.equal(await dropDeadApnsToken(400, "Unregistered", "dead-unreg", drop), true);
  assert.equal(await dropDeadApnsToken(403, "InvalidProviderToken", "keep", drop), false);
  assert.deepEqual(deleted, ["dead-410", "dead-bad", "dead-unreg"]);
});

test("missing APNs env is incomplete and does not throw", () => {
  assert.equal(apnsConfigFromEnv({}), null);
  assert.equal(
    apnsConfigFromEnv({
      APNS_KEY_ID: "KEY",
      APNS_TEAM_ID: "TEAM",
      APNS_BUNDLE_ID: "com.remondevries.firm.ios",
    }),
    null,
  );
});
