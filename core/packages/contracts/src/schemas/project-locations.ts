import { z } from "zod";

/**
 * Project chat-room Channel — `{ uri, name? }`.
 * URI is self-describing by scheme. Known shapes:
 * - `grokbot://app/v1/agent?id=<uuid>` (Grok Bot room)
 * - `slack:<channel id>` (reserved)
 * Other schemes are stored as-is for future clients (neutral badge in UI).
 */
export const PROJECT_CHANNEL_SCHEMES = ["grokbot", "slack"] as const;
export const projectChannelSchemeSchema = z.enum(PROJECT_CHANNEL_SCHEMES);
export type ProjectChannelScheme = z.infer<typeof projectChannelSchemeSchema>;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Grok Bot room deep link: `grokbot://app/v1/agent?id=<uuid>`. */
const GROKBOT_CHANNEL_RE =
  /^grokbot:\/\/app\/v1\/agent\?id=([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;

/** Reserved Slack channel form: `slack:<channel id>`. */
const SLACK_CHANNEL_RE = /^slack:([A-Za-z0-9_-]{1,255})$/;

/** Any scheme:rest URI (letters/digits/+.- before first colon). */
const GENERIC_CHANNEL_URI_RE = /^[a-z][a-z0-9+.-]*:.+$/i;

export function projectChannelSchemeFromUri(
  uri: string | null | undefined,
): string | null {
  const trimmed = uri?.trim() ?? "";
  if (!trimmed) return null;
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  return trimmed.slice(0, colon).toLowerCase();
}

export function projectChannelScheme(
  value: string | null | undefined,
): ProjectChannelScheme | null {
  const scheme = projectChannelSchemeFromUri(value);
  if (scheme === "grokbot" || scheme === "slack") return scheme;
  return null;
}

export function isGrokBotChannelUri(value: string | null | undefined): boolean {
  return GROKBOT_CHANNEL_RE.test(value?.trim() ?? "");
}

export function grokBotAgentIdFromChannel(
  value: string | null | undefined,
): string | null {
  const match = GROKBOT_CHANNEL_RE.exec(value?.trim() ?? "");
  return match?.[1] ?? null;
}

/** Normalize a Channel URI string. Empty → null; invalid → null. */
export function normalizeProjectChannelUri(
  value: string | null | undefined,
): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const scheme = projectChannelSchemeFromUri(trimmed);
  if (!scheme) return null;
  if (scheme === "grokbot") {
    const match = GROKBOT_CHANNEL_RE.exec(trimmed);
    if (!match) return null;
    const id = match[1]!;
    if (!UUID_RE.test(id)) return null;
    return `grokbot://app/v1/agent?id=${id.toLowerCase()}`;
  }
  if (scheme === "slack") {
    const match = SLACK_CHANNEL_RE.exec(trimmed);
    if (!match) return null;
    return `slack:${match[1]}`;
  }
  if (!GENERIC_CHANNEL_URI_RE.test(trimmed) || trimmed.length > 2048) {
    return null;
  }
  return trimmed;
}

export function assertProjectChannelUri(
  value: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, message: "Channel URI is empty" };
  }
  const scheme = projectChannelSchemeFromUri(trimmed);
  if (!scheme) {
    return {
      ok: false,
      message: "Channel URI must include a scheme (e.g. grokbot://…)",
    };
  }
  const normalized = normalizeProjectChannelUri(trimmed);
  if (!normalized) {
    if (scheme === "grokbot") {
      return {
        ok: false,
        message:
          "Grok Bot Channel must be grokbot://app/v1/agent?id=<uuid>",
      };
    }
    if (scheme === "slack") {
      return {
        ok: false,
        message: "Slack Channel must be slack:<channel id>",
      };
    }
    return { ok: false, message: "Channel URI is invalid" };
  }
  return { ok: true, value: normalized };
}

export const projectChannelUriSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .superRefine((value, ctx) => {
    const result = assertProjectChannelUri(value);
    if (!result.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: result.message,
      });
    }
  })
  .transform((value) => normalizeProjectChannelUri(value)!);

