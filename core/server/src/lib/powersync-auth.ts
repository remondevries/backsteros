import { SignJWT } from "jose";

import type { AuthContext } from "../middleware/auth.js";
import { hasScope } from "./crypto.js";
import { assertPowerSyncSecrets } from "./secrets.js";

export function getPowerSyncAudience(): string {
  return process.env.POWERSYNC_AUDIENCE ?? "backsteros-powersync";
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Tailnet names Caddy serves for this Mac. Not a loopback client. */
export const DEV_GATEWAY_HOST_SUFFIX = ".local.backsteros.com";
export const DEV_GATEWAY_SYNC_URL = "https://sync.local.backsteros.com";

export function isDevGatewayHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().split(":")[0] ?? "";
  return host === "local.backsteros.com" || host.endsWith(DEV_GATEWAY_HOST_SUFFIX);
}

export function isDevGatewayOrigin(origin: string | null | undefined): boolean {
  if (!origin?.trim()) return false;
  try {
    return isDevGatewayHostname(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/**
 * Tauri shell origins — BacksterOS (`:1420`), BacksterDESIGN (`:1440`),
 * and packaged `tauri://` / `tauri.localhost` builds.
 */
export function isDesktopShellOrigin(origin: string | null | undefined): boolean {
  if (!origin?.trim()) return false;
  const value = origin.trim().toLowerCase();
  return (
    value.startsWith("tauri://") ||
    value === "http://tauri.localhost" ||
    value === "https://tauri.localhost" ||
    value === "http://localhost:1420" ||
    value === "http://127.0.0.1:1420" ||
    value === "http://localhost:1440" ||
    value === "http://127.0.0.1:1440"
  );
}

/** BacksterDESIGN / Penpot local devenv (Caddy HTTP :3450, HTTPS :3449). */
export function isDesignDevenvOrigin(origin: string | null | undefined): boolean {
  if (!origin?.trim()) return false;
  const value = origin.trim().toLowerCase();
  return (
    value === "http://localhost:3450" ||
    value === "http://127.0.0.1:3450" ||
    value === "https://localhost:3449" ||
    value === "https://127.0.0.1:3449"
  );
}

export function isCloudCoreRole(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "cloud";
}

/**
 * Who may download the workspace into a PowerSync client.
 * Local-shell on local-core, or an owner API key (`settings:write` + `tasks:write`).
 */
export function canMintPowerSyncToken(auth: AuthContext | null): boolean {
  if (!auth?.workspaceId) return false;
  if (auth.kind === "local_shell") {
    return Boolean(auth.userId || auth.clerkUserId);
  }
  if (auth.kind === "api_key") {
    return (
      Boolean(auth.userId) &&
      hasScope(auth.scopes, "settings:write") &&
      hasScope(auth.scopes, "tasks:write")
    );
  }
  return false;
}

/**
 * Who may administer `/api/v1/api-keys` (Settings → API keys).
 * Local-shell on local-core, or an owner-grade `sk_live_…` with `settings:write`.
 * Contact-bound agent keys are rejected even if overscoped.
 *
 * A key attached to the workspace owner's *own* contact (so their activity
 * shows under their name) is still the owner's key, not an agent persona.
 * Callers resolve that with `apiKeyContactIsWorkspaceOwner` and pass
 * `contactIsWorkspaceOwner: true`.
 */
export function canManageApiKeys(
  auth: AuthContext | null | undefined,
  options: { contactIsWorkspaceOwner?: boolean } = {},
): boolean {
  if (!auth?.workspaceId) return false;
  if (auth.kind === "local_shell") {
    return Boolean(auth.userId);
  }
  if (auth.kind === "api_key") {
    if (!hasScope(auth.scopes, "settings:write")) return false;
    if (auth.contactId && !options.contactIsWorkspaceOwner) return false;
    return true;
  }
  return false;
}

/**
 * Prefer loopback PowerSync for desktop Tauri / local Vite **on local-core**.
 * Cloud-core must not do this: the product shell syncs to cloud PowerSync,
 * and loopback on the VPS is not a client endpoint.
 * WKWebView used to fail Tailscale hostnames; the tailnet IP is the client URL.
 */
export function preferLocalPowerSyncEndpoint(input: {
  origin?: string | null;
  host?: string | null;
}): boolean {
  const origin = (input.origin ?? "").trim().toLowerCase();
  const host = (input.host ?? "").trim().toLowerCase();
  if (
    origin.startsWith("tauri://") ||
    origin.includes("://tauri.localhost") ||
    origin.includes("://localhost:") ||
    origin.includes("://127.0.0.1:")
  ) {
    return true;
  }
  if (
    host === "localhost" ||
    host.startsWith("localhost:") ||
    host === "127.0.0.1" ||
    host.startsWith("127.0.0.1:")
  ) {
    return true;
  }
  return false;
}

export function getPowerSyncUrl(request?: {
  origin?: string | null;
  host?: string | null;
}): string | null {
  const publicUrl = process.env.POWERSYNC_URL?.trim();
  const localUrl =
    process.env.POWERSYNC_LOCAL_URL?.trim() || "http://127.0.0.1:8080";

  // Product shells talk to cloud PowerSync. Do not rewrite Tauri to loopback.
  if (isCloudCoreRole()) {
    if (!publicUrl) return null;
    return stripTrailingSlash(publicUrl);
  }

  if (
    request &&
    (isDevGatewayOrigin(request.origin) ||
      (request.host ? isDevGatewayHostname(request.host) : false))
  ) {
    return DEV_GATEWAY_SYNC_URL;
  }

  if (request && preferLocalPowerSyncEndpoint(request)) {
    return stripTrailingSlash(localUrl);
  }

  if (!publicUrl) return null;
  return stripTrailingSlash(publicUrl);
}

export async function signPowerSyncToken(
  subject: string,
  workspaceId: string,
  options?: {
    userId?: string | null;
    contactId?: string | null;
    /** When set (API key mint), /powersync/write enforces table write scopes. */
    scopes?: readonly string[] | null;
  },
): Promise<string> {
  assertPowerSyncSecrets();
  const secret = process.env.POWERSYNC_JWT_SECRET;
  if (!secret) {
    throw new Error("POWERSYNC_JWT_SECRET is required");
  }

  const userId = options?.userId?.trim() || undefined;
  const contactId = options?.contactId?.trim() || undefined;
  const scopes = (options?.scopes ?? [])
    .map((scope) => String(scope).trim())
    .filter(Boolean);
  return new SignJWT({
    workspace_id: workspaceId,
    ...(userId ? { user_id: userId } : {}),
    ...(contactId ? { contact_id: contactId } : {}),
    ...(scopes.length > 0 ? { scopes } : {}),
  })
    .setProtectedHeader({ alg: "HS256", kid: "backsteros-powersync-1" })
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("10m")
    .setAudience(getPowerSyncAudience())
    .sign(new TextEncoder().encode(secret));
}
