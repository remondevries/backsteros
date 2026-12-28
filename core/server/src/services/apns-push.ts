/**
 * Direct APNs sender for Firm iPhone tokens.
 * Uses Node http2 + an ES256 provider JWT. Never logs the private key or JWT.
 */
import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import http2 from "node:http2";

const JWT_REUSE_MS = 50 * 60 * 1000;
const APNS_PRODUCTION_HOST = "https://api.push.apple.com";
const APNS_SANDBOX_HOST = "https://api.sandbox.push.apple.com";

export type ApnsEnvironment = "production" | "sandbox";

export type PushRoute = "expo" | "apns" | "apns_sandbox";

export type ApnsSendResult = {
  status: number;
  reason: string | null;
};

type CachedJwt = {
  token: string;
  issuedAtMs: number;
  keyId: string;
  teamId: string;
};

let cachedJwt: CachedJwt | null = null;
let loggedMissingApnsEnv = false;

export function resetApnsPushStateForTests(): void {
  cachedJwt = null;
  loggedMissingApnsEnv = false;
}

function base64url(input: Buffer | string): string {
  const buffer = typeof input === "string" ? Buffer.from(input) : input;
  return buffer.toString("base64url");
}

/** Accept a PEM, a PEM with literal \\n escapes, or a base64-encoded .p8. */
export function parseApnsPrivateKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("APNS_PRIVATE_KEY is empty");
  const unescaped = trimmed.includes("\\n") ? trimmed.replace(/\\n/g, "\n") : trimmed;
  if (unescaped.includes("BEGIN")) return unescaped;
  const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
  if (decoded.includes("BEGIN")) return decoded;
  throw new Error("APNS_PRIVATE_KEY is not a PEM or base64 .p8");
}

export function apnsPrivateKeyObject(raw: string): KeyObject {
  return createPrivateKey(parseApnsPrivateKey(raw));
}

export function signApnsJwt(input: {
  privateKey: string;
  keyId: string;
  teamId: string;
  nowMs?: number;
}): string {
  const issuedAt = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const header = base64url(JSON.stringify({ alg: "ES256", kid: input.keyId }));
  const claims = base64url(JSON.stringify({ iss: input.teamId, iat: issuedAt }));
  const signingInput = `${header}.${claims}`;
  const signer = createSign("SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign({
    key: apnsPrivateKeyObject(input.privateKey),
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64url(signature)}`;
}

export function apnsJwt(input: {
  privateKey: string;
  keyId: string;
  teamId: string;
  nowMs?: number;
}): string {
  const nowMs = input.nowMs ?? Date.now();
  if (
    cachedJwt &&
    cachedJwt.keyId === input.keyId &&
    cachedJwt.teamId === input.teamId &&
    nowMs - cachedJwt.issuedAtMs < JWT_REUSE_MS
  ) {
    return cachedJwt.token;
  }
  const token = signApnsJwt({ ...input, nowMs });
  cachedJwt = {
    token,
    issuedAtMs: nowMs,
    keyId: input.keyId,
    teamId: input.teamId,
  };
  return token;
}

export function apnsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): {
  keyId: string;
  teamId: string;
  bundleId: string;
  privateKey: string;
} | null {
  const keyId = env.APNS_KEY_ID?.trim() ?? "";
  const teamId = env.APNS_TEAM_ID?.trim() ?? "";
  const bundleId = env.APNS_BUNDLE_ID?.trim() ?? "";
  const privateKey = env.APNS_PRIVATE_KEY?.trim() ?? "";
  if (!keyId || !teamId || !bundleId || !privateKey) return null;
  return { keyId, teamId, bundleId, privateKey };
}

export function logMissingApnsEnvOnce(): void {
  if (loggedMissingApnsEnv) return;
  loggedMissingApnsEnv = true;
  console.warn(
    "APNs push skipped: set APNS_KEY_ID, APNS_TEAM_ID, APNS_BUNDLE_ID, and APNS_PRIVATE_KEY",
  );
}

/** ExponentPushToken stays on Expo. Native tokens route by platform. */
export function pushRouteForToken(token: string, platform: string): PushRoute {
  if (token.trim().startsWith("ExponentPushToken")) return "expo";
  if (platform === "ios_apns_sandbox") return "apns_sandbox";
  if (platform === "ios_apns") return "apns";
  return "expo";
}

export function apnsHost(environment: ApnsEnvironment): string {
  return environment === "sandbox" ? APNS_SANDBOX_HOST : APNS_PRODUCTION_HOST;
}

export function isDeadApnsToken(status: number, reason: string | null): boolean {
  if (status === 410) return true;
  return status === 400 && (reason === "BadDeviceToken" || reason === "Unregistered");
}

/** Delete the stored token when Apple says it will never accept another push. */
export async function dropDeadApnsToken(
  status: number,
  reason: string | null,
  token: string,
  deleteToken: (token: string) => Promise<void>,
): Promise<boolean> {
  if (!isDeadApnsToken(status, reason)) return false;
  await deleteToken(token);
  return true;
}

export function apnsReason(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    return typeof parsed.reason === "string" ? parsed.reason : null;
  } catch {
    return null;
  }
}

export type ApnsAlert = {
  title: string;
  body: string;
  data: Record<string, unknown>;
};

export async function sendApnsAlert(input: {
  token: string;
  environment: ApnsEnvironment;
  alert: ApnsAlert;
  jwt: string;
  bundleId: string;
  connect?: typeof http2.connect;
}): Promise<ApnsSendResult> {
  const connect = input.connect ?? http2.connect;
  const client = connect(apnsHost(input.environment));
  const payload = JSON.stringify({
    aps: {
      alert: { title: input.alert.title, body: input.alert.body },
      sound: "default",
    },
    ...input.alert.data,
  });

  return await new Promise<ApnsSendResult>((resolve, reject) => {
    const request = client.request({
      ":method": "POST",
      ":path": `/3/device/${encodeURIComponent(input.token.trim())}`,
      authorization: `bearer ${input.jwt}`,
      "apns-topic": input.bundleId,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    });
    let status = 0;
    let body = "";
    const finish = (error?: Error) => {
      client.close();
      if (error) reject(error);
      else resolve({ status, reason: apnsReason(body) });
    };
    request.setEncoding("utf8");
    request.on("response", (headers) => {
      const raw = headers[":status"];
      status = typeof raw === "number" ? raw : Number(raw ?? 0);
    });
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => finish());
    request.on("error", (error) => finish(error));
    client.on("error", (error) => finish(error));
    request.end(payload);
  });
}