/**
 * Project chat-room Channel object.
 * Never render `uri` raw in UI — use {@link projectChannelDisplayName}.
 */
/** Grok Bot agent id of a room member (same shape as `agents.grokbotAgentId`). */
const CHANNEL_MEMBER_ID_RE = /^[A-Za-z0-9._:@-]{1,200}$/;
export const PROJECT_CHANNEL_MEMBERS_MAX = 100;

export const projectChannelMemberIdSchema = z
  .string()
  .trim()
  .regex(CHANNEL_MEMBER_ID_RE, "Channel member ids use letters, digits and . _ : @ - only");

export const projectChannelSchema = z.object({
  uri: projectChannelUriSchema,
  /** Optional room display name (e.g. "BacksterOS"). */
  name: z.string().trim().max(255).nullable().optional(),
  /**
   * Grok Bot agent ids of the agents in this room, reported by the lead agent
   * on Channel Connect. Omit to keep the current list when the uri is unchanged.
   */
  members: z
    .array(projectChannelMemberIdSchema)
    .max(PROJECT_CHANNEL_MEMBERS_MAX)
    .transform((ids) => [...new Set(ids)])
    .optional(),
});
export type ProjectChannel = z.infer<typeof projectChannelSchema>;

/** Room member ids (Grok Bot agent ids); empty when unknown. */
export function projectChannelMemberIds(
  channel: object | null | undefined,
): string[] {
  const raw = (channel as { members?: unknown } | null | undefined)?.members;
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (CHANNEL_MEMBER_ID_RE.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids.slice(0, PROJECT_CHANNEL_MEMBERS_MAX);
}

/**
 * Keep the stored member list when a write re-sends the same room without
 * `members` (e.g. a rename), so it is not silently wiped.
 */
export function carryProjectChannelMembers<
  T extends ProjectChannel | null | undefined,
>(next: T, existing: ProjectChannel | null | undefined): T {
  if (!next || next.members !== undefined) return next;
  if (!existing || existing.uri !== next.uri) return next;
  const members = projectChannelMemberIds(existing);
  return members.length > 0 ? ({ ...next, members } as T) : next;
}

export const nullableProjectChannelSchema = projectChannelSchema.nullable();

/** @deprecated Prefer {@link nullableProjectChannelSchema}. */
export const nullableProjectChannelUriSchema = nullableProjectChannelSchema;

/**
 * Self-service Channel connect lifecycle (Locations badge).
 * - `inactive` — no room; owner can Connect
 * - `connecting` — owner clicked Connect; webhook fired; waiting on agent
 * - `needs_details` — agent posted a chat deep link for the owner to finish
 * - `active` — Channel uri set; room openable
 */
export const PROJECT_CHANNEL_STATUSES = [
  "inactive",
  "connecting",
  "needs_details",
  "active",
] as const;
export const projectChannelStatusSchema = z.enum(PROJECT_CHANNEL_STATUSES);
export type ProjectChannelStatus = z.infer<typeof projectChannelStatusSchema>;

/**
 * Agent-reported progress while `channelStatus=connecting`.
 * Use `joining_room` or `creating_room` (not both paths at once).
 * Cleared when status becomes `active` or `inactive`.
 */
export const PROJECT_CHANNEL_STAGES = [
  "looking_for_room",
  "joining_room",
  "creating_room",
  "adding_users",
  "finishing",
] as const;
export const projectChannelStageSchema = z.enum(PROJECT_CHANNEL_STAGES);
export type ProjectChannelStage = z.infer<typeof projectChannelStageSchema>;

const CHANNEL_STAGE_LABELS: Record<ProjectChannelStage, string> = {
  looking_for_room: "Looking for room",
  joining_room: "Joining room",
  creating_room: "Creating room",
  adding_users: "Adding users",
  finishing: "Finishing",
};

/** Human label for a Channel Connect stage; null when unset/unknown. */
export function projectChannelStageLabel(
  stage: string | null | undefined,
): string | null {
  if (!stage) return null;
  if ((PROJECT_CHANNEL_STAGES as readonly string[]).includes(stage)) {
    return CHANNEL_STAGE_LABELS[stage as ProjectChannelStage];
  }
  return null;
}

const CHANNEL_PENDING_THREAD_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const CHANNEL_PENDING_MESSAGE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export type ParsedProjectChannelPendingLink = {
  threadId: string;
  messageId: string;
};

/**
 * Parse a Channel `needs_details` deep link.
 * Only:
 * - `backsteros://chat/<threadId>?message=<msgId>`
 * - `/chat/<threadId>?message=<msgId>`
 * Both require a non-empty `message` query param. Anything else → null.
 */
export function parseProjectChannelPendingLink(
  value: string | null | undefined,
): ParsedProjectChannelPendingLink | null {
  const raw = value?.trim() ?? "";
  if (!raw || raw.length > 2048) return null;

  try {
    let threadId = "";
    let messageId = "";

    if (raw.startsWith("backsteros://")) {
      const url = new URL(raw);
      // backsteros://chat/<threadId> → hostname=chat, pathname=/<threadId>
      if (url.hostname.toLowerCase() !== "chat") return null;
      const pathId = url.pathname.replace(/^\//, "").split("/")[0]?.trim() ?? "";
      if (!pathId || pathId.includes("/")) return null;
      // Reject extra path segments (pathname is /id only).
      if (url.pathname.replace(/^\//, "").includes("/")) return null;
      threadId = pathId;
      messageId = url.searchParams.get("message")?.trim() ?? "";
      // Only the message query key is allowed (ignore empty others).
      for (const key of url.searchParams.keys()) {
        if (key !== "message") return null;
      }
    } else if (raw.startsWith("/chat/")) {
      const url = new URL(raw, "https://backsteros.local");
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length !== 2 || parts[0] !== "chat" || !parts[1]) return null;
      threadId = parts[1].trim();
      messageId = url.searchParams.get("message")?.trim() ?? "";
      for (const key of url.searchParams.keys()) {
        if (key !== "message") return null;
      }
    } else {
      return null;
    }

    if (!CHANNEL_PENDING_THREAD_ID_RE.test(threadId)) return null;
    if (!CHANNEL_PENDING_MESSAGE_ID_RE.test(messageId)) return null;
    return { threadId, messageId };
  } catch {
    return null;
  }
}

export function assertProjectChannelPendingLink(
  value: unknown,
):
  | { ok: true; value: string }
  | { ok: false; message: string } {
  if (value == null || value === "") {
    return { ok: false, message: "channelPendingLink is empty" };
  }
  if (typeof value !== "string") {
    return { ok: false, message: "channelPendingLink must be a string" };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, message: "channelPendingLink is empty" };
  }
  if (trimmed.length > 2048) {
    return { ok: false, message: "channelPendingLink is too long" };
  }
  if (!parseProjectChannelPendingLink(trimmed)) {
    return {
      ok: false,
      message:
        "channelPendingLink must be backsteros://chat/<threadId>?message=<id> or /chat/<threadId>?message=<id>",
    };
  }
  return { ok: true, value: trimmed };
}

export function normalizeProjectChannelPendingLink(
  value: string | null | undefined,
): string | null {
  const result = assertProjectChannelPendingLink(value);
  return result.ok ? result.value : null;
}

export function isProjectChannelPendingLink(
  value: string | null | undefined,
): boolean {
  return parseProjectChannelPendingLink(value) != null;
}

/**
 * Chat deep link stored while `needs_details`.
 * Only `backsteros://chat/<threadId>?message=<id>` or `/chat/<threadId>?message=<id>`.
 */
export const projectChannelPendingLinkSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .superRefine((value, ctx) => {
    const result = assertProjectChannelPendingLink(value);
    if (!result.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: result.message,
      });
    }
  })
  .transform((value) => value.trim());

