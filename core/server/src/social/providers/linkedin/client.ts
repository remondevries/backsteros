/**
 * LinkedIn REST client (your own LinkedIn app). Versioned API: every call
 * sends Linkedin-Version and the Rest.li 2.0 protocol header.
 */

/** YYYYMM. LinkedIn supports a version for about a year: bump it here. */
export const LINKEDIN_VERSION = "202609";
const API = "https://api.linkedin.com";
const OAUTH = "https://www.linkedin.com/oauth/v2";
const TIMEOUT_MS = 25_000;

/** Share on LinkedIn + Sign In with LinkedIn (OpenID Connect). */
export const LINKEDIN_MEMBER_SCOPES = ["openid", "profile", "email", "w_member_social"] as const;
/** Community Management API, once LinkedIn approves it. */
export const LINKEDIN_ORGANIZATION_SCOPES = [
  "r_organization_social",
  "w_organization_social",
  "rw_organization_admin",
] as const;

export class LinkedInApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "LinkedInApiError";
  }
}

type ErrorBody = { message?: string; serviceErrorCode?: number; status?: number; error_description?: string; error?: string };

export function linkedInErrorFrom(status: number, body: ErrorBody | null): LinkedInApiError {
  const text = (body?.message || body?.error_description || body?.error || `LinkedIn request failed (${status})`).trim();
  if (status === 401) {
    return new LinkedInApiError(
      401,
      "LinkedIn access expired or was removed. Connect again in Settings → LinkedIn.",
      "linkedin_token_expired",
    );
  }
  if (status === 403) return new LinkedInApiError(403, `LinkedIn refused: ${text}`, "linkedin_permission");
  if (status === 429) {
    return new LinkedInApiError(429, "LinkedIn rate limit reached. Try again later.", "linkedin_rate_limited");
  }
  if (status >= 500) return new LinkedInApiError(502, `LinkedIn is unavailable: ${text}`, "linkedin_unavailable");
  return new LinkedInApiError(status === 404 ? 404 : 400, text, "linkedin_bad_request");
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 300) };
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = TIMEOUT_MS): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new LinkedInApiError(
      502,
      error instanceof Error && error.name === "TimeoutError" ? "LinkedIn took too long to answer" : "Couldn't reach LinkedIn",
      "linkedin_unreachable",
    );
  }
}

export type LinkedInResult<T> = { body: T; headers: Headers };

/** Versioned REST call (`/rest/...`) or the OpenID `/v2/userinfo`. */
export async function linkedInRequest<T>(
  token: string,
  method: "GET" | "POST" | "DELETE" | "PUT",
  path: string,
  body?: unknown,
): Promise<LinkedInResult<T>> {
  const response = await fetchWithTimeout(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "linkedin-version": LINKEDIN_VERSION,
      "x-restli-protocol-version": "2.0.0",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const parsed = await readBody(response);
  if (!response.ok) throw linkedInErrorFrom(response.status, parsed as ErrorBody | null);
  return { body: (parsed ?? {}) as T, headers: response.headers };
}

/** PUT image bytes to the upload URL LinkedIn handed out. */
export async function linkedInUpload(token: string, uploadUrl: string, bytes: Uint8Array, contentType: string) {
  const response = await fetchWithTimeout(uploadUrl, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": contentType },
    body: bytes as unknown as BodyInit,
  });
  if (!response.ok) throw linkedInErrorFrom(response.status, (await readBody(response)) as ErrorBody | null);
}

/** One part of a video upload (pre-signed URL); returns the part's ETag. */
export async function linkedInUploadPart(uploadUrl: string, bytes: Uint8Array): Promise<string> {
  const response = await fetchWithTimeout(
    uploadUrl,
    { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: bytes as unknown as BodyInit },
    60_000 + Math.ceil(bytes.byteLength / 1_000_000) * 1000,
  );
  if (!response.ok) throw linkedInErrorFrom(response.status, (await readBody(response)) as ErrorBody | null);
  const etag = response.headers.get("etag");
  if (!etag) throw new LinkedInApiError(502, "LinkedIn didn't confirm a video part", "linkedin_upload");
  return etag;
}

/** Code → access token (LinkedIn tokens last 60 days; no refresh for most apps). */
export async function exchangeLinkedInCode(input: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}): Promise<{ accessToken: string; expiresIn: number | null; scope: string | null; refreshToken: string | null }> {
  const response = await fetchWithTimeout(`${OAUTH}/accessToken`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      client_id: input.clientId,
      client_secret: input.clientSecret,
    }),
  });
  const body = (await readBody(response)) as
    | (ErrorBody & { access_token?: string; expires_in?: number; scope?: string; refresh_token?: string })
    | null;
  if (!response.ok || !body?.access_token) {
    throw linkedInErrorFrom(response.ok ? 400 : response.status, body);
  }
  return {
    accessToken: body.access_token,
    expiresIn: body.expires_in ?? null,
    scope: body.scope ?? null,
    refreshToken: body.refresh_token ?? null,
  };
}

export function linkedInAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes: readonly string[];
}): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    state: input.state,
    scope: input.scopes.join(" "),
  });
  return `${OAUTH}/authorization?${params}`;
}

/**
 * LinkedIn "little text": escape reserved characters so commentary posts as
 * written (otherwise `(`, `@`, `_` and friends can drop text), and turn
 * #words into LinkedIn hashtags so they stay clickable.
 */
export function escapeLinkedInText(text: string): string {
  const escaped = text.replace(/[\\|{}@[\]()<>#*_~]/g, (char) => `\\${char}`);
  return escaped.replace(
    /(^|[^\p{L}\p{N}\\])\\#([\p{L}\p{N}]+)/gu,
    (_, before: string, tag: string) => `${before}{hashtag|\\#|${tag}}`,
  );
}
