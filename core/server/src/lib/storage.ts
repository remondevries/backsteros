import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  access,
  constants,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  PROJECT_VAULT_WORKFLOW_SKILL_ID,
  PROJECT_VAULT_WORKFLOW_SKILL_MARKDOWN,
} from "./project-vault-skill.js";
import {
  copyR2Object,
  deleteR2Object,
  getR2Object,
  headR2Object,
  isCloudR2OnlyAllVaultDataEnabled,
  isCloudR2OnlyBinaryDocumentsEnabled,
  isR2Configured,
  isR2UploadTempSpoolFallbackEnabled,
  listR2Objects,
  getR2ObjectStream,
  putR2Object,
  putR2ObjectFile,
  putR2ObjectStream,
  RangeNotSatisfiableError,
  shouldRefreshLocalFromRemote,
} from "./r2-object-store.js";
import {
  fileWebStream,
  hashFileStream,
  writeStreamToFile,
  type FileInputStream,
} from "./stream-file.js";
import {
  contentTypeForDocumentPath,
  DEFAULT_MARKDOWN_CONTENT_TYPE,
  hasFileExtension,
  isMarkdownDocumentPath,
  isProjectDocumentsVaultPath,
} from "./project-document-files.js";

const DEFAULT_CONTENT_TYPE = DEFAULT_MARKDOWN_CONTENT_TYPE;
const SNIPPET_LENGTH = 500;

/** Git / agent checkout area — always present under every project vault. */
export const PROJECT_VAULT_CODEBASE_FOLDER = "Codebase" as const;

/** Always created under every project vault folder. */
export const PROJECT_VAULT_BASE_FOLDERS = [
  PROJECT_VAULT_CODEBASE_FOLDER,
  "Documents",
  "Updates",
] as const;

/** @deprecated Prefer PROJECT_VAULT_BASE_FOLDERS. */
export const PROJECT_VAULT_AREA_FOLDERS = PROJECT_VAULT_BASE_FOLDERS;

export type ProjectVaultFolderOptions = {
  /** Retained for callers; Codebase is created for every project type. */
  projectType?: string | null;
};

/** Product Spaces vault root (formerly “Knowledge Base”). */
export const VAULT_SPACES_FOLDER = "Spaces";
/** Pre-rename vault folder — still resolved for existing files. */
export const VAULT_SPACES_FOLDER_LEGACY = "Knowledge Base";

/** Top-level category folders under `Spaces/` (vault + document path slugs). */
export const SPACES_CATEGORY_KNOWLEDGE_BASE = "knowledge-base";
export const SPACES_CATEGORY_SUPPORT = "support";
export const SPACES_CATEGORY_WEBSITES = "websites";

export const SPACES_SECOND_BRAIN_FOLDER = "second-brain";

/** Vault-relative path for the default Second brain space. */
export const SPACES_SECOND_BRAIN_RELATIVE = path.posix.join(
  SPACES_CATEGORY_KNOWLEDGE_BASE,
  SPACES_SECOND_BRAIN_FOLDER,
);

/** Directories always ensured under `Spaces/`. */
export const SPACES_HIERARCHY_FOLDERS = [
  SPACES_CATEGORY_KNOWLEDGE_BASE,
  SPACES_SECOND_BRAIN_RELATIVE,
  SPACES_CATEGORY_SUPPORT,
  SPACES_CATEGORY_WEBSITES,
] as const;

const SPACES_TOP_LEVEL_CATEGORY_NAMES = new Set<string>([
  SPACES_CATEGORY_KNOWLEDGE_BASE,
  SPACES_CATEGORY_SUPPORT,
  SPACES_CATEGORY_WEBSITES,
]);

/** In-memory vault root (warmed from workspace settings or env). */
let vaultPathCache: string | null = null;

export const VAULT_ROOT_FOLDERS = [
  "Journal",
  "Projects",
  "Letters",
  VAULT_SPACES_FOLDER,
  ".backsteros",
  path.join(".backsteros", "avatars"),
  path.join(".backsteros", "attachments"),
] as const;

export function setVaultPathCache(vaultPath: string | null): void {
  const trimmed = vaultPath?.trim() || null;
  vaultPathCache = trimmed;
}

export function getVaultPathCache(): string | null {
  return vaultPathCache;
}

function envVaultPath(): string | null {
  const value = process.env.BACKSTEROS_VAULT_PATH?.trim();
  return value || null;
}

/** cloud-core must use BACKSTEROS_VAULT_PATH — never a laptop path replicated via settings. */
export function isCloudCoreVaultHost(): boolean {
  return process.env.CORE_REPLICATION_ROLE?.trim().toLowerCase() === "cloud";
}

/** True when a local vault path is configured (cache or env). */
export function isStorageConfigured(): boolean {
  if (isCloudCoreVaultHost()) {
    return Boolean(envVaultPath());
  }
  return Boolean(vaultPathCache || envVaultPath());
}

/** @deprecated Use isStorageConfigured — kept for health/bootstrap field names. */
export function isSpacesConfigured(): boolean {
  return isStorageConfigured();
}

export async function resolveVaultPath(
  settingsVaultPath?: string | null,
): Promise<string> {
  if (isCloudCoreVaultHost()) {
    const envPath = envVaultPath();
    if (!envPath) {
      throw new Error("STORAGE_NOT_CONFIGURED");
    }
    const resolved = path.resolve(envPath);
    vaultPathCache = resolved;
    return resolved;
  }

  const fromSettings = settingsVaultPath?.trim() || null;
  const resolved = fromSettings || vaultPathCache || envVaultPath();
  if (!resolved) {
    throw new Error("STORAGE_NOT_CONFIGURED");
  }
  if (fromSettings) {
    vaultPathCache = fromSettings;
  }
  return path.resolve(resolved);
}