export function normalizeProjectChannel(
  value: ProjectChannel | string | null | undefined,
): ProjectChannel | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const uri = normalizeProjectChannelUri(value);
    return uri ? { uri, name: null } : null;
  }
  const uri = normalizeProjectChannelUri(value.uri);
  if (!uri) return null;
  const name = value.name?.trim() || null;
  return Array.isArray(value.members)
    ? { uri, name, members: projectChannelMemberIds(value) }
    : { uri, name };
}

export function assertProjectChannel(
  value: unknown,
): { ok: true; value: ProjectChannel } | { ok: false; message: string } {
  if (value == null) {
    return { ok: false, message: "Channel is empty" };
  }
  if (typeof value === "string") {
    const uriResult = assertProjectChannelUri(value);
    if (!uriResult.ok) return uriResult;
    return { ok: true, value: { uri: uriResult.value, name: null } };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, message: "Channel must be { uri, name? }" };
  }
  const record = value as { uri?: unknown; name?: unknown; members?: unknown };
  if (typeof record.uri !== "string") {
    return { ok: false, message: "Channel.uri is required" };
  }
  const uriResult = assertProjectChannelUri(record.uri);
  if (!uriResult.ok) return uriResult;
  const name =
    record.name == null || record.name === ""
      ? null
      : typeof record.name === "string"
        ? record.name.trim() || null
        : null;
  if (record.name != null && typeof record.name !== "string") {
    return { ok: false, message: "Channel.name must be a string" };
  }
  if (name != null && name.length > 255) {
    return { ok: false, message: "Channel.name is too long" };
  }
  if (record.members === undefined) {
    return { ok: true, value: { uri: uriResult.value, name } };
  }
  if (
    !Array.isArray(record.members) ||
    record.members.length > PROJECT_CHANNEL_MEMBERS_MAX ||
    record.members.some(
      (id) => typeof id !== "string" || !CHANNEL_MEMBER_ID_RE.test(id.trim()),
    )
  ) {
    return {
      ok: false,
      message: `Channel.members must be up to ${PROJECT_CHANNEL_MEMBERS_MAX} Grok Bot agent ids`,
    };
  }
  return {
    ok: true,
    value: {
      uri: uriResult.value,
      name,
      members: projectChannelMemberIds(record),
    },
  };
}

