/**
 * Continuous vault twinning on the core-replication tick.
 * Local role: pull from peer (LWW by mtime) then push local changes.
 * Cloud role: serves vault HTTP only.
 * Replicates all `.md` plus allowlisted binaries under Projects/{key}/Documents/.
 * macOS junk / node_modules / hidden dirs are never synced.
 *
 * Local listing is manifest-first: a no-change tick reuses vault-manifest.json
 * (no full walk). fs.watch marks dirty paths; only those are re-stat'd.
 * Periodic full walk remains a safety net.
 */
import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { and, eq, gt, isNull } from "drizzle-orm";

import { db } from "../../db/index.js";
import { documents } from "../../db/schema.js";
import { isCodebaseStorageKey } from "../../lib/codebase-sync-rules.js";
import { appendOpsLog } from "../../lib/ops-log-buffer.js";
import {
  getR2Object,
  getR2ObjectStream,
  headR2Object,
  isR2Configured,
  isR2UploadTempSpoolFallbackEnabled,
  putR2Object,
  putR2ObjectFile,
  putR2ObjectStream,
} from "../../lib/r2-object-store.js";
import {
  getVaultPathCache,
  isBinaryProjectDocumentStorageKey,
  isInR2AllVaultDataScope,
  isR2OnlyStorageKey,
  isStorageConfigured,
  r2ObjectKey,
  resolveVaultPath,
  rewriteLegacyKnowledgeBaseStorageKey,
} from "../../lib/storage.js";
import { getCoreReplicationConfig } from "./config.js";
import {
  fileWebStream,
  hashFileStream,
  StreamFileError,
  writeStreamToFile,
} from "../../lib/stream-file.js";

import {
  contentTypeForDocumentPath,
  isMarkdownDocumentPath,
  isReplicableVaultFile,
  MAX_LEGACY_VAULT_FILE_BYTES,
  vaultReplicationMaxBytes,
} from "../../lib/project-document-files.js";
import {
  VaultPathError,
  applyDirtyVaultPathStats,
  applyPullToVaultListing,
  diffVaultManifest,
  filterVaultFileMetaList,
  isSkippedVaultRelativePath,
  normalizeVaultMarkdownPath,
  planVaultPull,
  planVaultPullDeletes,
  planVaultPush,
  pruneVaultManifest,
  resolveSafeVaultAbsolute,
  shouldPullVaultFile,
  shouldPushVaultFile,
  shouldSkipFullVaultWalk,
  shouldSkipVaultWalkDirectory,
  vaultFileMetaFromManifest,
  type VaultFileMeta,
  type VaultManifest,
  type VaultManifestDiff,
  type VaultManifestEntry,
} from "./vault-plan.js";

export {
  VaultPathError,
  applyDirtyVaultPathStats,
  diffVaultManifest,
  filterVaultFileMetaList,
  isSkippedVaultRelativePath,
  normalizeVaultMarkdownPath,
  planVaultPull,
  planVaultPullDeletes,
  planVaultPush,
  pruneVaultManifest,
  resolveSafeVaultAbsolute,
  shouldPullVaultFile,
  shouldPushVaultFile,
  shouldSkipFullVaultWalk,
  shouldSkipVaultWalkDirectory,
  vaultFileMetaFromManifest,
};
export type {
  VaultFileMeta,
  VaultManifest,
  VaultManifestDiff,
  VaultManifestEntry,
};

export const VAULT_MANIFEST_RELATIVE_PATH =
  ".backsteros/replication/vault-manifest.json";

export const VAULT_REPLICATION_PAGE_SIZE = 50;
/** @deprecated Prefer {@link vaultReplicationMaxBytes} per path. */
export const VAULT_MAX_MARKDOWN_BYTES = 5 * 1024 * 1024;
/** Safety net: full vault walk even when the dirty set is empty. */
export const VAULT_FULL_SCAN_EVERY_TICKS = 40;

const dirtyMarkdownPaths = new Set<string>();
let vaultWatcher: FSWatcher | null = null;
let vaultWatcherRoot: string | null = null;
let ticksSinceFullScan = 0;

/** Debounce local disk edits → Postgres content_version + SSE for open shells. */
const VAULT_LOCAL_HEAL_DEBOUNCE_MS = 200;
const pendingLocalHealPaths = new Set<string>();
let localHealTimer: ReturnType<typeof setTimeout> | null = null;

