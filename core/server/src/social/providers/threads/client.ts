/** Threads Graph API client (the Threads use case of your Meta app). */

const GRAPH = "https://graph.threads.net/v1.0";
const TOKEN_HOST = "https://graph.threads.net";
const TIMEOUT_MS = 25_000;

/** Permissions Firm asks for. */
export const THREADS_SCOPES = [
  "threads_basic",
  "threads_content_publish",
  "threads_read_replies",
  "threads_manage_replies",
  "threads_manage_insights",
  "threads_delete",
  "threads_keyword_search",
  "threads_profile_discovery",
  "threads_manage_mentions",
] as const;

export class ThreadsApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ThreadsApiError";
  }
}

type ErrorBody = { error?: { message?: string; code?: number; error_user_msg?: string } };

export function threadsErrorFrom(status: number, body: ErrorBody | null): ThreadsApiError {
  const error = body?.error;
  const text = (error?.error_user_msg || error?.message || `Threads request failed (${status})`).trim();
  if (error?.code === 190 || status === 401) {
    return new ThreadsApiError(401, "Threads access expired or was removed. Connect again in Settings → Threads.", "threads_token_expired");
  }
  if (error?.code === 4 || error?.code === 17 || error?.code === 32 || status === 429) {
    return new ThreadsApiError(429, "Threads rate limit reached. Try again later.", "threads_rate_limited");
  }
  if (error?.code === 10 || error?.code === 200 || status === 403) {
    return new ThreadsApiError(403, `Threads refused: ${text}`, "threads_permission");
  }
  if (status >= 500) return new ThreadsApiError(502, `Threads is unavailable: ${text}`, "threads_unavailable");
  return new ThreadsApiError(status === 404 ? 404 : 400, text, "threads_bad_request");
}

type Params = Record<string, string | number | boolean | null | undefined>;

function search(params: Params, token: string | null) {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) out.set(key, String(value));
  }
  if (token) out.set("access_token", token);
  return out;
}

async function send<T>(method: "GET" | "POST" | "DELETE", url: string, params: Params, token: string | null): Promise<T> {
  const query = search(params, token);
  let response: Response;
  try {
    response =
      method === "POST"
        ? await fetch(url, {
            method,
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: query,
            signal: AbortSignal.timeout(TIMEOUT_MS),
          })
        : await fetch(`${url}?${query}`, { method, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new ThreadsApiError(
      502,
      error instanceof Error && error.name === "TimeoutError" ? "Threads took too long to answer" : "Couldn't reach Threads",
      "threads_unreachable",
    );
  }
  const body = (await response.json().catch(() => null)) as (T & ErrorBody) | null;
  if (!response.ok || body?.error) throw threadsErrorFrom(response.status, body);
  return (body ?? {}) as T;
}

const path = (value: string) => `${GRAPH}/${value.replace(/^\/+/, "")}`;

export const threadsGraph = {
  get: <T>(at: string, params: Params, token: string) => send<T>("GET", path(at), params, token),
  post: <T>(at: string, params: Params, token: string) => send<T>("POST", path(at), params, token),
  delete: <T>(at: string, params: Params, token: string) => send<T>("DELETE", path(at), params, token),
};

export function threadsAuthorizeUrl(input: { appId: string; redirectUri: string; state: string }): string {
  const params = new URLSearchParams({
    client_id: input.appId,
    redirect_uri: input.redirectUri,
    scope: THREADS_SCOPES.join(","),
    response_type: "code",
    state: input.state,
  });
  return `https://threads.net/oauth/authorize?${params}`;
}

/** Code → short-lived token → long-lived (60 days) token. */
export async function exchangeThreadsCode(input: {
  appId: string;
  appSecret: string;
  code: string;
  redirectUri: string;
}): Promise<{ token: string; userId: string; expiresIn: number | null }> {
  const short = await send<{ access_token: string; user_id: string | number }>(
    "POST",
    `${TOKEN_HOST}/oauth/access_token`,
    {
      client_id: input.appId,
      client_secret: input.appSecret,
      grant_type: "authorization_code",
      redirect_uri: input.redirectUri,
      // Threads may append "#_" to the code in the redirect.
      code: input.code.replace(/#_$/, ""),
    },
    null,
  );
  const long = await send<{ access_token: string; expires_in?: number }>(
    "GET",
    `${TOKEN_HOST}/access_token`,
    { grant_type: "th_exchange_token", client_secret: input.appSecret },
    short.access_token,
  );
  return { token: long.access_token, userId: String(short.user_id), expiresIn: long.expires_in ?? null };
}

/** Extend a long-lived token by 60 days (it must be at least a day old). */
export async function refreshThreadsToken(token: string): Promise<{ token: string; expiresIn: number | null }> {
  const body = await send<{ access_token: string; expires_in?: number }>(
    "GET",
    `${TOKEN_HOST}/refresh_access_token`,
    { grant_type: "th_refresh_token" },
    token,
  );
  return { token: body.access_token, expiresIn: body.expires_in ?? null };
}