/**
 * Polished label for Locations UI — never the raw URI.
 * Grok Bot → name or "Grok Bot room"; others → name or scheme label.
 */
export function projectChannelDisplayName(
  channel: ProjectChannel | null | undefined,
): string {
  if (!channel?.uri?.trim()) return "No channel";
  const name = channel.name?.trim();
  if (name) return name;
  if (isGrokBotChannelUri(channel.uri)) return "Grok Bot room";
  const scheme = projectChannelSchemeFromUri(channel.uri);
  if (!scheme) return "Channel";
  return scheme.charAt(0).toUpperCase() + scheme.slice(1);
}

/** Where Development work happens: this Mac, or a remote server. */
export const PROJECT_DEVELOPMENT_KINDS = ["local", "server"] as const;
export const projectDevelopmentKindSchema = z.enum(PROJECT_DEVELOPMENT_KINDS);
export type ProjectDevelopmentKind = z.infer<typeof projectDevelopmentKindSchema>;

/**
 * Codebase Development location.
 * - `local`: Mac/agent cwd path (mirrors `localWorkingDirectory`).
 * - `server`: remote host + path agents use for development execution.
 */
export const projectDevelopmentSchema = z.object({
  kind: projectDevelopmentKindSchema,
  /** Absolute path (local folder or remote checkout). */
  path: z.string().trim().min(1).max(4096),
  /** Host / server name when `kind = server` (e.g. `development`). */
  host: z.string().trim().max(255).nullable().optional(),
});
export type ProjectDevelopment = z.infer<typeof projectDevelopmentSchema>;

