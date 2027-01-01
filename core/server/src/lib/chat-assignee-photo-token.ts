import {
  createCipheriv,
  createDecipheriv,
  createHmac,
} from "node:crypto";

/**
 * Opaque, expiring tokens for assignee photos shown to website visitors.
 *
 * The regular signed avatar URL carries the contact id and workspace id in clear
 * text. Visitors must not learn those, so this token encrypts them (AES-256-GCM).
 */

export type ChatAssigneePhotoPayload = {
  workspaceId: string;
  contactId: string;
  /** Unix seconds. */
  exp: number;
};

const TTL_SECONDS = 60 * 60;
/** Links stay identical within a slot so polling does not reload the image. */
const SLOT_SECONDS = 30 * 60;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function deriveKey(secret: string, purpose: "enc" | "iv"): Buffer {
  return createHmac("sha256", secret)
    .update(`chat-assignee-photo:v1:${purpose}`)
    .digest();
}

export function createChatAssigneePhotoToken(
  input: { workspaceId: string; contactId: string },
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const exp =
    Math.floor(nowSeconds / SLOT_SECONDS) * SLOT_SECONDS + TTL_SECONDS;
  const plain = JSON.stringify([input.workspaceId, input.contactId, exp]);
  // Derived from the plaintext: the same payload gives the same link, and an IV
  // never repeats for different payloads.
  const iv = createHmac("sha256", deriveKey(secret, "iv"))
    .update(plain)
    .digest()
    .subarray(0, IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(secret, "enc"), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function readChatAssigneePhotoToken(
  token: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): ChatAssigneePhotoPayload | null {
  if (token.length > 1024) return null;
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const decipher = createDecipheriv(
      "aes-256-gcm",
      deriveKey(secret, "enc"),
      raw.subarray(0, IV_BYTES),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const plain = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
    const [workspaceId, contactId, exp] = JSON.parse(plain) as unknown[];
    if (
      typeof workspaceId !== "string" ||
      typeof contactId !== "string" ||
      typeof exp !== "number" ||
      exp < nowSeconds
    ) {
      return null;
    }
    return { workspaceId, contactId, exp };
  } catch {
    return null;
  }
}
