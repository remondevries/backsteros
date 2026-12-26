/**
 * Minimal AT Protocol (Bluesky) XRPC client: app-password sign-in, session
 * refresh, and authenticated calls against the account's PDS (which proxies
 * `app.bsky.*` reads to the Bluesky AppView). No SDK dependency.
 */

export const BLUESKY_DEFAULT_SERVICE = "https://bsky.social";
export const BLUESKY_PUBLIC_APPVIEW = "https://public.api.bsky.app";

const TIMEOUT_MS = 20_000;

export class BlueskyApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "BlueskyApiError";
  }
}

export type BlueskySession = {
  did: string;
  handle: string;
  accessJwt: string;
  refreshJwt: string;
  /** PDS base URL from the DID document (falls back to the sign-in service). */
  pds: string;
};

type XrpcErrorBody = { error?: string; message?: string };

async function readError(response: Response): Promise<BlueskyApiError> {
  const body = (await response.json().catch(() => null)) as XrpcErrorBody | null;
  const code = body?.error ?? null;
  const message =
    body?.message?.trim() ||
    code ||
    `Bluesky responded with ${response.status}`;
  return new BlueskyApiError(response.status, message, code);
}

async function xrpcFetch(url: string, init: RequestInit): Promise<Response> {
  // Uploads get an extra second per MB (a 100 MB video gets about two minutes).
  const bytes = init.body instanceof Uint8Array ? init.body.byteLength : 0;
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(TIMEOUT_MS + Math.ceil(bytes / 1_000_000) * 1000),
    });
  } catch (error) {
    const message =
      error instanceof Error && error.name === "TimeoutError"
        ? "Bluesky did not answer in time"
        : "Could not reach Bluesky";
    throw new BlueskyApiError(502, message);
  }
}

function pdsFromDidDoc(didDoc: unknown): string | null {
  const services = (didDoc as { service?: unknown } | null)?.service;
  if (!Array.isArray(services)) return null;
  for (const entry of services) {
    const service = entry as { id?: string; type?: string; serviceEndpoint?: string };
    if (
      (service.id === "#atproto_pds" || service.type === "AtprotoPersonalDataServer") &&
      typeof service.serviceEndpoint === "string"
    ) {
      return service.serviceEndpoint.replace(/\/+$/, "");
    }
  }
  return null;
}

type SessionResponse = {
  did: string;
  handle: string;
  accessJwt: string;
  refreshJwt: string;
  didDoc?: unknown;
};

function toSession(body: SessionResponse, service: string): BlueskySession {
  return {
    did: body.did,
    handle: body.handle,
    accessJwt: body.accessJwt,
    refreshJwt: body.refreshJwt,
    pds: pdsFromDidDoc(body.didDoc) ?? service.replace(/\/+$/, ""),
  };
}

/** Sign in with a handle (or email) and an app password. */
export async function createBlueskySession(input: {
  identifier: string;
  password: string;
  service?: string;
}): Promise<BlueskySession> {
  const service = (input.service ?? BLUESKY_DEFAULT_SERVICE).replace(/\/+$/, "");
  const response = await xrpcFetch(`${service}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identifier: input.identifier, password: input.password }),
  });
  if (!response.ok) {
    const error = await readError(response);
    if (response.status === 401) {
      throw new BlueskyApiError(
        401,
        "Bluesky rejected the handle or app password",
        error.code,
      );
    }
    throw error;
  }
  return toSession((await response.json()) as SessionResponse, service);
}

async function refreshBlueskySession(session: BlueskySession): Promise<BlueskySession> {
  const response = await xrpcFetch(`${session.pds}/xrpc/com.atproto.server.refreshSession`, {
    method: "POST",
    headers: { authorization: `Bearer ${session.refreshJwt}` },
  });
  if (!response.ok) throw await readError(response);
  return toSession((await response.json()) as SessionResponse, session.pds);
}

const EXPIRED = new Set(["ExpiredToken", "InvalidToken", "AuthenticationRequired"]);

export type BlueskySessionHooks = {
  /** Persist a refreshed or re-created session. */
  onSession: (session: BlueskySession) => Promise<void>;
  /** Sign in again with the stored app password when refresh fails. */
  reauthenticate: () => Promise<BlueskySession>;
};

/** Authenticated XRPC calls; refreshes (then re-signs-in) once on expiry. */
export class BlueskyClient {
  constructor(
    private session: BlueskySession,
    private readonly hooks: BlueskySessionHooks,
  ) {}

  get did() {
    return this.session.did;
  }

  get handle() {
    return this.session.handle;
  }

  async get<T>(
    nsid: string,
    params: Record<string, string | number | string[] | undefined> = {},
    headers: Record<string, string> = {},
  ) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) query.append(key, item);
      else query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query}` : "";
    return this.call<T>(() => ({ path: `/xrpc/${nsid}${suffix}`, init: { method: "GET", headers } }));
  }

  async post<T>(nsid: string, body: unknown, headers: Record<string, string> = {}) {
    return this.call<T>(() => ({
      path: `/xrpc/${nsid}`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
    }));
  }

  /** Raw-bytes upload (com.atproto.repo.uploadBlob). */
  async upload<T>(nsid: string, bytes: Uint8Array, contentType: string) {
    return this.call<T>(() => ({
      path: `/xrpc/${nsid}`,
      init: {
        method: "POST",
        headers: { "content-type": contentType },
        body: bytes as unknown as BodyInit,
      },
    }));
  }

  private async call<T>(build: () => { path: string; init: RequestInit }): Promise<T> {
    const send = async () => {
      const { path, init } = build();
      return xrpcFetch(`${this.session.pds}${path}`, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          authorization: `Bearer ${this.session.accessJwt}`,
        },
      });
    };
    let response = await send();
    if (response.status === 400 || response.status === 401) {
      const error = await readError(response.clone());
      if (error.code && EXPIRED.has(error.code)) {
        await this.renew();
        response = await send();
      }
    }
    if (!response.ok) throw await readError(response);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async renew() {
    try {
      this.session = await refreshBlueskySession(this.session);
    } catch {
      this.session = await this.hooks.reauthenticate();
    }
    await this.hooks.onSession(this.session);
  }
}

/** Unauthenticated read against the public AppView (profiles, trending). */
export async function blueskyPublicGet<T>(
  nsid: string,
  params: Record<string, string | number | undefined>,
): Promise<T> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const response = await xrpcFetch(`${BLUESKY_PUBLIC_APPVIEW}/xrpc/${nsid}?${query}`, {
    method: "GET",
  });
  if (!response.ok) throw await readError(response);
  return (await response.json()) as T;
}