/**
 * Codebase Production deploy target (agents read this to know where/how to deploy).
 * At least one field must be set when non-null.
 */
export const projectProductionSchema = z
  .object({
    /** Server / environment name (e.g. `lemodesign/production`). */
    server: z.string().trim().max(255).nullable().optional(),
    /** Public or deploy URL. */
    url: z.string().trim().max(2048).nullable().optional(),
    /** Deploy method (e.g. Kamal, Forge, script). */
    deployMethod: z.string().trim().max(128).nullable().optional(),
    /** Git branch to deploy. */
    branch: z.string().trim().max(255).nullable().optional(),
    /** Absolute path on the production host (agent execution cwd). */
    path: z.string().trim().max(4096).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const hasAny = [
      value.server,
      value.url,
      value.deployMethod,
      value.branch,
      value.path,
    ].some((entry) => typeof entry === "string" && entry.trim().length > 0);
    if (!hasAny) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Production location needs at least one field",
      });
    }
  });
export type ProjectProduction = z.infer<typeof projectProductionSchema>;

export const nullableProjectDevelopmentSchema =
  projectDevelopmentSchema.nullable();
export const nullableProjectProductionSchema =
  projectProductionSchema.nullable();

/** Normalize empty optional strings to null; drop empty production → null. */
export function normalizeProjectDevelopment(
  value: ProjectDevelopment | null | undefined,
): ProjectDevelopment | null {
  if (value == null) return null;
  const path = value.path.trim();
  if (!path) return null;
  const host =
    value.kind === "server"
      ? value.host?.trim()
        ? value.host.trim()
        : null
      : null;
  return {
    kind: value.kind,
    path,
    ...(host != null ? { host } : value.kind === "server" ? { host: null } : {}),
  };
}

export function normalizeProjectProduction(
  value: ProjectProduction | null | undefined,
): ProjectProduction | null {
  if (value == null) return null;
  const next: ProjectProduction = {
    server: value.server?.trim() || null,
    url: value.url?.trim() || null,
    deployMethod: value.deployMethod?.trim() || null,
    branch: value.branch?.trim() || null,
    path: value.path?.trim() || null,
  };
  const hasAny = [
    next.server,
    next.url,
    next.deployMethod,
    next.branch,
    next.path,
  ].some((entry) => entry != null && entry.length > 0);
  return hasAny ? next : null;
}

function trimPath(value: string | null | undefined): string | null {
  const trimmed = value?.trim() || null;
  return trimmed || null;
}

export type ResolvedProjectLocationPaths = {
  /** Canonical on-machine path. */
  localPath: string | null;
  /** Canonical remote/dev path (null when same as local / unset). */
  developmentPath: string | null;
  /** Canonical production host path. */
  productionPath: string | null;
  /** @deprecated Compat mirror of {@link localPath}. */
  localWorkingDirectory: string | null;
  /**
   * @deprecated Compat mirror: developmentPath when set, else localPath.
   */
  developmentLocation: string | null;
  /** @deprecated Compat mirror of {@link productionPath}. */
  productionLocation: string | null;
};

/**
 * Derive canonical path columns (+ legacy mirrors) from structured locations.
 * Prefer explicit previous local path when Development is remote.
 */
export function mirrorProjectLocationCompat(input: {
  development: ProjectDevelopment | null;
  production: ProjectProduction | null;
  previousLocalWorkingDirectory?: string | null;
  previousLocalPath?: string | null;
}): ResolvedProjectLocationPaths {
  const previousLocal =
    trimPath(input.previousLocalPath) ??
    trimPath(input.previousLocalWorkingDirectory);
  const localPath =
    input.development?.kind === "local"
      ? trimPath(input.development.path)
      : previousLocal;
  const developmentPath =
    input.development?.kind === "server"
      ? trimPath(input.development.path)
      : null;
  const productionPath = trimPath(input.production?.path);
  return {
    localPath,
    developmentPath,
    productionPath,
    localWorkingDirectory: localPath,
    developmentLocation: developmentPath ?? localPath,
    productionLocation: productionPath,
  };
}