function safeSegment(value: string): string {
  const normalized = value
    .replace(/[<>:"|?*\u0000-\u001f]/g, "_")
    .replace(/[/\\]+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!normalized || normalized === "." || normalized === "..") {
    throw new Error("INVALID_STORAGE_SEGMENT");
  }
  return normalized;
}

function safePath(relativePath: string): string {
  return relativePath
    .replace(/^\/+/, "")
    .split(/[/\\]+/)
    .filter((segment) => segment && segment !== "." && segment !== "..")
    .map(safeSegment)
    .join("/");
}

function ensureMarkdownExtension(filePath: string): string {
  if (/\.md$/i.test(filePath)) return filePath;
  return `${filePath}.md`;
}

/**
 * Project Documents: keep an explicit extension (pdf/png/docx/…);
 * extensionless paths still default to `.md` (folders + markdown notes).
 */
function ensureProjectDocumentPath(filePath: string): string {
  if (hasFileExtension(filePath)) return filePath;
  return ensureMarkdownExtension(filePath);
}

/**
 * Obsidian-style vault-relative keys:
 * Journal/{date}.md
 * Projects/{projectKey}/Documents/{path}  (.md default; other extensions kept)
 * Spaces/{path}.md
 */
export function buildStorageKey(
  type: "project" | "knowledge" | "journal",
  documentPath: string,
  projectKey?: string,
  _workspaceId?: string,
): string {
  const normalizedPath = safePath(documentPath);
  if (!normalizedPath) {
    throw new Error("INVALID_STORAGE_SEGMENT");
  }

  switch (type) {
    case "journal": {
      const base = normalizedPath.replace(/\.md$/i, "");
      return path.posix.join("Journal", ensureMarkdownExtension(base));
    }
    case "knowledge":
      return path.posix.join(
        VAULT_SPACES_FOLDER,
        ensureMarkdownExtension(normalizedPath),
      );
    case "project": {
      if (!projectKey) {
        throw new Error("PROJECT_KEY_REQUIRED");
      }
      return path.posix.join(
        "Projects",
        safeSegment(projectKey),
        "Documents",
        ensureProjectDocumentPath(normalizedPath),
      );
    }
  }
}

/**
 * Calendar day used for letter PDF filing.
 * Prefer Received Date; fall back to today. Uses local calendar parts so a
 * date-picker value stored as local midnight matches the UI day (not UTC).
 */
export function letterFilingCalendarParts(
  receivedDate?: Date | string | null,
  now: Date = new Date(),
): { yyyy: string; mm: string; dd: string; dateStamp: string } {
  const when =
    receivedDate instanceof Date
      ? receivedDate
      : receivedDate
        ? new Date(receivedDate)
        : now;
  const resolved = Number.isNaN(when.getTime()) ? now : when;
  const yyyy = String(resolved.getFullYear());
  const mm = String(resolved.getMonth() + 1).padStart(2, "0");
  const dd = String(resolved.getDate()).padStart(2, "0");
  return { yyyy, mm, dd, dateStamp: `${yyyy}-${mm}-${dd}` };
}

/**
 * Vault/file subject from a PDF display name.
 * Strips `.pdf` and a leading `YYYY-MM-DD - ` so filing can re-apply Received Date.
 */
export function letterPdfSubjectFromFilename(filename: string): string {
  const withoutExt = filename.trim().replace(/\.pdf$/i, "").trim();
  const withoutLeadingDate = withoutExt
    .replace(/^\d{4}-\d{2}-\d{2}\s*-\s*/, "")
    .trim();
  return withoutLeadingDate || withoutExt || "Letter";
}

/** Letter PDFs: Letters/YYYY/MM/YYYY-MM-DD - Subject.pdf */
export function buildLetterPdfStorageKey(input: {
  title: string;
  /** Prefer over title when set (renamed PDF / upload basename). */
  subject?: string | null;
  receivedDate?: Date | string | null;
  attachmentId?: string;
}): string {
  const { yyyy, mm, dateStamp } = letterFilingCalendarParts(input.receivedDate);
  const subject = safeSegment(
    (input.subject?.trim() || input.title.trim() || "Letter"),
  );
  const suffix = input.attachmentId
    ? ` (${safeSegment(input.attachmentId.slice(0, 8))})`
    : "";
  const fileName = `${dateStamp} - ${subject}${suffix}.pdf`;
  return path.posix.join("Letters", yyyy, mm, fileName);
}

/** Private/system blobs stay under .backsteros (not for Obsidian browsing). */
export function buildPrivateStorageKey(
  _workspaceId: string,
  category: "pdfs" | "avatars" | "attachments" | "finance-imports" | "space-covers",
  entityId: string,
  fileName: string,
): string {
  if (category === "avatars") {
    return path.posix.join(
      ".backsteros",
      "avatars",
      safeSegment(entityId),
      safeSegment(fileName),
    );
  }
  if (category === "space-covers") {
    return path.posix.join(
      ".backsteros",
      "space-covers",
      safeSegment(entityId),
      safeSegment(fileName),
    );
  }
  if (category === "attachments") {
    return path.posix.join(
      ".backsteros",
      "attachments",
      "tasks",
      safeSegment(entityId),
      safeSegment(fileName),
    );
  }
  if (category === "finance-imports") {
    return path.posix.join(
      ".backsteros",
      "finance-imports",
      safeSegment(entityId),
      safeSegment(fileName),
    );
  }
  // Legacy pdf helper — prefer buildLetterPdfStorageKey for new letters.
  return path.posix.join(
    ".backsteros",
    "pdfs",
    safeSegment(entityId),
    safeSegment(fileName),
  );
}

/**
 * Space folder cover / OG image under `.backsteros/space-covers/{spaceId}/…`.
 * Pass a content checksum suffix so re-uploads mint a new key (clients cache by
 * `coverStorageKey`; a fixed `cover` path left stale images on screen).
 */
export function buildSpaceCoverStorageKey(
  spaceDocumentId: string,
  contentChecksum?: string | null,
): string {
  const suffix = (contentChecksum ?? "")
    .replace(/[^a-f0-9]/gi, "")
    .slice(0, 12);
  const fileName = suffix ? `cover-${suffix}` : "cover";
  return buildPrivateStorageKey("", "space-covers", spaceDocumentId, fileName);
}

/** Task description images under `.backsteros/attachments/tasks/{taskId}/…`. */
export function buildTaskImageStorageKey(
  taskId: string,
  imageId: string,
  extension: string,
): string {
  const ext = safeSegment(extension.replace(/^\./, "") || "bin");
  return buildPrivateStorageKey(
    "",
    "attachments",
    taskId,
    `${safeSegment(imageId)}.${ext}`,
  );
}

/** Meeting transcript JSON under `.backsteros/meeting-transcripts/{meetingId}/…`. */
export function buildMeetingTranscriptStorageKey(meetingId: string): string {
  return path.posix.join(
    ".backsteros",
    "meeting-transcripts",
    safeSegment(meetingId),
    "transcript.json",
  );
}

export function isMeetingTranscriptStorageKey(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return /^\.backsteros\/meeting-transcripts\/[^/]+\/transcript\.json$/.test(
    normalized,
  );
}

/** Meeting video under `.backsteros/meeting-recordings/{meetingId}/recording.{ext}`. */
export function buildMeetingRecordingStorageKey(
  meetingId: string,
  fileName: string,
): string {
  const trimmed = fileName.trim() || "recording.bin";
  const extMatch = trimmed.match(/\.([a-z0-9]{1,16})$/i);
  const ext = safeSegment(extMatch?.[1]?.toLowerCase() || "bin");
  return path.posix.join(
    ".backsteros",
    "meeting-recordings",
    safeSegment(meetingId),
    `recording.${ext}`,
  );
}

export function isMeetingRecordingStorageKey(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return /^\.backsteros\/meeting-recordings\/[^/]+\/recording\.[a-z0-9]{1,16}$/i.test(
    normalized,
  );
}

/** Planned social media under `.backsteros/attachments/social-{postId}/…`. */
export function buildSocialPostMediaStorageKey(
  postId: string,
  mediaId: string,
  extension: string,
): string {
  const ext = safeSegment(extension.replace(/^\./, "") || "bin");
  return buildPrivateStorageKey(
    "",
    "attachments",
    `social-${safeSegment(postId)}`,
    `${safeSegment(mediaId)}.${ext}`,
  );
}

/** Task file attachments under `.backsteros/attachments/tasks/{taskId}/…`. */
export function buildTaskAttachmentStorageKey(
  taskId: string,
  attachmentId: string,
  fileName: string,
): string {
  const trimmed = fileName.trim() || "attachment";
  const extMatch = trimmed.match(/\.([a-z0-9]{1,16})$/i);
  const ext = safeSegment(extMatch?.[1]?.toLowerCase() || "bin");
  const baseName = extMatch
    ? trimmed.slice(0, -extMatch[0].length)
    : trimmed;
  const base = safeSegment(baseName.trim() || "attachment");
  const suffix = safeSegment(attachmentId.slice(0, 8) || "att");
  return buildPrivateStorageKey(
    "",
    "attachments",
    taskId,
    `${base}-${suffix}.${ext}`,
  );
}

/** Shell chat attachments under `.backsteros/attachments/chat-{threadId}/…`. */
export function buildChatAttachmentStorageKey(
  threadId: string,
  attachmentId: string,
  fileName: string,
): string {
  return buildTaskAttachmentStorageKey(
    `chat-${safeSegment(threadId)}`,
    attachmentId,
    fileName,
  );
}

/** @deprecated Use {@link buildTaskAttachmentStorageKey}. */
export function buildTaskPdfAttachmentStorageKey(
  taskId: string,
  attachmentId: string,
  fileName: string,
): string {
  return buildTaskAttachmentStorageKey(taskId, attachmentId, fileName);
}

export function assertPrivateStorageKey(
  _workspaceId: string,
  key: string,
): void {
  assertVaultRelativeKey(key);
}

export function assertVaultRelativeKey(key: string): void {
  const normalized = key.replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.includes("..") ||
    path.isAbsolute(key)
  ) {
    throw new Error("STORAGE_KEY_OUTSIDE_WORKSPACE");
  }
}

export function checksumForContent(content: string | Uint8Array): string {
  return createHash("sha256")
    .update(typeof content === "string" ? Buffer.from(content, "utf8") : content)
    .digest("hex");
}

/** First 32 hex chars of sha256 — `documents.content_etag` / putObject etag. */
export function documentContentEtag(content: string | Uint8Array): string {
  return checksumForContent(content).slice(0, 32);
}

export function snippetForContent(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= SNIPPET_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, SNIPPET_LENGTH)}…`;
}

/** Map legacy `Knowledge Base/…` keys into Second brain under Spaces. */
export function normalizeVaultRelativeKey(key: string): string {
  return rewriteLegacyKnowledgeBaseStorageKey(key);
}

function vaultAbsoluteCandidates(root: string, key: string): string[] {
  const preferredKey = normalizeVaultRelativeKey(key);
  const preferred = path.resolve(root, preferredKey);
  const candidates = [preferred];
  const seen = new Set([preferred]);

  const add = (relative: string) => {
    const absolute = path.resolve(root, relative);
    if (seen.has(absolute)) return;
    seen.add(absolute);
    candidates.push(absolute);
  };

  // Pre-Second-brain Spaces layout: Spaces/{path}
  const posix = key.replace(/\\/g, "/");
  if (
    posix === VAULT_SPACES_FOLDER_LEGACY ||
    posix.startsWith(`${VAULT_SPACES_FOLDER_LEGACY}/`)
  ) {
    add(`${VAULT_SPACES_FOLDER}${posix.slice(VAULT_SPACES_FOLDER_LEGACY.length)}`);
    add(posix);
  }

  // Preferred Spaces/knowledge-base/second-brain/… also try legacy KB root.
  if (
    preferredKey === path.posix.join(VAULT_SPACES_FOLDER, SPACES_SECOND_BRAIN_RELATIVE) ||
    preferredKey.startsWith(
      `${path.posix.join(VAULT_SPACES_FOLDER, SPACES_SECOND_BRAIN_RELATIVE)}/`,
    )
  ) {
    const suffix = preferredKey.slice(
      path.posix.join(VAULT_SPACES_FOLDER, SPACES_SECOND_BRAIN_RELATIVE).length,
    );
    add(`${VAULT_SPACES_FOLDER_LEGACY}${suffix}`);
  }

  // Portal space moved Support ← Second brain. Metadata may already point at
  // Spaces/support/portal/… while bytes remain under second-brain/portal/….
  const supportPortalPrefix = path.posix.join(
    VAULT_SPACES_FOLDER,
    SPACES_CATEGORY_SUPPORT,
    "portal",
  );
  const secondBrainPortalPrefix = path.posix.join(
    VAULT_SPACES_FOLDER,
    SPACES_SECOND_BRAIN_RELATIVE,
    "portal",
  );
  if (
    preferredKey === supportPortalPrefix ||
    preferredKey.startsWith(`${supportPortalPrefix}/`)
  ) {
    const suffix = preferredKey.slice(supportPortalPrefix.length);
    add(`${secondBrainPortalPrefix}${suffix}`);
  }
  if (
    preferredKey === secondBrainPortalPrefix ||
    preferredKey.startsWith(`${secondBrainPortalPrefix}/`)
  ) {
    const suffix = preferredKey.slice(secondBrainPortalPrefix.length);
    add(`${supportPortalPrefix}${suffix}`);
  }

  return candidates;
}

async function absolutePathForKey(
  key: string,
  settingsVaultPath?: string | null,
  mode: "read" | "write" = "read",
): Promise<string> {
  assertVaultRelativeKey(key);
  const root = await resolveVaultPath(settingsVaultPath);
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const candidates = vaultAbsoluteCandidates(root, key);
  const preferred = candidates[0]!;

  if (mode === "write") {
    // Never recreate legacy Knowledge Base/ — always write the preferred Spaces path.
    if (preferred !== root && !preferred.startsWith(rootWithSep)) {
      throw new Error("STORAGE_KEY_OUTSIDE_WORKSPACE");
    }
    return preferred;
  }

  for (const absolute of candidates) {
    if (absolute !== root && !absolute.startsWith(rootWithSep)) {
      throw new Error("STORAGE_KEY_OUTSIDE_WORKSPACE");
    }
    try {
      await access(absolute, constants.F_OK);
      return absolute;
    } catch {
      // try next candidate
    }
  }
  if (preferred !== root && !preferred.startsWith(rootWithSep)) {
    throw new Error("STORAGE_KEY_OUTSIDE_WORKSPACE");
  }
  return preferred;
}

/**
 * Move loose files/folders at the Spaces root into Second brain so the
 * category layout (Knowledge Base / Support / Websites) stays clean.
 */
async function migrateLooseSpacesEntries(spacesRoot: string): Promise<void> {
  const secondBrain = path.join(
    spacesRoot,
    ...SPACES_SECOND_BRAIN_RELATIVE.split("/"),
  );
  await mkdir(secondBrain, { recursive: true });
  let entries;
  try {
    entries = await readdir(spacesRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (SPACES_TOP_LEVEL_CATEGORY_NAMES.has(entry.name)) continue;
    await movePathBestEffort(
      path.join(spacesRoot, entry.name),
      path.join(secondBrain, entry.name),
    );
  }
}

/**
 * When `Spaces/` was created beside a legacy vault-root `Knowledge Base/`,
 * merge that folder’s contents into Second brain (do not leave files stranded).
 */
async function migrateLegacyKnowledgeBaseBesideSpaces(
  vaultRoot: string,
  spacesRoot: string,
): Promise<void> {
  const legacy = path.join(vaultRoot, VAULT_SPACES_FOLDER_LEGACY);
  try {
    await access(legacy, constants.F_OK);
  } catch {
    return;
  }

  const secondBrain = path.join(
    spacesRoot,
    ...SPACES_SECOND_BRAIN_RELATIVE.split("/"),
  );
  await mkdir(secondBrain, { recursive: true });

  let entries;
  try {
    entries = await readdir(legacy, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    await movePathBestEffort(
      path.join(legacy, entry.name),
      path.join(secondBrain, entry.name),
    );
  }

  try {
    const leftover = await readdir(legacy);
    const meaningful = leftover.filter((name) => !name.startsWith("."));
    if (meaningful.length === 0) {
      await rm(legacy, { recursive: true, force: true });
    }
  } catch {
    // leave legacy folder if cleanup fails
  }
}

async function movePathBestEffort(from: string, to: string): Promise<void> {
  if (path.resolve(from) === path.resolve(to)) return;
  try {
    await access(to, constants.F_OK);
  } catch {
    try {
      await mkdir(path.dirname(to), { recursive: true });
      await rename(from, to);
    } catch {
      // best-effort migration
    }
    return;
  }

  // Destination exists — merge directories; for files keep newer then drop source.
  let fromStat;
  let toStat;
  try {
    fromStat = await stat(from);
    toStat = await stat(to);
  } catch {
    return;
  }

  if (fromStat.isDirectory() && toStat.isDirectory()) {
    const fromEntries = await readdir(from, { withFileTypes: true }).catch(
      () => null,
    );
    if (fromEntries) {
      for (const entry of fromEntries) {
        if (entry.name.startsWith(".")) continue;
        await movePathBestEffort(
          path.join(from, entry.name),
          path.join(to, entry.name),
        );
      }
    }
    try {
      await rm(from, { recursive: true, force: true });
    } catch {
      // leave non-empty leftovers
    }
    return;
  }

  if (fromStat.isFile() && toStat.isFile()) {
    // Destination already has the note (canonical Second brain) — drop the
    // leftover Knowledge Base copy so the legacy tree can be removed.
    try {
      await unlink(from);
    } catch {
      // best-effort
    }
    return;
  }

  // Type mismatch — prefer destination layout; drop the legacy path.
  try {
    await rm(from, { recursive: true, force: true });
  } catch {
    // best-effort
  }
}

/** Rewrite vault-relative storage keys after Knowledge Base → Second brain move. */
export function rewriteLegacyKnowledgeBaseStorageKey(key: string): string {
  const posix = key.replace(/\\/g, "/");
  const prefix = `${VAULT_SPACES_FOLDER_LEGACY}/`;
  if (posix === VAULT_SPACES_FOLDER_LEGACY) {
    return path.posix.join(VAULT_SPACES_FOLDER, SPACES_SECOND_BRAIN_RELATIVE);
  }
  if (posix.startsWith(prefix)) {
    return path.posix.join(
      VAULT_SPACES_FOLDER,
      SPACES_SECOND_BRAIN_RELATIVE,
      posix.slice(prefix.length),
    );
  }
  return key;
}

export async function ensureVaultStructure(
  vaultPath: string,
): Promise<void> {
  const root = path.resolve(vaultPath);
  await mkdir(root, { recursive: true });

  const legacySpaces = path.join(root, VAULT_SPACES_FOLDER_LEGACY);
  const spaces = path.join(root, VAULT_SPACES_FOLDER);
  try {
    await access(legacySpaces, constants.F_OK);
    try {
      await access(spaces, constants.F_OK);
    } catch {
      await rename(legacySpaces, spaces);
    }
  } catch {
    // no legacy folder
  }

  for (const folder of VAULT_ROOT_FOLDERS) {
    await mkdir(path.join(root, folder), { recursive: true });
  }

  for (const relative of SPACES_HIERARCHY_FOLDERS) {
    await mkdir(path.join(spaces, ...relative.split("/")), {
      recursive: true,
    });
  }
  // Merge a leftover vault-root "Knowledge Base/" into Second brain when both
  // it and Spaces/ exist (rename-only migration cannot run in that case).
  await migrateLegacyKnowledgeBaseBesideSpaces(root, spaces);
  await migrateLooseSpacesEntries(spaces);

  // Keep an empty placeholder so Obsidian shows the folder.
  const gitkeep = path.join(root, "Projects", ".gitkeep");
  try {
    await access(gitkeep, constants.F_OK);
  } catch {
    await writeFile(gitkeep, "", "utf8");
  }
}

/** Vault-relative project root: `Projects/{KEY}`. */
export function buildProjectVaultRelativeRoot(projectKey: string): string {
  return path.posix.join("Projects", safeSegment(projectKey));
}

/** Absolute path to a project's vault folder under the configured vault root. */
export function buildProjectVaultAbsolutePath(
  vaultRoot: string,
  projectKey: string,
): string {
  return path.join(
    path.resolve(vaultRoot),
    "Projects",
    safeSegment(projectKey),
  );
}

export type EnsureProjectVaultFoldersResult = {
  projectVaultPath: string;
  createdSkill: boolean;
};

export type RenameProjectVaultFolderResult = {
  projectVaultPath: string;
  renamed: boolean;
  previousProjectVaultPath: string | null;
};

async function directoryHasFiles(dir: string): Promise<boolean> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(dir, entry.name);
    if (entry.isFile()) return true;
    if (entry.isDirectory()) {
      if (await directoryHasFiles(absolute)) return true;
    }
  }
  return false;
}

/**
 * Fail before a DB key write when `Projects/{toKey}` already has files.
 * OS-49: keeps project.key and vault folders aligned on rename failure.
 */
export async function assertProjectVaultRenameAllowed(
  fromKey: string,
  toKey: string,
  settingsVaultPath?: string | null,
): Promise<void> {
  const root = await resolveVaultPath(settingsVaultPath);
  const fromPath = buildProjectVaultAbsolutePath(root, fromKey);
  const toPath = buildProjectVaultAbsolutePath(root, toKey);
  if (fromPath === toPath) return;

  let destinationExists = false;
  try {
    await access(toPath, constants.F_OK);
    destinationExists = true;
  } catch (error) {
    if (
      !(
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: string }).code === "ENOENT"
      )
    ) {
      throw error;
    }
  }
  if (destinationExists && (await directoryHasFiles(toPath))) {
    throw new Error("PROJECT_VAULT_TARGET_EXISTS");
  }
}

/**
 * Remove `Projects/{projectKey}` when present (e.g. leftover after a key rename
 * so vault sync does not copy the old folder back to the Mac).
 */
export async function removeProjectVaultFolderIfPresent(
  projectKey: string,
  settingsVaultPath?: string | null,
): Promise<boolean> {
  const root = await resolveVaultPath(settingsVaultPath);
  const projectPath = buildProjectVaultAbsolutePath(root, projectKey);
  try {
    await access(projectPath, constants.F_OK);
  } catch {
    return false;
  }
  await rm(projectPath, { recursive: true, force: true });
  return true;
}

/**
 * Rename `Projects/{fromKey}` → `Projects/{toKey}` after a project code change.
 * No-op when the source folder is missing (caller should ensure the new path).
 */
export async function renameProjectVaultFolder(
  fromKey: string,
  toKey: string,
  settingsVaultPath?: string | null,
): Promise<RenameProjectVaultFolderResult> {
  const root = await resolveVaultPath(settingsVaultPath);
  const fromPath = buildProjectVaultAbsolutePath(root, fromKey);
  const toPath = buildProjectVaultAbsolutePath(root, toKey);

  if (fromPath === toPath) {
    return {
      projectVaultPath: toPath,
      renamed: false,
      previousProjectVaultPath: null,
    };
  }

  try {
    await access(fromPath, constants.F_OK);
  } catch {
    return {
      projectVaultPath: toPath,
      renamed: false,
      previousProjectVaultPath: null,
    };
  }

  await assertProjectVaultRenameAllowed(fromKey, toKey, settingsVaultPath);

  let destinationExists = false;
  try {
    await access(toPath, constants.F_OK);
    destinationExists = true;
  } catch (error) {
    if (
      !(
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: string }).code === "ENOENT"
      )
    ) {
      throw error;
    }
  }

  if (destinationExists) {
    // Empty destination only — assertProjectVaultRenameAllowed already rejected
    // non-empty targets.
    await rm(toPath, { recursive: true, force: true });
  }

  await mkdir(path.dirname(toPath), { recursive: true });
  await rename(fromPath, toPath);
  return {
    projectVaultPath: toPath,
    renamed: true,
    previousProjectVaultPath: fromPath,
  };
}

/**
 * Rewrite vault-relative document keys when a project code changes.
 * `Projects/{from}/…` → `Projects/{to}/…`
 */
export function rewriteProjectStorageKeyPrefix(
  storageKey: string,
  fromProjectKey: string,
  toProjectKey: string,
): string | null {
  const fromPrefix = `${buildProjectVaultRelativeRoot(fromProjectKey)}/`;
  const toPrefix = `${buildProjectVaultRelativeRoot(toProjectKey)}/`;
  if (!storageKey.startsWith(fromPrefix)) return null;
  return `${toPrefix}${storageKey.slice(fromPrefix.length)}`;
}

/**
 * Map an absolute local working directory under the old vault project root
 * onto the renamed root (or return null when it is unrelated).
 */
export function rewriteProjectVaultWorkingDirectory(
  localWorkingDirectory: string | null | undefined,
  fromProjectVaultPath: string,
  toProjectVaultPath: string,
): string | null {
  const current = localWorkingDirectory?.trim() || null;
  if (!current) return null;
  const fromRoot = path.resolve(fromProjectVaultPath);
  const toRoot = path.resolve(toProjectVaultPath);
  const resolved = path.resolve(current);
  if (resolved === fromRoot) return toRoot;
  const fromWithSep = fromRoot.endsWith(path.sep)
    ? fromRoot
    : `${fromRoot}${path.sep}`;
  if (!resolved.startsWith(fromWithSep)) return null;
  return path.join(toRoot, resolved.slice(fromWithSep.length));
}

/**
 * Ensure every project has a vault folder (even with no documents), plus a
 * `.cursor/skills` seed so agent chats started in this folder pick up project
 * rules/skills. Always includes `Codebase/`, `Documents/`, and `Updates/`.
 */
export async function ensureProjectVaultFolders(
  projectKey: string,
  settingsVaultPath?: string | null,
  _options?: ProjectVaultFolderOptions,
): Promise<EnsureProjectVaultFoldersResult> {
  const root = await resolveVaultPath(settingsVaultPath);
  const projectRoot = buildProjectVaultAbsolutePath(root, projectKey);

  for (const name of PROJECT_VAULT_BASE_FOLDERS) {
    await mkdir(path.join(projectRoot, name), { recursive: true });
  }

  const skillDir = path.join(
    projectRoot,
    ".cursor",
    "skills",
    PROJECT_VAULT_WORKFLOW_SKILL_ID,
  );
  await mkdir(skillDir, { recursive: true });

  const skillPath = path.join(skillDir, "SKILL.md");
  let createdSkill = false;
  try {
    await access(skillPath, constants.F_OK);
  } catch {
    await writeFile(skillPath, PROJECT_VAULT_WORKFLOW_SKILL_MARKDOWN, "utf8");
    createdSkill = true;
  }

  return { projectVaultPath: projectRoot, createdSkill };
}

export async function assertVaultPathUsable(vaultPath: string): Promise<void> {
  const root = path.resolve(vaultPath.trim());
  await mkdir(root, { recursive: true });
  await access(root, constants.R_OK | constants.W_OK);
  await ensureVaultStructure(root);
}

export function r2ObjectKey(key: string): string {
  return normalizeVaultRelativeKey(key).replace(/\\/g, "/");
}

/**
 * True when key is a non-Markdown file under Projects/{key}/Documents/.
 * Codebase, Markdown, Letters, Spaces, Journal, and .backsteros/ are excluded.
 */
export function isBinaryProjectDocumentStorageKey(key: string): boolean {
  const normalized = normalizeVaultRelativeKey(key).replace(/\\/g, "/");
  return (
    isProjectDocumentsVaultPath(normalized) &&
    !isMarkdownDocumentPath(normalized)
  );
}

/**
 * True when key is in the OS-230 Phase 2 R2-only vault scope:
 * - Letters/
 * - Spaces/ (plus legacy Second brain/ and Knowledge base/)
 * - Journal/
 * - Projects/{key}/Documents/ (both binary AND Markdown)
 * - Projects/{key}/Updates/
 * - .backsteros/ (attachments, avatars, space-covers, pdfs, finance-imports,
 *   meeting-transcripts, meeting-recordings, social-post-media; excludes
 *   .backsteros/replication/ local state files)
 *
 * Explicitly EXCLUDES Projects/{key}/Codebase/.
 */
export function isInR2AllVaultDataScope(key: string): boolean {
  const normalized = normalizeVaultRelativeKey(key).replace(/\\/g, "/");
  if (!normalized) return false;
  if (/^Projects\/[^/]+\/Codebase(?:\/|$)/i.test(normalized)) {
    return false;
  }
  if (normalized.startsWith(".backsteros/replication/")) {
    return false;
  }
  if (
    normalized.startsWith("Letters/") ||
    normalized.startsWith("Spaces/") ||
    normalized.startsWith("Second brain/") ||
    normalized.startsWith("Knowledge base/") ||
    normalized.startsWith("Journal/") ||
    normalized.startsWith(".backsteros/")
  ) {
    return true;
  }
  if (isProjectDocumentsVaultPath(normalized)) {
    return true;
  }
  if (/^Projects\/[^/]+\/Updates\//.test(normalized)) {
    return true;
  }
  return false;
}

/**
 * True when cloud Core should treat R2 as the sole persistent store for key.
 */
export function isR2OnlyStorageKey(
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isCloudR2OnlyAllVaultDataEnabled(env) && isInR2AllVaultDataScope(key)) {
    return true;
  }
  return (
    isCloudR2OnlyBinaryDocumentsEnabled(env) &&
    isBinaryProjectDocumentStorageKey(key)
  );
}

/** Parse a single HTTP Range: bytes=... header against totalSize. */
export function parseByteRange(
  rangeHeader: string | null | undefined,
  totalSize: number,
): { start: number; end: number } | null {
  const trimmed = rangeHeader?.trim();
  if (!trimmed) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) {
    throw new RangeNotSatisfiableError(totalSize);
  }
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) {
    throw new RangeNotSatisfiableError(totalSize);
  }
  if (totalSize <= 0) {
    throw new RangeNotSatisfiableError(0);
  }
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number.parseInt(rawEnd!, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      throw new RangeNotSatisfiableError(totalSize);
    }
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    end = rawEnd ? Number.parseInt(rawEnd, 10) : totalSize - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      throw new RangeNotSatisfiableError(totalSize);
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end };
}

/**
 * Remove ONLY the local disk copy for key. Never deletes from R2.
 * Returns true if a local file was unlinked, false if it was already absent.
 */
export async function evictLocalObject(
  key: string,
  settingsVaultPath?: string | null,
): Promise<boolean> {
  const absolute = await absolutePathForKey(key, settingsVaultPath);
  try {
    await unlink(absolute);
    return true;
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") return false;
    throw error;
  }
}

async function refreshLocalFromR2(
  key: string,
  absolute: string,
  local: Buffer | null,
): Promise<Buffer | null> {
  if (!isR2Configured()) return local;
  const remoteKey = r2ObjectKey(key);
  let remote: { lastModifiedMs: number } | null = null;
  try {
    remote = await headR2Object(remoteKey);
  } catch (error) {
    console.warn("[storage] R2 head failed", remoteKey, error);
    return local;
  }
  if (!remote) return local;
  let localMtime: number | null = null;
  if (local) {
    try {
      localMtime = (await stat(absolute)).mtimeMs;
    } catch {
      localMtime = null;
    }
  }
  if (!shouldRefreshLocalFromRemote(localMtime, remote.lastModifiedMs)) {
    return local;
  }
  const downloaded = await getR2Object(remoteKey);
  if (!downloaded) return local;
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, downloaded.bytes);
  const stamped = new Date(remote.lastModifiedMs || Date.now());
  await utimes(absolute, stamped, stamped);
  return downloaded.bytes;
}

async function mirrorMoveToR2(
  fromKey: string,
  toKey: string,
  toAbsolute: string,
): Promise<void> {
  if (!isR2Configured()) return;
  const from = r2ObjectKey(fromKey);
  const to = r2ObjectKey(toKey);
  const copied = await copyR2Object(from, to);
  if (copied && from !== to) {
    await deleteR2Object(from);
    return;
  }
  const bytes = await readFile(toAbsolute);
  const contentType = contentTypeForDocumentPath(to);
  await putR2Object(to, bytes, contentType);
}

export async function putObject(
  key: string,
  body: string | Uint8Array,
  contentType: string = DEFAULT_CONTENT_TYPE,
  settingsVaultPath?: string | null,
): Promise<{ etag: string | null; byteSize: number }> {
  const bytes =
    typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  if (isR2OnlyStorageKey(key)) {
    if (isR2UploadTempSpoolFallbackEnabled()) {
      const tempPath = path.join(
        os.tmpdir(),
        "backsteros-r2-put-" + randomUUID() + ".tmp",
      );
      try {
        await writeFile(tempPath, bytes);
        await putR2ObjectFile(
          r2ObjectKey(key),
          tempPath,
          bytes.byteLength,
          contentType,
        );
      } finally {
        await rm(tempPath, { force: true });
      }
    } else {
      await putR2Object(r2ObjectKey(key), bytes, contentType);
    }
    return {
      etag: documentContentEtag(bytes),
      byteSize: bytes.byteLength,
    };
  }
  const absolute = await absolutePathForKey(key, settingsVaultPath, "write");
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, bytes);
  if (isR2Configured()) {
    await putR2Object(r2ObjectKey(key), bytes, contentType);
    const now = new Date();
    await utimes(absolute, now, now);
  }
  return {
    etag: documentContentEtag(bytes),
    byteSize: bytes.byteLength,
  };
}

export async function putObjectStream(
  key: string,
  input: FileInputStream,
  contentType: string,
  maxBytes: number,
): Promise<{ etag: string; byteSize: number; checksum: string }> {
  if (isR2OnlyStorageKey(key)) {
    if (isR2UploadTempSpoolFallbackEnabled()) {
      const tempPath = path.join(
        os.tmpdir(),
        "backsteros-r2-upload-" + randomUUID() + ".tmp",
      );
      try {
        const stored = await writeStreamToFile(tempPath, input, {
          maxBytes,
          rejectEmpty: true,
        });
        await putR2ObjectFile(
          r2ObjectKey(key),
          tempPath,
          stored.byteSize,
          contentType,
        );
        return {
          etag: stored.checksum.slice(0, 32),
          byteSize: stored.byteSize,
          checksum: stored.checksum,
        };
      } finally {
        await rm(tempPath, { force: true });
      }
    }
    const stored = await putR2ObjectStream(
      r2ObjectKey(key),
      input,
      contentType,
      { maxBytes, rejectEmpty: true },
    );
    return {
      etag: stored.etag,
      byteSize: stored.byteSize,
      checksum: stored.checksum,
    };
  }
  const absolute = await absolutePathForKey(key, undefined, "write");
  await mkdir(path.dirname(absolute), { recursive: true });
  const stored = await writeStreamToFile(absolute, input, {
    maxBytes,
    rejectEmpty: true,
  });
  if (isR2Configured()) {
    await putR2ObjectFile(r2ObjectKey(key), absolute, stored.byteSize, contentType);
    const now = new Date();
    await utimes(absolute, now, now);
  }
  return {
    etag: stored.checksum.slice(0, 32),
    byteSize: stored.byteSize,
    checksum: stored.checksum,
  };
}

export type ObjectReadStream = {
  stream: ReadableStream<Uint8Array>;
  statusCode: 200 | 206;
  contentType: string;
  contentLength: number;
  contentRange: string | null;
  acceptRanges: "bytes";
  source: "r2" | "disk";
};

/**
 * Stream an object for HTTP download with optional HTTP Range support.
 * In R2-only mode, streams directly from R2 without writing to local disk.
 */
export async function getObjectStream(
  key: string,
  options?: { range?: string | null },
): Promise<ObjectReadStream> {
  if (isR2OnlyStorageKey(key)) {
    const remote = await getR2ObjectStream(r2ObjectKey(key), options?.range);
    if (!remote) {
      throw new Error("STORAGE_OBJECT_NOT_FOUND");
    }
    return {
      stream: Readable.toWeb(remote.body) as ReadableStream<Uint8Array>,
      statusCode: remote.statusCode === 206 ? 206 : 200,
      contentType: remote.contentType || contentTypeForDocumentPath(key),
      contentLength: remote.contentLength ?? 0,
      contentRange: remote.contentRange,
      acceptRanges: "bytes",
      source: "r2",
    };
  }
  const file = await getObjectFile(key);
  const parsedRange = parseByteRange(options?.range, file.byteSize);
  if (parsedRange) {
    const { start, end } = parsedRange;
    return {
      stream: Readable.toWeb(
        createReadStream(file.absolute, { start, end }),
      ) as ReadableStream<Uint8Array>,
      statusCode: 206,
      contentType: file.contentType,
      contentLength: end - start + 1,
      contentRange: "bytes " + start + "-" + end + "/" + file.byteSize,
      acceptRanges: "bytes",
      source: "disk",
    };
  }
  return {
    stream: fileWebStream(file.absolute),
    statusCode: 200,
    contentType: file.contentType,
    contentLength: file.byteSize,
    contentRange: null,
    acceptRanges: "bytes",
    source: "disk",
  };
}

/** Resolve a binary object on disk without loading its contents into memory. */
export async function getObjectFile(
  key: string,
): Promise<{ absolute: string; byteSize: number; contentType: string }> {
  let absolute = await absolutePathForKey(key);
  const preferred = await absolutePathForKey(key, undefined, "write");
  let info = await stat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info && absolute !== preferred) {
    await mkdir(path.dirname(preferred), { recursive: true });
    try {
      await rename(absolute, preferred);
      absolute = preferred;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await writeStreamToFile(preferred, createReadStream(absolute), {
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
      await unlink(absolute);
      absolute = preferred;
    }
  }
  if (isR2Configured()) {
    let remote: { lastModifiedMs: number } | null = null;
    try {
      remote = await headR2Object(r2ObjectKey(key));
    } catch (error) {
      console.warn("[storage] R2 head failed", r2ObjectKey(key), error);
    }
    if (remote && (!info || shouldRefreshLocalFromRemote(info.mtimeMs, remote.lastModifiedMs))) {
      const downloaded = await getR2ObjectStream(r2ObjectKey(key));
      if (downloaded) {
        try {
          await writeStreamToFile(
            preferred,
            downloaded.body as AsyncIterable<Uint8Array>,
            { maxBytes: Number.MAX_SAFE_INTEGER },
          );
        } finally {
          downloaded.body.destroy();
        }
        const stamped = new Date(remote.lastModifiedMs || Date.now());
        await utimes(preferred, stamped, stamped);
        absolute = preferred;
      }
    }
  }
  info = await stat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) throw new Error("STORAGE_OBJECT_NOT_FOUND");
  return {
    absolute,
    byteSize: info.size,
    contentType: contentTypeForDocumentPath(preferred),
  };
}

export async function getObjectFileMetadata(key: string) {
  if (isR2OnlyStorageKey(key)) {
    const remote = await getR2ObjectStream(r2ObjectKey(key));
    if (!remote) {
      throw new Error("STORAGE_OBJECT_NOT_FOUND");
    }
    const hash = createHash("sha256");
    let byteSize = 0;
    try {
      for await (const chunk of remote.body) {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        hash.update(buf);
        byteSize += buf.byteLength;
      }
    } finally {
      remote.body.destroy();
    }
    return {
      absolute: "",
      byteSize,
      contentType: remote.contentType || contentTypeForDocumentPath(key),
      checksum: hash.digest("hex"),
    };
  }
  const file = await getObjectFile(key);
  const hashed = await hashFileStream(file.absolute);
  return { ...file, byteSize: hashed.byteSize, checksum: hashed.checksum };
}

export type GetObjectOptions = {
  /**
   * When local bytes exist and their etag matches, skip the R2 freshness HEAD.
   * Document retrieve uses this so up to N candidates do not each pay a remote
   * round-trip when the vault already matches Postgres `content_etag`.
   */
  expectedEtag?: string | null;
  /**
   * When true and local bytes exist, skip R2 refresh (trust disk). Prefer
   * `expectedEtag` when the caller has a content hash from metadata.
   */
  skipRemoteRefresh?: boolean;
};

function shouldSkipRemoteRefresh(
  bytes: Buffer,
  options?: GetObjectOptions,
): boolean {
  if (options?.skipRemoteRefresh) return true;
  const expected = options?.expectedEtag?.trim();
  if (!expected) return false;
  return documentContentEtag(bytes) === expected;
}

export async function getObject(
  key: string,
  settingsVaultPath?: string | null,
  options?: GetObjectOptions,
): Promise<{
  body: string;
  bytes: Uint8Array;
  etag: string | null;
  contentType: string;
  byteSize: number;
}> {
  if (isR2OnlyStorageKey(key)) {
    const remote = await getR2Object(r2ObjectKey(key));
    if (!remote) {
      throw new Error("STORAGE_OBJECT_NOT_FOUND");
    }
    return {
      body: remote.bytes.toString("utf8"),
      bytes: remote.bytes,
      etag: documentContentEtag(remote.bytes),
      contentType: remote.contentType || contentTypeForDocumentPath(key),
      byteSize: remote.bytes.byteLength,
    };
  }
  const absolute = await absolutePathForKey(key, settingsVaultPath);
  const preferred = await absolutePathForKey(key, settingsVaultPath, "write");
  let bytes: Buffer | null = null;
  try {
    bytes = await readFile(absolute);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code !== "ENOENT") throw error;
  }

  // Heal path drift (e.g. Portal under Support while bytes stay in Second brain).
  if (bytes && absolute !== preferred) {
    try {
      await mkdir(path.dirname(preferred), { recursive: true });
      try {
        await rename(absolute, preferred);
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code)
            : "";
        if (code === "EXDEV") {
          await writeFile(preferred, bytes);
          await unlink(absolute);
        } else if (code !== "ENOENT") {
          // Preferred may already exist — keep serving bytes we read.
          console.warn(
            "[storage] vault reconcile after read failed",
            key,
            absolute,
            "→",
            preferred,
            error,
          );
        }
      }
    } catch (error) {
      console.warn("[storage] vault reconcile mkdir failed", key, error);
    }
  }

  // Missing local → always try R2. Present + matching etag / explicit skip →
  // avoid per-file HEAD latency (dominant on cloud document retrieve).
  if (!(bytes && shouldSkipRemoteRefresh(bytes, options))) {
    const refreshed = await refreshLocalFromR2(key, preferred, bytes);
    if (refreshed) bytes = refreshed;
  }
  if (!bytes) throw new Error("STORAGE_OBJECT_NOT_FOUND");

  return {
    body: bytes.toString("utf8"),
    bytes,
    etag: documentContentEtag(bytes),
    contentType: contentTypeForDocumentPath(preferred),
    byteSize: bytes.byteLength,
  };
}

export async function deleteObject(
  key: string,
  settingsVaultPath?: string | null,
): Promise<void> {
  const absolute = await absolutePathForKey(key, settingsVaultPath);
  try {
    await unlink(absolute);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") {
      if (isR2Configured()) await deleteR2Object(r2ObjectKey(key));
      return;
    }
    throw error;
  }
  if (isR2Configured()) await deleteR2Object(r2ObjectKey(key));
}

/**
 * If bytes for `key` only exist at a legacy candidate path, move them to the
 * canonical preferred key. No-op when already aligned or missing.
 */
export async function reconcileObjectToPreferredKey(
  key: string,
  settingsVaultPath?: string | null,
): Promise<boolean> {
  if (isR2OnlyStorageKey(key)) {
    return false;
  }
  const preferred = await absolutePathForKey(key, settingsVaultPath, "write");
  try {
    await access(preferred, constants.F_OK);
    return false;
  } catch {
    // continue — preferred missing
  }

  const found = await absolutePathForKey(key, settingsVaultPath, "read");
  if (found === preferred) {
    try {
      await access(preferred, constants.F_OK);
      return false;
    } catch {
      throw new Error("STORAGE_OBJECT_NOT_FOUND");
    }
  }

  await mkdir(path.dirname(preferred), { recursive: true });
  try {
    await rename(found, preferred);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") {
      throw new Error("STORAGE_OBJECT_NOT_FOUND");
    }
    if (code === "EXDEV") {
      const bytes = await readFile(found);
      await writeFile(preferred, bytes);
      await unlink(found);
      return true;
    }
    throw error;
  }
  return true;
}

/** Move a vault object to a new key (reconciles when keys match but path drifted). */
export async function moveObject(
  fromKey: string,
  toKey: string,
  settingsVaultPath?: string | null,
): Promise<void> {
  if (fromKey === toKey) {
    if (!isR2OnlyStorageKey(fromKey)) {
      await reconcileObjectToPreferredKey(fromKey, settingsVaultPath);
    }
    return;
  }
  const r2Only = isR2OnlyStorageKey(fromKey) || isR2OnlyStorageKey(toKey);
  if (r2Only) {
    const fromR2 = r2ObjectKey(fromKey);
    const toR2 = r2ObjectKey(toKey);
    const copied = await copyR2Object(fromR2, toR2);
    if (copied) {
      if (fromR2 !== toR2) await deleteR2Object(fromR2);
      return;
    }
    const fromAbsolute = await absolutePathForKey(fromKey, settingsVaultPath);
    let info;
    try {
      info = await stat(fromAbsolute);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ENOENT") throw new Error("STORAGE_OBJECT_NOT_FOUND");
      throw error;
    }
    await putR2ObjectFile(
      toR2,
      fromAbsolute,
      info.size,
      contentTypeForDocumentPath(toKey),
    );
    return;
  }
  const fromAbsolute = await absolutePathForKey(fromKey, settingsVaultPath);
  const toAbsolute = await absolutePathForKey(toKey, settingsVaultPath, "write");
  await mkdir(path.dirname(toAbsolute), { recursive: true });
  try {
    await rename(fromAbsolute, toAbsolute);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") {
      if (isR2Configured()) {
        const fromR2 = r2ObjectKey(fromKey);
        const toR2 = r2ObjectKey(toKey);
        const copied = await copyR2Object(fromR2, toR2);
        if (copied) {
          if (fromR2 !== toR2) await deleteR2Object(fromR2);
          return;
        }
      }
      throw new Error("STORAGE_OBJECT_NOT_FOUND");
    }
    // Cross-device rename fallback.
    if (code === "EXDEV") {
      const bytes = await readFile(fromAbsolute);
      await writeFile(toAbsolute, bytes);
      await unlink(fromAbsolute);
      await mirrorMoveToR2(fromKey, toKey, toAbsolute);
      return;
    }
    throw error;
  }
  await mirrorMoveToR2(fromKey, toKey, toAbsolute);
}

/**
 * Move R2 objects under Projects/{fromKey}/Documents/ to Projects/{toKey}/Documents/
 * during a project key rename. Works whether or not local vault copies exist.
 */
export async function renameProjectR2Documents(
  fromKey: string,
  toKey: string,
  storageKeys: readonly string[] = [],
): Promise<Array<{ from: string; to: string }>> {
  if (!isR2Configured() || fromKey === toKey) return [];
  const prefixes = [
    "Projects/" + safeSegment(fromKey) + "/Documents/",
    "Projects/" + safeSegment(fromKey) + "/Updates/",
  ];
  const candidates = new Set<string>();
  for (const prefix of prefixes) {
    const listed = await listR2Objects(prefix);
    for (const item of listed) {
      candidates.add(item.key);
    }
  }
  for (const key of storageKeys) {
    const normalized = r2ObjectKey(key);
    if (prefixes.some((p) => normalized.startsWith(p))) {
      candidates.add(normalized);
    }
  }
  const moved: Array<{ from: string; to: string }> = [];
  for (const from of candidates) {
    const to = rewriteProjectStorageKeyPrefix(from, fromKey, toKey);
    if (!to || to === from) continue;
    const copied = await copyR2Object(from, to);
    if (copied) {
      await deleteR2Object(from);
      moved.push({ from, to });
    }
  }
  return moved;
}
