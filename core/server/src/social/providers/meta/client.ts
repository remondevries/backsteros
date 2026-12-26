import { createHmac } from "node:crypto";

/** Graph API version for every Meta call (bump here when Meta retires it). */
export const META_GRAPH_VERSION = "v26.0";
const GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
const TIMEOUT_MS = 25_000;

export class MetaApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "MetaApiError";
  }
}

type GraphErrorBody = {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    error_user_msg?: string;
  };
};

/** Map a Graph error to an HTTP status and a message people can act on. */
export function metaErrorFrom(status: number, body: GraphErrorBody | null): MetaApiError {
  const error = body?.error;
  const code = error?.code;
  const text = (error?.error_user_msg || error?.message || `Meta request failed (${status})`).trim();
  if (code === 190 || code === 102) {
    return new MetaApiError(
      401,
      "Facebook access expired or was removed. Reconnect in Settings → Facebook & Instagram.",
      "meta_token_expired",
    );
  }
  if (code === 10 || code === 200 || (code !== undefined && code >= 200 && code < 300)) {
    return new MetaApiError(403, `Meta refused: ${text}`, "meta_permission");
  }
  if (code === 4 || code === 17 || code === 32 || code === 613 || code === 80001) {
    return new MetaApiError(429, "Meta rate limit reached. Try again in a few minutes.", "meta_rate_limited");
  }
  if (status >= 500) return new MetaApiError(502, `Meta is unavailable: ${text}`, "meta_unavailable");
  return new MetaApiError(status === 404 ? 404 : 400, text, "meta_bad_request");
}

/** HMAC of the token with the app secret; Meta accepts it on every call. */
export function appSecretProof(token: string, appSecret: string): string {
  return createHmac("sha256", appSecret).update(token).digest("hex");
}

export type MetaAuth = { token: string; appSecret?: string | null };

type Params = Record<string, string | number | boolean | null | undefined>;

function withAuth(params: Params, auth: MetaAuth | null): URLSearchParams {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  if (auth) {
    search.set("access_token", auth.token);
    if (auth.appSecret) search.set("appsecret_proof", appSecretProof(auth.token, auth.appSecret));
  }
  return search;
}

export type MetaFile = { bytes: Uint8Array; contentType: string; filename: string };

async function send<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Params,
  auth: MetaAuth | null,
  file?: MetaFile,
): Promise<T> {
  const search = withAuth(params, auth);
  const url = `${GRAPH}/${path.replace(/^\/+/, "")}`;
  let response: Response;
  try {
    if (file) {
      // Multipart upload: the photo goes in `source`, the rest as fields.
      const form = new FormData();
      for (const [key, value] of search) form.set(key, value);
      form.set("source", new Blob([file.bytes as BlobPart], { type: file.contentType }), file.filename);
      // Uploads get an extra second per MB on top of the usual allowance.
      const extra = Math.ceil(file.bytes.byteLength / 1_000_000) * 1000;
      response = await fetch(url, { method: "POST", body: form, signal: AbortSignal.timeout(TIMEOUT_MS * 2 + extra) });
    } else {
      response =
        method === "POST"
          ? await fetch(url, {
              method,
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: search,
              signal: AbortSignal.timeout(TIMEOUT_MS),
            })
          : await fetch(`${url}?${search}`, { method, signal: AbortSignal.timeout(TIMEOUT_MS) });
    }
  } catch (error) {
    throw new MetaApiError(
      502,
      error instanceof Error && error.name === "TimeoutError" ? "Meta took too long to answer" : "Couldn't reach Meta",
      "meta_unreachable",
    );
  }
  const body = (await response.json().catch(() => null)) as (T & GraphErrorBody) | null;
  if (!response.ok || body?.error) throw metaErrorFrom(response.status, body);
  return (body ?? {}) as T;
}

export const metaGraph = {
  get: <T>(path: string, params: Params, auth: MetaAuth | null) => send<T>("GET", path, params, auth),
  post: <T>(path: string, params: Params, auth: MetaAuth | null) => send<T>("POST", path, params, auth),
  delete: <T>(path: string, params: Params, auth: MetaAuth | null) => send<T>("DELETE", path, params, auth),
  upload: <T>(path: string, params: Params, file: MetaFile, auth: MetaAuth | null) =>
    send<T>("POST", path, params, auth, file),
};

/** Permissions Firm asks for: Pages (posts, comments, insights) + Instagram. */
export const META_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_read_user_content",
  "pages_manage_posts",
  "pages_manage_engagement",
  "read_insights",
  "business_management",
  "instagram_basic",
  "instagram_content_publish",
  "instagram_manage_comments",
  "instagram_manage_insights",
  "instagram_manage_contents",
  "pages_messaging",
  "instagram_manage_messages",
  "pages_manage_metadata",
] as const;

/** Facebook Login dialog URL (Login for Business when a config id is set). */
export function metaDialogUrl(input: {
  appId: string;
  redirectUri: string;
  state: string;
  configId?: string | null;
}): string {
  const params = new URLSearchParams({
    client_id: input.appId,
    redirect_uri: input.redirectUri,
    state: input.state,
    response_type: "code",
  });
  if (input.configId) params.set("config_id", input.configId);
  else params.set("scope", META_SCOPES.join(","));
  return `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth?${params}`;
}