/**
 * Build Development from path columns / legacy aliases.
 * Prefer structured `development` when present.
 */
export function developmentFromLegacyLocations(input: {
  development?: ProjectDevelopment | null;
  localPath?: string | null;
  developmentPath?: string | null;
  localWorkingDirectory?: string | null;
  developmentLocation?: string | null;
}): ProjectDevelopment | null {
  if (input.development !== undefined) {
    return normalizeProjectDevelopment(input.development);
  }
  const local =
    trimPath(input.localPath) ?? trimPath(input.localWorkingDirectory);
  const remote =
    trimPath(input.developmentPath) ?? trimPath(input.developmentLocation);
  if (local && remote && local !== remote) {
    // Ambiguous legacy pair: keep Mac as local; callers with an explicit
    // distinct developmentPath resolve server Development themselves.
    return { kind: "local", path: local };
  }
  if (local) return { kind: "local", path: local };
  if (remote) return { kind: "server", path: remote, host: null };
  return null;
}

export function productionFromLegacyLocations(input: {
  production?: ProjectProduction | null;
  productionPath?: string | null;
  productionLocation?: string | null;
}): ProjectProduction | null {
  if (input.production !== undefined) {
    const normalized = normalizeProjectProduction(input.production);
    const path =
      trimPath(input.productionPath) ??
      trimPath(input.productionLocation) ??
      trimPath(normalized?.path);
    if (!normalized && !path) return null;
    if (!normalized) {
      return {
        path,
        server: null,
        url: null,
        deployMethod: null,
        branch: null,
      };
    }
    return { ...normalized, path };
  }
  const path =
    trimPath(input.productionPath) ?? trimPath(input.productionLocation);
  return path
    ? { path, server: null, url: null, deployMethod: null, branch: null }
    : null;
}

export type ResolvedProjectLocations = ResolvedProjectLocationPaths & {
  development: ProjectDevelopment | null;
  production: ProjectProduction | null;
};

/**
 * Resolve canonical path columns first, then sync structured objects' `.path`.
 * Accepts legacy write aliases (`localWorkingDirectory`, …) mapped into paths.
 */
