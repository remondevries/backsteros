/**
 * dev-null.sh client. There is no published API: this follows the server's own
 * code (github.com/dev-null-sh/dev-null.sh). Each request is signed with an
 * Ed25519 device key as an SSH signature (SSHSIG) over
 * "<timestamp>\n<nonce>\n<METHOD>\n<path and query>\n<body>".
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

export const DEVNULL_ORIGIN = "https://dev-null.sh";
/** The server only sends the code back to its app scheme or to the loopback address. */
export const DEVNULL_REDIRECT_URI = "http://127.0.0.1:47823/devnull/callback";
const APP_ID = "web:firm";
const APP_NAME = "Firm";
const USER_AGENT = "firm/1.0";
const TIMEOUT_MS = 25_000;
const API_NAMESPACE = "devnull-api";
const IMAGES_NAMESPACE = "devnull-api-images";

export class DevnullApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "DevnullApiError";
  }
}

type Failure = { code?: string; message?: string; errors?: Record<string, string[]> } | null;

export function devnullErrorFrom(status: number, body: Failure): DevnullApiError {
  const detail = Object.values(body?.errors ?? {})[0]?.[0] ?? body?.message?.trim();
  switch (body?.code) {
    case "invalid_grant":
      return new DevnullApiError(400, "That approval expired or was already used. Start Connect again.", "devnull_state");
    case "invalid_signature":
      return new DevnullApiError(401, "dev-null rejected Firm's signature. Connect again in Settings → Dev-null.", "devnull_token_expired");
    case "device_not_approved":
      return new DevnullApiError(401, "Firm's access to dev-null was removed. Connect again in Settings → Dev-null.", "devnull_token_expired");
    case "rate_limited":
      return new DevnullApiError(429, "dev-null rate limit reached. Try again in a minute.", "devnull_rate_limited");
    case "banned":
      return new DevnullApiError(403, "This dev-null account can't use the API.", "devnull_permission");
    case "commit_rules_required":
      return new DevnullApiError(403, "Post your first commit on dev-null.sh after reading the commit rules, then try again.", "devnull_permission");
  }
  const text = detail || `dev-null request failed (${status})`;
  if (status === 401) return new DevnullApiError(401, "Firm's access to dev-null was removed. Connect again in Settings → Dev-null.", "devnull_token_expired");
  if (status === 403) return new DevnullApiError(403, `dev-null refused: ${text}`, "devnull_permission");
  if (status === 404) return new DevnullApiError(404, text, "not_found");
  if (status === 422) return new DevnullApiError(400, text, "devnull_invalid");
  if (status === 429) return new DevnullApiError(429, "dev-null rate limit reached. Try again in a minute.", "devnull_rate_limited");
  if (status >= 500) return new DevnullApiError(502, `dev-null is unavailable: ${text}`, "devnull_unavailable");
  return new DevnullApiError(400, text, "devnull_bad_request");
}

// --- SSH wire format -------------------------------------------------------

