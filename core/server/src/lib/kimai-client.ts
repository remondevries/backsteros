/**
 * Thin Kimai API client. Auth: a personal API token as a Bearer header.
 * @see https://www.kimai.org/documentation/rest-api.html
 */

export class KimaiApiError extends Error {
  constructor(
    /** HTTP status, or null when no usable response came back. */
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "KimaiApiError";
  }
}

export type KimaiCredentials = {
  /** Server origin without a trailing slash, e.g. `https://time.example.com`. */
  baseUrl: string;
  apiToken: string;
};

export type KimaiUser = {
  id: number;
  username: string;
  /** Display name, when the user set one. */
  alias: string | null;
};

/**
 * Server origin from whatever address was pasted. Kimai serves its API from
 * `/api` at the root, so a pasted page or `/api` path is dropped. Returns null
 * when the value is not an https address: the token must not travel over http.
 */
export function normalizeKimaiBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return url.origin;
}

function describeKimaiStatus(status: number): string {
  if (status === 401) {
    return "The server rejected this API token. It may be mistyped, expired, or deleted.";
  }
  if (status === 403) {
    return "This account may not use the API. Ask the server's administrator for API access.";
  }
  if (status === 404) {
    return "No Kimai API found at this address. Check the server URL.";
  }
  if (status >= 300 && status < 400) {
    return "The server redirected the request. Use the address it ends up on as the server URL.";
  }
  return `Kimai request failed (${status}).`;
}

export class KimaiClient {
  constructor(
    private readonly credentials: KimaiCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** The user the token belongs to. */
  async getCurrentUser(): Promise<KimaiUser> {
    const body = (await this.get("/users/me")) as {
      id?: unknown;
      username?: unknown;
      alias?: unknown;
    } | null;
    if (typeof body?.id !== "number" || typeof body.username !== "string") {
      throw new KimaiApiError(
        null,
        "This address did not answer like a Kimai server. Check the server URL.",
      );
    }
    const alias = typeof body.alias === "string" ? body.alias.trim() : "";
    return { id: body.id, username: body.username, alias: alias || null };
  }

  private async get(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.credentials.baseUrl}/api${path}`, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.credentials.apiToken}`,
        },
        // Never follow the token to another address.
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new KimaiApiError(
        null,
        error instanceof Error && error.name === "TimeoutError"
          ? "The server did not answer within 20 seconds. Try again."
          : "Could not reach the server. Check the server URL.",
      );
    }
    if (!response.ok) {
      throw new KimaiApiError(
        response.status,
        describeKimaiStatus(response.status),
      );
    }
    return response.json().catch(() => null);
  }
}
