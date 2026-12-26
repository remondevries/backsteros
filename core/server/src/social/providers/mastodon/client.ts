/** Mastodon REST client (any server; `instance` is a validated hostname). */

const TIMEOUT_MS = 25_000;
export const MASTODON_SCOPES = ["read", "write"] as const;

export class MastodonApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "MastodonApiError";
  }
}

export function mastodonErrorFrom(status: number, body: { error?: string } | null): MastodonApiError {
  const text = body?.error?.trim() || `Mastodon request failed (${status})`;
  if (status === 401) {
    return new MastodonApiError(401, "Mastodon access was removed. Connect again in Settings → Mastodon.", "mastodon_token_expired");
  }
  if (status === 403) return new MastodonApiError(403, `Mastodon refused: ${text}`, "mastodon_permission");
  if (status === 404) return new MastodonApiError(404, text, "not_found");
  if (status === 422) return new MastodonApiError(400, text, "mastodon_invalid");
  if (status === 429) return new MastodonApiError(429, "Mastodon rate limit reached. Try again later.", "mastodon_rate_limited");
  if (status >= 500) return new MastodonApiError(502, `Your Mastodon server is unavailable: ${text}`, "mastodon_unavailable");
  return new MastodonApiError(400, text, "mastodon_bad_request");
}

type Body = Record<string, unknown> | URLSearchParams | FormData | undefined;

export async function mastodonRequest<T>(
  instance: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  options: { token?: string | null; body?: Body; query?: Record<string, string | number | undefined>; timeoutMs?: number } = {},
): Promise<T> {
  const url = new URL(path, `https://${instance}`);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body instanceof FormData || options.body instanceof URLSearchParams) {
    body = options.body;
  } else if (options.body) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
  } catch (error) {
    throw new MastodonApiError(
      502,
      error instanceof Error && error.name === "TimeoutError"
        ? `${instance} took too long to answer`
        : `Couldn't reach ${instance}`,
      "mastodon_unreachable",
    );
  }
  const parsed = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok) throw mastodonErrorFrom(response.status, parsed);
  return (parsed ?? {}) as T;
}

/** Register Firm as an app on the server (once per server and redirect URL). */
export async function registerMastodonApp(instance: string, redirectUri: string) {
  const app = await mastodonRequest<{ client_id: string; client_secret: string }>(instance, "POST", "/api/v1/apps", {
    body: { client_name: "Firm", redirect_uris: redirectUri, scopes: MASTODON_SCOPES.join(" "), website: new URL(redirectUri).origin },
  });
  if (!app.client_id || !app.client_secret) {
    throw new MastodonApiError(502, `${instance} didn't register Firm`, "mastodon_app");
  }
  return { clientId: app.client_id, clientSecret: app.client_secret };
}

export function mastodonAuthorizeUrl(input: { instance: string; clientId: string; redirectUri: string; state: string }) {
  const params = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: MASTODON_SCOPES.join(" "),
    state: input.state,
  });
  return `https://${input.instance}/oauth/authorize?${params}`;
}

export async function exchangeMastodonCode(input: {
  instance: string;
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}): Promise<string> {
  const token = await mastodonRequest<{ access_token: string }>(input.instance, "POST", "/oauth/token", {
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      client_id: input.clientId,
      client_secret: input.clientSecret,
      redirect_uri: input.redirectUri,
      scope: MASTODON_SCOPES.join(" "),
    }),
  });
  if (!token.access_token) throw new MastodonApiError(502, "Mastodon didn't return an access token", "mastodon_token");
  return token.access_token;
}