async function flushPendingLocalVaultHeals(): Promise<void> {
  const paths = [...pendingLocalHealPaths];
  pendingLocalHealPaths.clear();
  if (paths.length === 0) return;
  try {
    const { syncDocumentMetadataAfterVaultWrite } = await import(
      "../vault-document-metadata.js"
    );
    for (const relativePath of paths) {
      try {
        await syncDocumentMetadataAfterVaultWrite(relativePath);
      } catch (error) {
        console.warn(
          `[vault] local metadata heal failed for ${relativePath}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  } catch (error) {
    console.warn(
      "[vault] local metadata heal import failed:",
      error instanceof Error ? error.message : error,
    );
  }
}

function scheduleLocalVaultMetadataHeal(relativePath: string): void {
  pendingLocalHealPaths.add(relativePath.replace(/\\/g, "/"));
  if (localHealTimer) clearTimeout(localHealTimer);
  localHealTimer = setTimeout(() => {
    localHealTimer = null;
    void flushPendingLocalVaultHeals();
  }, VAULT_LOCAL_HEAL_DEBOUNCE_MS);
}

/** Test / ops: mark paths dirty (`*` = force full walk). */
export function markVaultMarkdownDirty(relativePath: string): void {
  const normalized = relativePath.replace(/\\/g, "/");
  if (normalized !== "*" && isSkippedVaultRelativePath(normalized)) return;
  dirtyMarkdownPaths.add(normalized);
}

/** Test helper: clear dirty set + tick counter (does not stop the watcher). */
export function resetVaultListingStateForTests(): void {
  dirtyMarkdownPaths.clear();
  ticksSinceFullScan = 0;
  pendingLocalHealPaths.clear();
  if (localHealTimer) {
    clearTimeout(localHealTimer);
    localHealTimer = null;
  }
}

/** Test helper: release the recursive watcher so the process can exit. */
export function stopVaultChangeWatcherForTests(): void {
  vaultWatcher?.close();
  vaultWatcher = null;
  vaultWatcherRoot = null;
}

export function peekVaultDirtyPathsForTests(): string[] {
  return [...dirtyMarkdownPaths].sort();
}

function noteVaultWatchEvent(filename: string | null): void {
  if (!filename) {
    dirtyMarkdownPaths.add("*");
    return;
  }
  const normalized = filename.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  // Ignore dependency / VCS / hidden paths entirely (no full rescan).
  for (const part of parts) {
    if (shouldSkipVaultWalkDirectory(part) || shouldSkipDirentName(part)) {
      return;
    }
  }
  const base = path.posix.basename(normalized);
  if (isReplicableVaultFile(normalized)) {
    dirtyMarkdownPaths.add(normalized);
    // Agent / editor wrote the vault file directly — bump content_version +
    // publish workspace SSE so open desktop shells refetch without waiting
    // for replication or a later GET heal.
    scheduleLocalVaultMetadataHeal(normalized);
    return;
  }
  // Non-replicable under an allowed path: only force a walk when a directory
  // entry changed (new file may have appeared). Ignore other asset noise.
  if (parts.length === 0) {
    dirtyMarkdownPaths.add("*");
    return;
  }
  // Treat directory-looking events (no extension) as possible new trees.
  if (!base.includes(".")) {
    dirtyMarkdownPaths.add("*");
  }
}

export function ensureVaultChangeWatcher(vaultRoot: string): void {
  const root = path.resolve(vaultRoot);
  if (vaultWatcher && vaultWatcherRoot === root) return;
  if (vaultWatcher) {
    vaultWatcher.close();
    vaultWatcher = null;
    vaultWatcherRoot = null;
  }
  try {
    vaultWatcher = watch(root, { recursive: true }, (_event, filename) => {
      noteVaultWatchEvent(typeof filename === "string" ? filename : null);
    });
    vaultWatcherRoot = root;
    vaultWatcher.on("error", () => {
      dirtyMarkdownPaths.add("*");
    });
  } catch {
    // Recursive watch unsupported — fall back to periodic full walks.
    dirtyMarkdownPaths.add("*");
  }
}

function manifestAbsolutePath(vaultRoot: string): string {
  return path.join(path.resolve(vaultRoot), VAULT_MANIFEST_RELATIVE_PATH);
}

function shouldSkipDirentName(name: string): boolean {
  if (name === ".DS_Store" || name === ".AppleDouble") return true;
  if (name.startsWith("._")) return true;
  return false;
}

function isReplicableVaultFileName(relativePath: string, name: string): boolean {
  if (shouldSkipDirentName(name)) return false;
  return isReplicableVaultFile(relativePath);
}

async function walkMarkdownFiles(
  dirAbsolute: string,
  relativeDir: string,
  out: VaultFileMeta[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dirAbsolute, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (shouldSkipDirentName(entry.name)) continue;
    const childRel = relativeDir
      ? `${relativeDir}/${entry.name}`
      : entry.name;
    const childAbs = path.join(dirAbsolute, entry.name);
    if (entry.isDirectory()) {
      if (shouldSkipVaultWalkDirectory(entry.name)) continue;
      await walkMarkdownFiles(childAbs, childRel, out);
      continue;
    }
    const relativePath = rewriteLegacyKnowledgeBaseStorageKey(
      childRel.replace(/\\/g, "/"),
    );
    if (!entry.isFile() || !isReplicableVaultFileName(relativePath, entry.name)) {
      continue;
    }
    try {
      const info = await stat(childAbs);
      out.push({
        relativePath,
        mtimeMs: Math.trunc(info.mtimeMs),
        size: info.size,
      });
    } catch {
      // Race with delete — skip
    }
  }
}

export async function listMarkdownFiles(
  vaultRoot: string,
): Promise<VaultFileMeta[]> {
  const root = path.resolve(vaultRoot);
  const out: VaultFileMeta[] = [];
  await walkMarkdownFiles(root, "", out);
  out.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return out;
}

const recentR2VaultWrites = new Map<string, { size: number; mtimeMs: number }>();
const r2ManifestHeadCache = new Map<
  string,
  { size: number; lastModifiedMs: number; rowUpdatedAtMs: number; exists: boolean }
>();

async function resolveR2ManifestMeta(
  storageKey: string,
  rowUpdatedAtMs: number,
): Promise<{ size: number; lastModifiedMs: number } | null> {
  const cached = r2ManifestHeadCache.get(storageKey);
  if (cached && cached.rowUpdatedAtMs === rowUpdatedAtMs) {
    return cached.exists
      ? { size: cached.size, lastModifiedMs: cached.lastModifiedMs }
      : null;
  }
  const head = await headR2Object(r2ObjectKey(storageKey)).catch(() => null);
  if (!head || head.size == null || head.size <= 0) {
    r2ManifestHeadCache.set(storageKey, {
      size: 0,
      lastModifiedMs: 0,
      rowUpdatedAtMs,
      exists: false,
    });
    return null;
  }
  const lastModifiedMs = Math.trunc(head.lastModifiedMs || rowUpdatedAtMs);
  r2ManifestHeadCache.set(storageKey, {
    size: head.size,
    lastModifiedMs,
    rowUpdatedAtMs,
    exists: true,
  });
  return { size: head.size, lastModifiedMs };
}

/**
 * Merge on-disk vault files with active R2-only documents from Postgres / R2
 * so cloud manifest continues listing R2-only files and local-core pulls them
 * instead of treating them as deletions.
 */
export function mergeR2OnlyDocumentsIntoManifest(
  diskFiles: readonly VaultFileMeta[],
  r2Docs: ReadonlyArray<{
    storageKey: string;
    byteSize: number;
    updatedAtMs: number;
  }>,
  options?: { includeAllVaultData?: boolean },
): VaultFileMeta[] {
  const includeAll = options?.includeAllVaultData !== false;
  const byPath = new Map<string, VaultFileMeta>();
  for (const file of diskFiles) {
    byPath.set(file.relativePath, file);
  }
  for (const doc of r2Docs) {
    const normalized = doc.storageKey.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized) continue;
    const inScope = includeAll
      ? isInR2AllVaultDataScope(normalized)
      : isBinaryProjectDocumentStorageKey(normalized);
    if (!inScope) continue;
    if (!isReplicableVaultFile(normalized)) continue;
    if (doc.byteSize <= 0) continue;
    // Only add files that are absent from the cloud disk listing. An existing
    // disk entry keeps its own size and mtimeMs: overriding it with
    // documents.updated_at made the Mac re-pull unchanged files (OS-230 incident).
    if (byPath.has(normalized)) continue;
    byPath.set(normalized, {
      relativePath: normalized,
      size: doc.byteSize,
      mtimeMs: Math.trunc(doc.updatedAtMs),
    });
  }
  return Array.from(byPath.values()).sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath),
  );
}

/**
 * Cloud replication manifest: lists on-disk vault files plus active R2-only
 * documents whenever R2 is configured — regardless of whether the Phase 1 or
 * Phase 2 R2-only write flags are currently enabled — so turning a flag off
 * can never drop R2-only files from the manifest and cause the Mac to delete
 * its cached copies.
 */
export async function listCloudVaultManifestFiles(
  vaultRoot: string,
): Promise<VaultFileMeta[]> {
  const diskFiles = await listMarkdownFiles(vaultRoot);
  if (!isR2Configured()) {
    return diskFiles;
  }
  const diskPaths = new Set(diskFiles.map((f) => f.relativePath));
  const rows = await db
    .select({
      storageKey: documents.storageKey,
      byteSize: documents.byteSize,
      updatedAt: documents.updatedAt,
    })
    .from(documents)
    .where(
      and(
        eq(documents.kind, "document"),
        isNull(documents.deletedAt),
        gt(documents.byteSize, 0),
      ),
    );
  // Only HEAD R2 for active rows that are absent from cloud disk. Using R2
  // LastModified instead of documents.updated_at prevents metadata heals from
  // advancing manifest mtimeMs and causing infinite Mac re-pull loops, and
  // sourcing strictly from active DB rows ensures soft-deleted docs drop out
  // of the manifest immediately.
  const missingCandidates: Array<{ storageKey: string; updatedAtMs: number }> = [];
  for (const r of rows) {
    const normalized = r.storageKey.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized || diskPaths.has(normalized)) continue;
    if (!isInR2AllVaultDataScope(normalized)) continue;
    if (!isReplicableVaultFile(normalized)) continue;
    const updatedAtMs =
      r.updatedAt instanceof Date
        ? r.updatedAt.getTime()
        : new Date(r.updatedAt).getTime();
    missingCandidates.push({ storageKey: normalized, updatedAtMs });
  }
  const r2Entries: Array<{
    storageKey: string;
    byteSize: number;
    updatedAtMs: number;
  }> = [];
  const CONCURRENCY = 16;
  for (let i = 0; i < missingCandidates.length; i += CONCURRENCY) {
    const batch = missingCandidates.slice(i, i + CONCURRENCY);
    const resolved = await Promise.all(
      batch.map(async (item) => {
        const meta = await resolveR2ManifestMeta(
          item.storageKey,
          item.updatedAtMs,
        );
        return meta ? { storageKey: item.storageKey, meta } : null;
      }),
    );
    for (const entry of resolved) {
      if (!entry) continue;
      r2Entries.push({
        storageKey: entry.storageKey,
        byteSize: entry.meta.size,
        updatedAtMs: entry.meta.lastModifiedMs,
      });
    }
  }
  for (const [key, meta] of recentR2VaultWrites) {
    if (diskPaths.has(key)) continue;
    if (!/^Projects\/[^/]+\/Updates\//.test(key)) continue;
    r2Entries.push({
      storageKey: key,
      byteSize: meta.size,
      updatedAtMs: meta.mtimeMs,
    });
  }
  return mergeR2OnlyDocumentsIntoManifest(diskFiles, r2Entries, {
    includeAllVaultData: true,
  });
}

async function lookupDocumentMtimeMs(relativePath: string): Promise<number | null> {
  try {
    const [row] = await db
      .select({ updatedAt: documents.updatedAt })
      .from(documents)
      .where(
        and(
          eq(documents.storageKey, relativePath),
          isNull(documents.deletedAt),
        ),
      )
      .limit(1);
    if (!row?.updatedAt) return null;
    const ms =
      row.updatedAt instanceof Date
        ? row.updatedAt.getTime()
        : new Date(row.updatedAt).getTime();
    return Number.isFinite(ms) ? Math.trunc(ms) : null;
  } catch {
    return null;
  }
}

export type LocalVaultListing = {
  files: VaultFileMeta[];
  /** How the listing was produced. */
  scanned: "full" | "manifest" | "dirty";
};

/**
 * Manifest-first local listing for replication ticks.
 * - No dirty paths + non-empty manifest → reuse manifest (no walk, no .md stat).
 * - Specific dirty .md paths → stat only those; merge into manifest listing.
 * - Empty manifest, `*`, or forceFullScan → full walk.
 */
export async function resolveLocalMarkdownListing(
  vaultRoot: string,
  previous: VaultManifest,
  options?: { forceFullScan?: boolean },
): Promise<LocalVaultListing> {
  const dirty = [...dirtyMarkdownPaths];
  const forceFullScan = options?.forceFullScan === true;
  const skipWalk = shouldSkipFullVaultWalk({
    manifestEntryCount: Object.keys(previous).length,
    dirtyPaths: dirty,
    forceFullScan,
  });

  if (skipWalk) {
    return {
      files: vaultFileMetaFromManifest(previous),
      scanned: "manifest",
    };
  }

  if (
    !forceFullScan &&
    Object.keys(previous).length > 0 &&
    dirty.length > 0 &&
    !dirty.includes("*")
  ) {
    const dirtyStats = new Map<
      string,
      { mtimeMs: number; size: number } | null
    >();
    for (const relativePath of dirty) {
      try {
        const absolute = resolveSafeVaultAbsolute(vaultRoot, relativePath);
        const info = await stat(absolute);
        dirtyStats.set(relativePath, {
          mtimeMs: Math.trunc(info.mtimeMs),
          size: info.size,
        });
      } catch {
        dirtyStats.set(relativePath, null);
      }
    }
    dirtyMarkdownPaths.clear();
    return {
      files: applyDirtyVaultPathStats({ previous, dirtyStats }),
      scanned: "dirty",
    };
  }

  const files = await listMarkdownFiles(vaultRoot);
  dirtyMarkdownPaths.clear();
  return { files, scanned: "full" };
}

/**
 * Give local files the spelling the peer (or the last synced manifest) uses
 * when the two differ only by case. On a case-insensitive disk `energy/a.pdf`
 * lands in an existing `Energy/` folder, so a walk reports `Energy/a.pdf`;
 * without this the synced path looks deleted and the other one looks new.
 * Only relabels when both spellings resolve to the same file on disk.
 */
export async function alignVaultListingCase(
  vaultRoot: string,
  files: readonly VaultFileMeta[],
  peerFiles: readonly VaultFileMeta[],
  previous: VaultManifest,
): Promise<VaultFileMeta[]> {
  const peerPaths = new Set(peerFiles.map((file) => file.relativePath));
  const peerByFold = new Map<string, string>();
  for (const relativePath of peerPaths) {
    peerByFold.set(relativePath.toLowerCase(), relativePath);
  }
  const previousByFold = new Map<string, string>();
  for (const relativePath of Object.keys(previous)) {
    previousByFold.set(relativePath.toLowerCase(), relativePath);
  }

  const byPath = new Map<string, VaultFileMeta>();
  const relabelled: VaultFileMeta[] = [];
  for (const file of files) {
    const fold = file.relativePath.toLowerCase();
    const known = peerPaths.has(file.relativePath)
      ? file.relativePath
      : (peerByFold.get(fold) ?? previousByFold.get(fold));
    if (
      known &&
      known !== file.relativePath &&
      (await isSameVaultFile(vaultRoot, known, file.relativePath))
    ) {
      relabelled.push({ ...file, relativePath: known });
      continue;
    }
    byPath.set(file.relativePath, file);
  }
  if (relabelled.length === 0) return [...files];
  // The relabelled entry carries the stat of the real on-disk name, so it
  // replaces a manifest-derived entry for the same file.
  for (const file of relabelled) byPath.set(file.relativePath, file);
  return [...byPath.values()].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath),
  );
}

async function isSameVaultFile(
  vaultRoot: string,
  a: string,
  b: string,
): Promise<boolean> {
  try {
    const [infoA, infoB] = await Promise.all([
      stat(resolveSafeVaultAbsolute(vaultRoot, a)),
      stat(resolveSafeVaultAbsolute(vaultRoot, b)),
    ]);
    return infoA.dev === infoB.dev && infoA.ino === infoB.ino;
  } catch {
    return false;
  }
}

export async function readVaultManifest(
  vaultRoot: string,
): Promise<VaultManifest> {
  try {
    const raw = await readFile(manifestAbsolutePath(vaultRoot), "utf8");
    const parsed = JSON.parse(raw) as VaultManifest;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return pruneVaultManifest(parsed);
  } catch {
    return {};
  }
}

export async function writeVaultManifest(
  vaultRoot: string,
  manifest: VaultManifest,
): Promise<void> {
  const absolute = manifestAbsolutePath(vaultRoot);
  await mkdir(path.dirname(absolute), { recursive: true });
  const pruned = pruneVaultManifest(manifest);
  await writeFile(absolute, `${JSON.stringify(pruned, null, 2)}\n`, "utf8");
}

export async function sha256File(absolutePath: string): Promise<string> {
  return (await hashFileStream(absolutePath)).checksum;
}

export async function readVaultMarkdownBase64(
  vaultRoot: string,
  relativePath: string,
): Promise<{ contentBase64: string; mtimeMs: number; size: number }> {
  const normalized = normalizeVaultMarkdownPath(relativePath);
  const maxBytes = Math.min(
    vaultReplicationMaxBytes(normalized),
    MAX_LEGACY_VAULT_FILE_BYTES,
  );
  if (isR2OnlyStorageKey(normalized)) {
    const remote = await getR2Object(r2ObjectKey(normalized));
    if (!remote) {
      const err = new Error("ENOENT: no such R2 object") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    if (remote.bytes.byteLength > maxBytes) {
      throw new VaultPathError(`Vault file exceeds ${maxBytes} bytes`);
    }
    return {
      contentBase64: remote.bytes.toString("base64"),
      mtimeMs: Math.trunc(remote.lastModifiedMs || Date.now()),
      size: remote.bytes.byteLength,
    };
  }
  const absolute = resolveSafeVaultAbsolute(vaultRoot, normalized);
  let info;
  try {
    info = await stat(absolute);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (
      err?.code === "ENOENT" &&
      isR2Configured() &&
      isInR2AllVaultDataScope(normalized)
    ) {
      const remote = await getR2Object(r2ObjectKey(normalized));
      if (!remote) throw error;
      if (remote.bytes.byteLength > maxBytes) {
        throw new VaultPathError(`Vault file exceeds ${maxBytes} bytes`);
      }
      return {
        contentBase64: remote.bytes.toString("base64"),
        mtimeMs: Math.trunc(remote.lastModifiedMs || Date.now()),
        size: remote.bytes.byteLength,
      };
    }
    throw error;
  }
  if (info.size > maxBytes) {
    throw new VaultPathError(
      `Vault file exceeds ${maxBytes} bytes`,
    );
  }
  const bytes = await readFile(absolute);
  return {
    contentBase64: bytes.toString("base64"),
    mtimeMs: Math.trunc(info.mtimeMs),
    size: info.size,
  };
}

export async function applyVaultFilePut(
  vaultRoot: string,
  input: { path: string; mtimeMs: number; contentBase64: string },
): Promise<"applied" | "skipped"> {
  const relativePath = normalizeVaultMarkdownPath(input.path);
  const bytes = Buffer.from(input.contentBase64, "base64");
  const maxBytes = Math.min(
    vaultReplicationMaxBytes(relativePath),
    MAX_LEGACY_VAULT_FILE_BYTES,
  );
  if (bytes.byteLength > maxBytes) {
    throw new VaultPathError(
      `Vault file exceeds ${maxBytes} bytes`,
    );
  }

  const cloudCodebaseToR2 =
    getCoreReplicationConfig()?.role === "cloud" &&
    isR2Configured() &&
    isCodebaseStorageKey(relativePath);
  if (isR2OnlyStorageKey(relativePath) || cloudCodebaseToR2) {
    const existing = await headR2Object(r2ObjectKey(relativePath)).catch(() => null);
    if (bytes.byteLength === 0 && (existing?.size ?? 0) > 0) {
      return "skipped";
    }
    if (
      existing &&
      existing.lastModifiedMs >= input.mtimeMs &&
      existing.size === bytes.byteLength
    ) {
      return "skipped";
    }
    const contentType = contentTypeForDocumentPath(relativePath);
    if (isR2UploadTempSpoolFallbackEnabled()) {
      const tempPath = path.join(
        os.tmpdir(),
        "backsteros-vault-put-" + randomUUID() + ".tmp",
      );
      try {
        await writeFile(tempPath, bytes);
        await putR2ObjectFile(
          r2ObjectKey(relativePath),
          tempPath,
          bytes.byteLength,
          contentType,
        );
      } finally {
        await rm(tempPath, { force: true });
      }
    } else {
      await putR2Object(r2ObjectKey(relativePath), bytes, contentType);
    }
    r2ManifestHeadCache.delete(relativePath);
    recentR2VaultWrites.set(relativePath, {
      size: bytes.byteLength,
      mtimeMs: Math.trunc(input.mtimeMs || Date.now()),
    });
    markVaultMarkdownDirty(relativePath);
    return "applied";
  }

  const absolute = resolveSafeVaultAbsolute(vaultRoot, relativePath);
  try {
    const existing = await stat(absolute);
    // Never clobber a non-empty body with empty bytes (document-emptying guard).
    if (bytes.byteLength === 0 && existing.size > 0) {
      return "skipped";
    }
    if (
      existing.mtimeMs >= input.mtimeMs &&
      existing.size === bytes.byteLength
    ) {
      return "skipped";
    }
  } catch {
    // missing — apply
  }

  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, bytes);
  const mtimeSec = input.mtimeMs / 1000;
  await utimes(absolute, mtimeSec, mtimeSec);
  markVaultMarkdownDirty(relativePath);
  return "applied";
}

const VAULT_STREAM_THRESHOLD = 1024 * 1024;
const VAULT_STREAM_TIMEOUT_MS = 10 * 60 * 1000;

function useVaultStreaming(relativePath: string, size: number): boolean {
  return !isMarkdownDocumentPath(relativePath) && size > VAULT_STREAM_THRESHOLD;
}

export async function readVaultFileStream(
  vaultRoot: string,
  relativePath: string,
): Promise<Response> {
  const normalized = normalizeVaultMarkdownPath(relativePath);
  const maxBytes = vaultReplicationMaxBytes(normalized);
  if (isR2OnlyStorageKey(normalized)) {
    const remote = await getR2ObjectStream(r2ObjectKey(normalized));
    if (!remote) {
      const err = new Error("ENOENT: no such R2 object") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    const size = remote.contentLength ?? 0;
    if (size > maxBytes) {
      remote.body.destroy();
      throw new VaultPathError("Vault file exceeds " + maxBytes + " bytes");
    }
    const mtimeMs = Math.trunc(remote.lastModifiedMs || Date.now());
    return new Response(
      Readable.toWeb(remote.body) as ReadableStream<Uint8Array>,
      {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(size),
          "X-Vault-Transfer": "raw",
          "X-Vault-Path": encodeURIComponent(normalized),
          "X-Vault-Mtime": String(mtimeMs),
          "X-Vault-Size": String(size),
        },
      },
    );
  }
  const absolute = resolveSafeVaultAbsolute(vaultRoot, normalized);
  let info;
  try {
    info = await stat(absolute);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (
      err?.code === "ENOENT" &&
      isR2Configured() &&
      isInR2AllVaultDataScope(normalized)
    ) {
      const remote = await getR2ObjectStream(r2ObjectKey(normalized));
      if (!remote) throw error;
      const size = remote.contentLength ?? 0;
      if (size > maxBytes) {
        remote.body.destroy();
        throw new VaultPathError("Vault file exceeds " + maxBytes + " bytes");
      }
      const mtimeMs = Math.trunc(remote.lastModifiedMs || Date.now());
      return new Response(
        Readable.toWeb(remote.body) as ReadableStream<Uint8Array>,
        {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(size),
            "X-Vault-Transfer": "raw",
            "X-Vault-Path": encodeURIComponent(normalized),
            "X-Vault-Mtime": String(mtimeMs),
            "X-Vault-Size": String(size),
          },
        },
      );
    }
    throw error;
  }
  if (info.size > maxBytes) {
    throw new VaultPathError('Vault file exceeds ' + maxBytes + ' bytes');
  }
  return new Response(fileWebStream(absolute), {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(info.size),
      "X-Vault-Transfer": "raw",
      "X-Vault-Path": encodeURIComponent(normalized),
      "X-Vault-Mtime": String(Math.trunc(info.mtimeMs)),
      "X-Vault-Size": String(info.size),
    },
  });
}

export async function applyVaultFileStream(
  vaultRoot: string,
  input: {
    path: string;
    mtimeMs: number;
    stream: ReadableStream<Uint8Array> | null;
    expectedChecksum?: string;
    expectedSize?: number;
  },
): Promise<"applied" | "skipped"> {
  const relativePath = normalizeVaultMarkdownPath(input.path);
  const maxBytes = vaultReplicationMaxBytes(relativePath);
  if (input.expectedSize !== undefined && input.expectedSize > maxBytes) {
    throw new VaultPathError('Vault file exceeds ' + maxBytes + ' bytes');
  }

  const cloudCodebaseToR2 =
    getCoreReplicationConfig()?.role === "cloud" &&
    isR2Configured() &&
    isCodebaseStorageKey(relativePath);
  if (isR2OnlyStorageKey(relativePath) || cloudCodebaseToR2) {
    const existing = await headR2Object(r2ObjectKey(relativePath)).catch(() => null);
    if (input.expectedSize === 0 && (existing?.size ?? 0) > 0) {
      await input.stream?.cancel().catch(() => {});
      return "skipped";
    }
    if (
      existing &&
      input.expectedSize !== undefined &&
      existing.lastModifiedMs >= input.mtimeMs &&
      existing.size === input.expectedSize
    ) {
      await input.stream?.cancel().catch(() => {});
      return "skipped";
    }
    const contentType = contentTypeForDocumentPath(relativePath);
    try {
      let writtenSize = input.expectedSize ?? 0;
      if (isR2UploadTempSpoolFallbackEnabled()) {
        const tempPath = path.join(
          os.tmpdir(),
          "backsteros-r2-repl-" + randomUUID() + ".tmp",
        );
        try {
          const result = await writeStreamToFile(tempPath, input.stream, {
            maxBytes,
            expectedChecksum: input.expectedChecksum,
            expectedSize: input.expectedSize,
          });
          writtenSize = result.byteSize;
          await putR2ObjectFile(
            r2ObjectKey(relativePath),
            tempPath,
            result.byteSize,
            contentType,
          );
        } finally {
          await rm(tempPath, { force: true });
        }
      } else {
        const result = await putR2ObjectStream(
          r2ObjectKey(relativePath),
          input.stream,
          contentType,
          {
            maxBytes,
            expectedChecksum: input.expectedChecksum,
            expectedSize: input.expectedSize,
          },
        );
        writtenSize = result.byteSize;
      }
      r2ManifestHeadCache.delete(relativePath);
      recentR2VaultWrites.set(relativePath, {
        size: writtenSize,
        mtimeMs: Math.trunc(input.mtimeMs || Date.now()),
      });
      markVaultMarkdownDirty(relativePath);
      return "applied";
    } catch (error) {
      if (error instanceof StreamFileError && error.code === "payload_too_large") {
        throw new VaultPathError("Vault file exceeds " + maxBytes + " bytes");
      }
      throw error;
    }
  }

  const absolute = resolveSafeVaultAbsolute(vaultRoot, relativePath);
  try {
    const result = await writeStreamToFile(absolute, input.stream, {
      maxBytes,
      expectedChecksum: input.expectedChecksum,
      expectedSize: input.expectedSize,
      mtimeMs: input.mtimeMs,
      skip: async ({ byteSize }) => {
        let existing;
        try {
          existing = await stat(absolute);
        } catch {
          return false;
        }
        if (byteSize === 0 && existing.size > 0) return true;
        return existing.mtimeMs >= input.mtimeMs && existing.size === byteSize;
      },
    });
    if (result.skipped) return "skipped";
    markVaultMarkdownDirty(relativePath);
    return "applied";
  } catch (error) {
    if (error instanceof StreamFileError && error.code === "payload_too_large") {
      throw new VaultPathError('Vault file exceeds ' + maxBytes + ' bytes');
    }
    throw error;
  }
}

export async function applyVaultPullResponse(
  vaultRoot: string,
  response: Response,
): Promise<{ result: "applied" | "skipped"; path: string; mtimeMs: number; size: number }> {
  if (response.headers.get("x-vault-transfer") === "raw") {
    const encodedPath = response.headers.get("x-vault-path");
    const mtimeRaw = response.headers.get("x-vault-mtime");
    const sizeRaw = response.headers.get("x-vault-size");
    const mtimeMs = Number(mtimeRaw);
    const size = Number(sizeRaw);
    if (
      !encodedPath ||
      mtimeRaw === null ||
      sizeRaw === null ||
      !Number.isFinite(mtimeMs) ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      await response.body?.cancel().catch(() => {});
      throw new Error("vault GET returned invalid streamed body");
    }
    const relativePath = decodeURIComponent(encodedPath);
    const result = await applyVaultFileStream(vaultRoot, {
      path: relativePath,
      mtimeMs,
      stream: response.body,
      expectedSize: size,
    });
    return { result, path: relativePath, mtimeMs, size };
  }
  const body = (await response.json()) as {
    path?: string;
    mtimeMs?: number;
    contentBase64?: string;
  };
  if (
    typeof body.path !== "string" ||
    typeof body.mtimeMs !== "number" ||
    typeof body.contentBase64 !== "string"
  ) {
    throw new Error("vault GET returned invalid body");
  }
  const result = await applyVaultFilePut(vaultRoot, {
    path: body.path,
    mtimeMs: body.mtimeMs,
    contentBase64: body.contentBase64,
  });
  return {
    result,
    path: body.path,
    mtimeMs: body.mtimeMs,
    size: Buffer.byteLength(body.contentBase64, "base64"),
  };
}

export async function applyVaultFileDelete(
  vaultRoot: string,
  relativePathRaw: string,
): Promise<"applied" | "skipped"> {
  const relativePath = normalizeVaultMarkdownPath(relativePathRaw);
  // On cloud in R2-only mode, a peer DELETE must never remove a cloud disk
  // copy. The Mac sends DELETE for R2-only files it has not cached locally
  // (they were listed in its manifest, then it never pulled them), which is
  // not a user deletion. Real deletions go through the documents API, which
  // removes the R2 object via deleteObject.
  if (
    getCoreReplicationConfig()?.role === "cloud" &&
    (isR2OnlyStorageKey(relativePath) || isCodebaseStorageKey(relativePath))
  ) {
    recentR2VaultWrites.delete(relativePath);
    return "skipped";
  }
  const absolute = resolveSafeVaultAbsolute(vaultRoot, relativePath);
  try {
    await rm(absolute, { force: true });
    markVaultMarkdownDirty(relativePath);
    return "applied";
  } catch {
    return "skipped";
  }
}

async function resolveConfiguredVaultRoot(): Promise<string | null> {
  if (!isStorageConfigured() && !getVaultPathCache()) {
    try {
      return await resolveVaultPath();
    } catch {
      return null;
    }
  }
  try {
    return await resolveVaultPath();
  } catch {
    return null;
  }
}

function replicationHeaders(secret: string): HeadersInit {
  return {
    Authorization: `Bearer ${secret}`,
    "Content-Type": "application/json",
  };
}

export type VaultPushResult = {
  upserted: number;
  deleted: number;
  remaining: number;
};

export type VaultPullResult = {
  applied: number;
  skipped: number;
  remaining: number;
};

async function fetchPeerManifest(
  peerUrl: string,
  secret: string,
  timeoutMs: number,
): Promise<VaultFileMeta[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(
      `${peerUrl}/internal/core-replication/vault/manifest`,
      {
        headers: { Authorization: `Bearer ${secret}` },
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`vault manifest failed (${response.status}): ${text}`);
    }
    const body = (await response.json()) as { files?: VaultFileMeta[] };
    return filterVaultFileMetaList(body.files ?? []);
  } finally {
    clearTimeout(timeout);
  }
}

type VaultTickContext = {
  vaultRoot: string;
  localFiles: VaultFileMeta[];
  previous: VaultManifest;
  /** Shared peer manifest for this tick (avoids 2–3 fetches). */
  peerFiles?: VaultFileMeta[];
};

/**
 * Local-core: pull newer/missing markdown from peer (cloud), then callers push.
 * LWW by mtimeMs — peer wins when strictly newer. Deletes apply only when the
 * local file still matches the last synced manifest entry.
 */
export async function pullVaultFromPeer(
  options: {
    pageSize?: number;
    timeoutMs?: number;
    /** Precomputed listing from syncVaultWithPeer (avoids a second walk). */
    tick?: VaultTickContext;
  } = {},
): Promise<VaultPullResult | null> {
  const config = getCoreReplicationConfig();
  if (!config || config.role !== "local") {
    return null;
  }

  const vaultRoot =
    options.tick?.vaultRoot ?? (await resolveConfiguredVaultRoot());
  if (!vaultRoot) {
    return null;
  }

  const pageSize = options.pageSize ?? VAULT_REPLICATION_PAGE_SIZE;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const previous =
    options.tick?.previous ?? (await readVaultManifest(vaultRoot));
  const localFiles =
    options.tick?.localFiles ??
    (await resolveLocalMarkdownListing(vaultRoot, previous)).files;
  const peerFiles =
    options.tick?.peerFiles ??
    (await fetchPeerManifest(config.peerUrl, config.secret, timeoutMs));

  const pullList = planVaultPull(localFiles, peerFiles, previous);
  const deleteList = planVaultPullDeletes(localFiles, peerFiles, previous);
  const pullBatch = pullList.slice(0, pageSize);
  const deleteBudget = Math.max(0, pageSize - pullBatch.length);
  const deleteBatch = deleteList.slice(0, deleteBudget);

  let applied = 0;
  let skipped = 0;
  const nextManifest: VaultManifest = { ...previous };

  for (const remote of pullBatch) {
    const streamed = useVaultStreaming(remote.relativePath, remote.size);
    const url = new URL(config.peerUrl + "/internal/core-replication/vault/file");
    url.searchParams.set("path", remote.relativePath);
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      streamed ? Math.max(timeoutMs, VAULT_STREAM_TIMEOUT_MS) : timeoutMs,
    );
    try {
      const response = await fetch(url, {
        headers: {
          Authorization: "Bearer " + config.secret,
          ...(streamed ? { "X-Vault-Transfer": "raw" } : {}),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(
          "vault GET " + remote.relativePath + " failed (" + response.status + "): " + text,
        );
      }
      const pulled = await applyVaultPullResponse(vaultRoot, response);
      if (pulled.result === "applied") {
        applied += 1;
        const { syncDocumentMetadataAfterVaultWrite } = await import(
          "../vault-document-metadata.js"
        );
        await syncDocumentMetadataAfterVaultWrite(pulled.path);
      } else {
        skipped += 1;
      }
      nextManifest[remote.relativePath] = {
        mtimeMs: pulled.mtimeMs,
        size: pulled.size,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  for (const relativePath of deleteBatch) {
    const result = await applyVaultFileDelete(vaultRoot, relativePath);
    if (result === "applied") applied += 1;
    else skipped += 1;
    delete nextManifest[relativePath];
  }

  if (applied > 0 || skipped > 0 || deleteBatch.length > 0 || pullBatch.length > 0) {
    await writeVaultManifest(vaultRoot, nextManifest);
  }
  if (applied > 0 || deleteBatch.length > 0) {
    appendOpsLog(
      "info",
      "vault replication pull",
      `${applied} applied, ${skipped} skipped, ${deleteBatch.length} deleted`,
    );
  }

  const remaining =
    pullList.length - pullBatch.length + (deleteList.length - deleteBatch.length);

  return { applied, skipped, remaining };
}

/**
 * Local-core only: push a page of markdown vault diffs to the peer.
 * Updates the on-disk manifest only for successfully synced paths.
 */
export async function pushVaultToPeer(
  options: {
    pageSize?: number;
    timeoutMs?: number;
    tick?: VaultTickContext;
  } = {},
): Promise<VaultPushResult | null> {
  const config = getCoreReplicationConfig();
  if (!config || config.role !== "local") {
    return null;
  }

  const vaultRoot =
    options.tick?.vaultRoot ?? (await resolveConfiguredVaultRoot());
  if (!vaultRoot) {
    appendOpsLog(
      "info",
      "vault replication skipped",
      "vault path not configured",
    );
    return null;
  }

  const pageSize = options.pageSize ?? VAULT_REPLICATION_PAGE_SIZE;
  const timeoutMs = options.timeoutMs ?? 120_000;
  let previous =
    options.tick?.previous ?? (await readVaultManifest(vaultRoot));
  const current =
    options.tick?.localFiles ??
    (await resolveLocalMarkdownListing(vaultRoot, previous)).files;

  // After bootstrap/rsync, local may have no manifest yet. Use the peer
  // manifest as baseline so we only push real drift instead of every file.
  // Only files that exist here: seeding a missing one would read as a local
  // delete and be sent to the peer.
  let peerFiles: VaultFileMeta[] = options.tick?.peerFiles ?? [];
  if (Object.keys(previous).length === 0) {
    if (peerFiles.length === 0) {
      try {
        peerFiles = await fetchPeerManifest(
          config.peerUrl,
          config.secret,
          timeoutMs,
        );
      } catch {
        // Peer unreachable — fall through and page upserts from empty baseline
      }
    }
    const localPaths = new Set(current.map((file) => file.relativePath));
    const seeded: VaultManifest = {};
    for (const file of peerFiles) {
      if (!localPaths.has(file.relativePath)) continue;
      seeded[file.relativePath] = { mtimeMs: file.mtimeMs, size: file.size };
    }
    previous = seeded;
  }

  // Prefer peer when it is strictly newer so we don't overwrite cloud offline writes.
  // Also never push an empty local file over a non-empty peer body.
  // Only fetch when this tick did not already supply a shared peer manifest.
  if (!options.tick || !("peerFiles" in options.tick)) {
    try {
      peerFiles = await fetchPeerManifest(config.peerUrl, config.secret, timeoutMs);
    } catch {
      peerFiles = [];
    }
  }
  const currentForPush = planVaultPush(current, peerFiles);
  const peerByPath = new Map(
    peerFiles.map((file) => [file.relativePath, file] as const),
  );

  const diff = diffVaultManifest(currentForPush, previous);

  // Only delete on peer when local removed a path we previously synced and peer
  // still has the old meta (avoid deleting peer-only agent files).
  // Never delete filtered paths (node_modules / .git / hidden) on either side.
  const deletes = diff.deletes.filter((relativePath) => {
    if (isSkippedVaultRelativePath(relativePath)) return false;
    const remote = peerByPath.get(relativePath);
    const prior = previous[relativePath];
    if (!remote || !prior) return false;
    return remote.mtimeMs === prior.mtimeMs && remote.size === prior.size;
  });

  const upsertBatch = diff.upserts.slice(0, pageSize);
  const deleteBudget = Math.max(0, pageSize - upsertBatch.length);
  const deleteBatch = deletes.slice(0, deleteBudget);

  let upserted = 0;
  let deleted = 0;
  let keptByPeer = 0;
  const nextManifest: VaultManifest = { ...previous };

  for (const file of upsertBatch) {
    const absolute = resolveSafeVaultAbsolute(vaultRoot, file.relativePath);
    const info = await stat(absolute);
    const streamed = useVaultStreaming(file.relativePath, info.size);
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      streamed ? Math.max(timeoutMs, VAULT_STREAM_TIMEOUT_MS) : timeoutMs,
    );
    try {
      let payload: { mtimeMs: number; size: number };
      let response: Response | null = null;
      if (streamed) {
        const maxBytes = vaultReplicationMaxBytes(file.relativePath);
        if (info.size > maxBytes) {
          throw new VaultPathError('Vault file exceeds ' + maxBytes + ' bytes');
        }
        payload = { mtimeMs: Math.trunc(info.mtimeMs), size: info.size };
        const url = new URL(config.peerUrl + "/internal/core-replication/vault/stream");
        url.searchParams.set("path", file.relativePath);
        url.searchParams.set("mtimeMs", String(payload.mtimeMs));
        const init: RequestInit & { duplex: "half" } = {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + config.secret,
            "Content-Type": "application/octet-stream",
            "Content-Length": String(info.size),
          },
          body: fileWebStream(absolute) as BodyInit,
          duplex: "half",
          signal: controller.signal,
        };
        response = await fetch(url, init);
        if (response.status === 404) {
          // Older peer during a rolling deployment: use the legacy format.
          await response.body?.cancel().catch(() => {});
          response = null;
        }
      } else {
        payload = { mtimeMs: 0, size: 0 };
      }
      if (!response) {
        const legacy = await readVaultMarkdownBase64(vaultRoot, file.relativePath);
        payload = legacy;
        response = await fetch(
          config.peerUrl + "/internal/core-replication/vault/file",
          {
            method: "PUT",
            headers: replicationHeaders(config.secret),
            body: JSON.stringify({
              path: file.relativePath,
              mtimeMs: legacy.mtimeMs,
              contentBase64: legacy.contentBase64,
            }),
            signal: controller.signal,
          },
        );
      }
      if (!response.ok) {
        const text = await response.text();
        throw new Error(
          "vault PUT " + file.relativePath + " failed (" + response.status + "): " + text,
        );
      }
      nextManifest[file.relativePath] = {
        mtimeMs: payload.mtimeMs,
        size: payload.size,
        sha256: await sha256File(absolute),
      };
      upserted += 1;
    } finally {
      clearTimeout(timeout);
    }
  }

  for (const relativePath of deleteBatch) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = new URL(
        `${config.peerUrl}/internal/core-replication/vault/file`,
      );
      url.searchParams.set("path", relativePath);
      const response = await fetch(url, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${config.secret}` },
        signal: controller.signal,
      });
      if (!response.ok && response.status !== 404) {
        const text = await response.text();
        throw new Error(
          `vault DELETE ${relativePath} failed (${response.status}): ${text}`,
        );
      }
      const outcome = response.ok
        ? ((await response.json().catch(() => null)) as {
            result?: string;
          } | null)
        : null;
      // Either way the path leaves the manifest. When the peer kept the file
      // ("skipped": cloud never lets a peer DELETE remove an R2-only document)
      // that makes the next tick pull it back instead of asking again forever.
      delete nextManifest[relativePath];
      if (outcome?.result === "skipped") keptByPeer += 1;
      else deleted += 1;
    } finally {
      clearTimeout(timeout);
    }
  }

  // Record peer files this core also holds so pull-deletes and future LWW
  // comparisons stay accurate after a push page. Never record one that is
  // missing here (still waiting for a later pull page, or a refused delete):
  // a manifest entry without a local file means "deleted locally", so the next
  // tick would ask the peer to delete a file this core simply never had.
  const currentPaths = new Set(current.map((file) => file.relativePath));
  for (const remote of peerFiles) {
    if (isSkippedVaultRelativePath(remote.relativePath)) continue;
    if (!currentPaths.has(remote.relativePath)) continue;
    if (!nextManifest[remote.relativePath]) {
      nextManifest[remote.relativePath] = {
        mtimeMs: remote.mtimeMs,
        size: remote.size,
      };
    }
  }

  if (upserted > 0 || deleted > 0 || keptByPeer > 0) {
    await writeVaultManifest(vaultRoot, nextManifest);
    appendOpsLog(
      "info",
      "vault replication push",
      `${upserted} upserted, ${deleted} deleted` +
        (keptByPeer > 0 ? `, ${keptByPeer} kept by peer` : ""),
    );
  } else {
    const onDisk = await readVaultManifest(vaultRoot);
    if (Object.keys(onDisk).length === 0) {
      if (Object.keys(previous).length > 0 || peerFiles.length > 0) {
        await writeVaultManifest(vaultRoot, nextManifest);
      } else if (current.length > 0) {
        const seeded: VaultManifest = {};
        for (const file of current) {
          seeded[file.relativePath] = {
            mtimeMs: file.mtimeMs,
            size: file.size,
          };
        }
        await writeVaultManifest(vaultRoot, seeded);
      }
    }
  }

  const remaining =
    diff.upserts.length -
    upsertBatch.length +
    (deletes.length - deleteBatch.length);

  return { upserted, deleted, remaining };
}