export function resolveCanonicalProjectLocations(input: {
  type: string;
  leavingCodebase?: boolean;
  development?: ProjectDevelopment | null;
  production?: ProjectProduction | null;
  localPath?: string | null;
  developmentPath?: string | null;
  productionPath?: string | null;
  localWorkingDirectory?: string | null;
  developmentLocation?: string | null;
  productionLocation?: string | null;
  previousLocalPath?: string | null;
  previousDevelopmentPath?: string | null;
  previousProductionPath?: string | null;
  previousLocalWorkingDirectory?: string | null;
  previousDevelopment?: ProjectDevelopment | null;
  previousProduction?: ProjectProduction | null;
}): ResolvedProjectLocations {
  const previousLocal =
    trimPath(input.previousLocalPath) ??
    trimPath(input.previousLocalWorkingDirectory);
  const previousDevelopmentPath = trimPath(input.previousDevelopmentPath);
  const previousProductionPath = trimPath(input.previousProductionPath);
  const previousDevelopment = input.previousDevelopment ?? null;
  const previousProduction = input.previousProduction ?? null;

  if (input.leavingCodebase || input.type !== "codebase") {
    const localPath =
      input.localPath !== undefined || input.localWorkingDirectory !== undefined
        ? (trimPath(input.localPath) ?? trimPath(input.localWorkingDirectory))
        : previousLocal;
    return {
      localPath,
      developmentPath: null,
      productionPath: null,
      localWorkingDirectory: localPath,
      developmentLocation: null,
      productionLocation: null,
      development: null,
      production: null,
    };
  }

  const localPathExplicit =
    input.localPath !== undefined || input.localWorkingDirectory !== undefined;
  const developmentPathExplicit =
    input.developmentPath !== undefined ||
    input.developmentLocation !== undefined;
  const productionPathExplicit =
    input.productionPath !== undefined ||
    input.productionLocation !== undefined;

  let localPath = localPathExplicit
    ? (trimPath(input.localPath) ?? trimPath(input.localWorkingDirectory))
    : previousLocal;
  let developmentPath = developmentPathExplicit
    ? (trimPath(input.developmentPath) ?? trimPath(input.developmentLocation))
    : previousDevelopmentPath;
  let productionPath = productionPathExplicit
    ? (trimPath(input.productionPath) ?? trimPath(input.productionLocation))
    : previousProductionPath;

  // Structured object write: paths from object when path columns omitted.
  let development: ProjectDevelopment | null;
  if (input.development !== undefined) {
    development = normalizeProjectDevelopment(input.development);
    if (!localPathExplicit && development?.kind === "local") {
      localPath = trimPath(development.path);
    }
    if (!developmentPathExplicit && development?.kind === "server") {
      developmentPath = trimPath(development.path);
    }
    if (
      !localPathExplicit &&
      development?.kind === "server" &&
      localPath == null
    ) {
      localPath = previousLocal;
    }
  } else if (
    localPathExplicit &&
    !developmentPathExplicit &&
    previousDevelopment?.kind === "server"
  ) {
    // Mac cwd-only patch: keep remote Development.
    development = previousDevelopment;
    developmentPath = trimPath(previousDevelopment.path) ?? developmentPath;
  } else if (localPathExplicit || developmentPathExplicit) {
    if (
      developmentPath &&
      localPath &&
      developmentPath !== localPath
    ) {
      development = {
        kind: "server",
        path: developmentPath,
        host: previousDevelopment?.kind === "server"
          ? previousDevelopment.host ?? null
          : null,
      };
    } else {
      development = developmentFromLegacyLocations({
        localPath,
        developmentPath,
      });
    }
  } else {
    development = previousDevelopment;
    if (!localPath && development?.kind === "local") {
      localPath = trimPath(development.path);
    }
    if (!developmentPath && development?.kind === "server") {
      developmentPath = trimPath(development.path);
    }
  }

  let production: ProjectProduction | null;
  if (input.production !== undefined) {
    production = productionFromLegacyLocations({
      production: input.production,
      productionPath: productionPathExplicit ? productionPath : undefined,
    });
    if (!productionPathExplicit) {
      productionPath = trimPath(production?.path);
    }
  } else if (productionPathExplicit) {
    production = productionFromLegacyLocations({
      production: previousProduction ?? undefined,
      productionPath,
    });
  } else {
    production = previousProduction;
    if (!productionPath) {
      productionPath = trimPath(production?.path);
    }
  }

  // Path columns win: force object `.path` to match.
  if (developmentPath) {
    development = normalizeProjectDevelopment({
      kind: "server",
      path: developmentPath,
      host:
        development?.kind === "server"
          ? development.host ?? null
          : previousDevelopment?.kind === "server"
            ? previousDevelopment.host ?? null
            : null,
    });
  } else if (localPath) {
    development = normalizeProjectDevelopment({
      kind: "local",
      path: localPath,
    });
  } else if (development && !trimPath(development.path)) {
    development = null;
  }

  if (productionPath) {
    production = normalizeProjectProduction({
      server: production?.server ?? null,
      url: production?.url ?? null,
      deployMethod: production?.deployMethod ?? null,
      branch: production?.branch ?? null,
      path: productionPath,
    });
  } else if (production) {
    production = normalizeProjectProduction({
      ...production,
      path: null,
    });
  }

  // developmentPath should stay null when Development is local-only.
  if (development?.kind === "local") {
    developmentPath = null;
  }

  return {
    localPath,
    developmentPath,
    productionPath,
    localWorkingDirectory: localPath,
    developmentLocation: developmentPath ?? localPath,
    productionLocation: productionPath,
    development,
    production,
  };
}