function sshString(value: Uint8Array | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

export type DeviceKey = { privateKeyPem: string };

export function generateDeviceKey(): DeviceKey {
  const { privateKey } = generateKeyPairSync("ed25519");
  return { privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
}

function rawPublicKey(privateKey: KeyObject): Buffer {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  return Buffer.from(String(jwk.x), "base64url");
}

function publicKeyBlob(privateKey: KeyObject): Buffer {
  return Buffer.concat([sshString("ssh-ed25519"), sshString(rawPublicKey(privateKey))]);
}

/** OpenSSH's SHA256 fingerprint, as dev-null shows it under Settings → Devices. */
export function deviceFingerprint(key: DeviceKey): string {
  const blob = publicKeyBlob(createPrivateKey(key.privateKeyPem));
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** An SSHSIG signature (as `ssh-keygen -Y sign` makes), base64 without armor. */
export function sshSign(key: DeviceKey, namespace: string, message: string | Buffer): string {
  const privateKey = createPrivateKey(key.privateKeyPem);
  const digest = createHash("sha512").update(message).digest();
  const tail = Buffer.concat([sshString(namespace), sshString(""), sshString("sha512")]);
  const signed = Buffer.concat([Buffer.from("SSHSIG"), tail, sshString(digest)]);
  const signature = sign(null, signed, privateKey);
  const version = Buffer.alloc(4);
  version.writeUInt32BE(1);
  const blob = Buffer.concat([
    Buffer.from("SSHSIG"),
    version,
    sshString(publicKeyBlob(privateKey)),
    tail,
    sshString(Buffer.concat([sshString("ssh-ed25519"), sshString(signature)])),
  ]);
  return blob.toString("base64");
}

// --- Sign-in ---------------------------------------------------------------

export function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function devnullAuthorizeUrl(input: { fingerprint: string; challenge: string; state: string; deviceName: string }) {
  const params = new URLSearchParams({
    fingerprint: input.fingerprint,
    device_name: input.deviceName,
    app_id: APP_ID,
    app_name: APP_NAME,
    code_challenge: input.challenge,
    code_challenge_method: "S256",
    state: input.state,
    redirect_uri: DEVNULL_REDIRECT_URI,
  });
  return `${DEVNULL_ORIGIN}/mobile/authorize?${params}`;
}

/** Reads the link the browser ended on after approving: the code, or why there is none. */
export function parseDevnullCallback(link: string): { code: string; state: string } {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    throw new DevnullApiError(400, "Paste the whole link from your browser's address bar.", "bad_request");
  }
  if (`${url.origin}${url.pathname}` !== DEVNULL_REDIRECT_URI) {
    throw new DevnullApiError(400, "That isn't the dev-null return link. Paste the link that starts with http://127.0.0.1:47823.", "bad_request");
  }
  const error = url.searchParams.get("error");
  if (error) {
    throw new DevnullApiError(400, error === "access_denied" ? "The approval was cancelled on dev-null." : "dev-null didn't approve Firm. Try again.", "devnull_denied");
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state || code.length > 255) {
    throw new DevnullApiError(400, "The link has no approval code. Paste the whole link.", "bad_request");
  }
  return { code, state };
}

// --- Signed requests -------------------------------------------------------

export type DevnullImage = { bytes: Uint8Array; contentType: string; filename: string };

type Method = "GET" | "POST" | "PUT" | "DELETE";

export async function devnullRequest<T>(
  key: DeviceKey,
  method: Method,
  path: string,
  options: { body?: Record<string, unknown>; query?: Record<string, string | number | undefined>; images?: readonly DevnullImage[]; timeoutMs?: number } = {},
): Promise<T> {
  const url = new URL(path, DEVNULL_ORIGIN);
  if (url.origin !== DEVNULL_ORIGIN || !url.pathname.startsWith("/api/v1/")) {
    throw new DevnullApiError(400, "Refusing a request outside dev-null's API", "bad_request");
  }
  for (const [name, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const json = options.body ? JSON.stringify(options.body) : "";
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": USER_AGENT,
    "x-devnull-timestamp": timestamp,
    "x-devnull-nonce": nonce,
  };
  const head = [timestamp, nonce, method, `${url.pathname}${url.search}`];
  let body: BodyInit | undefined;
  if (options.images?.length) {
    // Images go as multipart: the JSON in a payload part, and the image hashes signed on their own line.
    const payload = json || "{}";
    const hashes = options.images.map(image => createHash("sha256").update(image.bytes).digest("hex")).join(",");
    headers["x-ssh-signature"] = sshSign(key, IMAGES_NAMESPACE, [...head, hashes, payload].join("\n"));
    const form = new FormData();
    form.set("payload", new Blob([payload], { type: "application/json" }), "payload.json");
    for (const image of options.images) {
      form.append("images[]", new Blob([image.bytes as BlobPart], { type: image.contentType }), image.filename);
    }
    body = form;
  } else {
    headers["content-type"] = "application/json";
    headers["x-ssh-signature"] = sshSign(key, API_NAMESPACE, [...head, json].join("\n"));
    body = json || undefined;
  }
  let response: Response;
  try {
    response = await fetch(url, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS) });
  } catch (error) {
    throw new DevnullApiError(
      502,
      error instanceof Error && error.name === "TimeoutError" ? "dev-null took too long to answer" : "Couldn't reach dev-null.sh",
      "devnull_unreachable",
    );
  }
  const parsed = (await response.json().catch(() => null)) as (T & Failure) | null;
  if (!response.ok) throw devnullErrorFrom(response.status, parsed);
  return (parsed ?? {}) as T;
}