/** Pull then push vault markdown (local role). Listing computed once per tick. */
export async function syncVaultWithPeer(
  options: { pageSize?: number; timeoutMs?: number } = {},
): Promise<{ pull: VaultPullResult | null; push: VaultPushResult | null }> {
  const vaultRoot = await resolveConfiguredVaultRoot();
  if (!vaultRoot) {
    return { pull: null, push: null };
  }

  ensureVaultChangeWatcher(vaultRoot);
  const previous = await readVaultManifest(vaultRoot);
  ticksSinceFullScan += 1;
  const forceFullScan = ticksSinceFullScan >= VAULT_FULL_SCAN_EVERY_TICKS;
  const listing = await resolveLocalMarkdownListing(vaultRoot, previous, {
    forceFullScan,
  });
  if (listing.scanned === "full") {
    ticksSinceFullScan = 0;
  }

  const tick: VaultTickContext = {
    vaultRoot,
    localFiles: listing.files,
    previous,
  };

  // One peer manifest fetch for pull + push this tick.
  const config = getCoreReplicationConfig();
  if (config?.role === "local") {
    try {
      tick.peerFiles = await fetchPeerManifest(
        config.peerUrl,
        config.secret,
        options.timeoutMs ?? 120_000,
      );
    } catch {
      tick.peerFiles = [];
    }
  }

  tick.localFiles = await alignVaultListingCase(
    vaultRoot,
    listing.files,
    tick.peerFiles ?? [],
    previous,
  );

  const pull = await pullVaultFromPeer({ ...options, tick });
  // Pull may have rewritten files + manifest. Fold its changes into this
  // tick's listing; re-listing from the manifest would hide local deletes
  // (the first listing already drained the watcher's dirty paths).
  const previousAfterPull = await readVaultManifest(vaultRoot);
  const push = await pushVaultToPeer({
    ...options,
    tick: {
      vaultRoot,
      localFiles: applyPullToVaultListing(
        tick.localFiles,
        previous,
        previousAfterPull,
      ),
      previous: previousAfterPull,
      peerFiles: tick.peerFiles,
    },
  });
  return { pull, push };
}

/** Used by routes when vault root must exist. */
export async function requireVaultRoot(): Promise<string> {
  return resolveVaultPath();
}
