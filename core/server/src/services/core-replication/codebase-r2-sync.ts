/**
 * Automated one-way Mac → R2 Codebase sync (OS-232).
 *
 * - Runs ONLY on Mac local-core behind BACKSTEROS_CODEBASE_R2_SYNC=1 (default off).
 * - Pushes eligible new and changed files under Projects/<KEY>/Codebase/ straight
 *   to Cloudflare R2 using the shared Rules 1-9 in codebase-sync-rules.ts.
 * - Never pulls Codebase files from R2 onto the Mac (Git working trees stay local).
 * - Never deletes R2 Codebase objects automatically (logs local deletions only).
 * - Never writes Codebase files to cloud Hetzner disk.
 */

import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  isBinaryFile,
  listEligibleCodebaseFiles,
  MAX_CODEBASE_BINARY_BYTES,
  scanFileForSecrets,
  type EligibleCodebaseFile,
} from "../../lib/codebase-sync-rules.js";
import { appendOpsLog } from "../../lib/ops-log-buffer.js";
import { contentTypeForDocumentPath } from "../../lib/project-document-files.js";
import {
  isLocalCodebaseR2SyncEnabled,
  isR2Configured,
  listR2Objects,
  putR2ObjectFile,
} from "../../lib/r2-object-store.js";
import { r2ObjectKey, resolveVaultPath } from "../../lib/storage.js";

export const CODEBASE_R2_MANIFEST_RELATIVE_PATH =
  ".backsteros/replication/codebase-r2-manifest.json";

export const CODEBASE_R2_SYNC_BATCH_SIZE = 50;
export const CODEBASE_R2_SYNC_MIN_INTERVAL_MS = 30_000;

export type CodebaseManifestEntry = {
  size: number;
  mtimeMs: number;
  skippedReason?: string;
};

export type CodebaseR2Manifest = {
  version: 1;
  files: Record<string, CodebaseManifestEntry>;
};

export type CodebaseR2SyncResult = {
  ran: boolean;
  bootstrapped: number;
  uploaded: number;
  skippedSecret: number;
  skippedLargeBinary: number;
  skippedRace: number;
  loggedLocalDeletes: number;
  remaining: number;
};

let lastCodebaseSyncAtMs = 0;

export function resetCodebaseR2SyncThrottleForTests(): void {
  lastCodebaseSyncAtMs = 0;
}

function manifestPathFor(vaultRoot: string): string {
  return path.join(path.resolve(vaultRoot), CODEBASE_R2_MANIFEST_RELATIVE_PATH);
}

export async function readCodebaseR2Manifest(
  vaultRoot: string,
): Promise<{ manifest: CodebaseR2Manifest; existed: boolean }> {
  try {
    const raw = await readFile(manifestPathFor(vaultRoot), "utf8");
    const parsed = JSON.parse(raw) as Partial<CodebaseR2Manifest>;
    if (parsed && parsed.files && typeof parsed.files === "object") {
      return {
        manifest: { version: 1, files: { ...parsed.files } },
        existed: true,
      };
    }
  } catch {
    // Missing or unreadable manifest -> treat as first run
  }
  return { manifest: { version: 1, files: {} }, existed: false };
}

export async function writeCodebaseR2Manifest(
  vaultRoot: string,
  manifest: CodebaseR2Manifest,
): Promise<void> {
  const abs = manifestPathFor(vaultRoot);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, JSON.stringify(manifest, null, 2) + "\n", "utf8");
}

async function discoverProjectKeys(vaultRoot: string): Promise<string[]> {
  const projectsDir = path.join(path.resolve(vaultRoot), "Projects");
  let entries;
  try {
    entries = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const keys: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith(".")) continue;
    keys.push(e.name);
  }
  keys.sort((a, b) => a.localeCompare(b));
  return keys;
}

/**
 * Run one bounded Codebase → R2 sync pass on Mac local-core.
 */
export async function syncCodebaseToR2(options?: {
  vaultRoot?: string;
  projectKeys?: readonly string[];
  batchSize?: number;
  force?: boolean;
  skipBootstrap?: boolean;
}): Promise<CodebaseR2SyncResult> {
  const empty: CodebaseR2SyncResult = {
    ran: false,
    bootstrapped: 0,
    uploaded: 0,
    skippedSecret: 0,
    skippedLargeBinary: 0,
    skippedRace: 0,
    loggedLocalDeletes: 0,
    remaining: 0,
  };

  if (!options?.force && !isLocalCodebaseR2SyncEnabled()) {
    return empty;
  }
  if (!isR2Configured()) {
    return empty;
  }

  const now = Date.now();
  if (
    !options?.force &&
    now - lastCodebaseSyncAtMs < CODEBASE_R2_SYNC_MIN_INTERVAL_MS
  ) {
    return empty;
  }
  lastCodebaseSyncAtMs = now;

  const vaultRoot =
    options?.vaultRoot ?? (await resolveVaultPath().catch(() => null));
  if (!vaultRoot) return empty;

  const projectKeys = options?.projectKeys
    ? [...options.projectKeys]
    : await discoverProjectKeys(vaultRoot);
  const projectKeySet = new Set(projectKeys);

  const { manifest: prev, existed } = await readCodebaseR2Manifest(vaultRoot);
  const nextFiles: Record<string, CodebaseManifestEntry> = { ...prev.files };

  const allLocal = new Map<string, EligibleCodebaseFile>();
  for (const key of projectKeys) {
    const files = await listEligibleCodebaseFiles(vaultRoot, key);
    for (const f of files) {
      allLocal.set(f.relativePath, f);
    }
  }

  let bootstrapped = 0;
  if (!existed && !options?.skipBootstrap && allLocal.size > 0) {
    // One-time seed from R2 so already-backfilled files (OS-231) are not re-uploaded.
    for (const key of projectKeys) {
      const prefix = `Projects/${key}/Codebase/`;
      const hasLocalInProj = Array.from(allLocal.keys()).some((k) =>
        k.startsWith(prefix),
      );
      if (!hasLocalInProj) continue;
      const r2Objs = await listR2Objects(prefix).catch(() => []);
      const r2ByKey = new Map(r2Objs.map((o) => [o.key, o] as const));
      for (const [rel, file] of allLocal) {
        if (!rel.startsWith(prefix)) continue;
        const remote = r2ByKey.get(r2ObjectKey(rel));
        if (
          remote &&
          remote.size === file.size &&
          file.mtimeMs <= (remote.lastModifiedMs || 0) + 2000
        ) {
          nextFiles[rel] = { size: file.size, mtimeMs: file.mtimeMs };
          bootstrapped += 1;
        }
      }
    }
  }

  // Log local deletions for scanned projects without deleting anything from R2.
  let loggedLocalDeletes = 0;
  for (const rel of Object.keys(nextFiles)) {
    const m = /^Projects\/([^/]+)\/Codebase\//.exec(rel);
    if (!m || !projectKeySet.has(m[1]!)) continue;
    if (!allLocal.has(rel)) {
      appendOpsLog("info", "codebase-r2-sync local deletion (R2 kept)", rel);
      delete nextFiles[rel];
      loggedLocalDeletes += 1;
    }
  }

  // Identify new or changed local files.
  const toPush: EligibleCodebaseFile[] = [];
  for (const file of allLocal.values()) {
    const prior = nextFiles[file.relativePath];
    if (prior && prior.size === file.size && prior.mtimeMs === file.mtimeMs) {
      continue;
    }
    toPush.push(file);
  }

  const batchSize = options?.batchSize ?? CODEBASE_R2_SYNC_BATCH_SIZE;
  const batch = toPush.slice(0, batchSize);
  let uploaded = 0;
  let skippedSecret = 0;
  let skippedLargeBinary = 0;
  let skippedRace = 0;

  for (const file of batch) {
    // Rule 4: skip binary files > 100 MB
    if (file.size > MAX_CODEBASE_BINARY_BYTES) {
      const bin = await isBinaryFile(file.absolutePath).catch(() => true);
      if (bin) {
        appendOpsLog(
          "info",
          "codebase-r2-sync skipped large binary (>100MB)",
          file.relativePath,
        );
        nextFiles[file.relativePath] = {
          size: file.size,
          mtimeMs: file.mtimeMs,
          skippedReason: "rule4_large_binary",
        };
        skippedLargeBinary += 1;
        continue;
      }
    }

    // Rule 6: content secret scan (only on files being pushed; log path & reason only)
    const scan = await scanFileForSecrets(
      file.absolutePath,
      file.relativePath,
    ).catch(() => ({ hasSecret: true as const, reason: "scan_error" }));
    if (scan.hasSecret) {
      appendOpsLog(
        "info",
        "codebase-r2-sync skipped secret content (" + scan.reason + ")",
        file.relativePath,
      );
      nextFiles[file.relativePath] = {
        size: file.size,
        mtimeMs: file.mtimeMs,
        skippedReason: "rule6_" + scan.reason,
      };
      skippedSecret += 1;
      continue;
    }

    // Rule 8: re-stat race guard — do not upload if file changed during scan
    const recheck = await lstat(file.absolutePath).catch(() => null);
    if (
      !recheck ||
      !recheck.isFile() ||
      recheck.isSymbolicLink() ||
      recheck.size !== file.size ||
      Math.trunc(recheck.mtimeMs) !== file.mtimeMs
    ) {
      skippedRace += 1;
      continue;
    }

    // Push directly to R2 (Mac -> R2; cloud disk never touched)
    await putR2ObjectFile(
      r2ObjectKey(file.relativePath),
      file.absolutePath,
      file.size,
      contentTypeForDocumentPath(file.relativePath),
    );
    nextFiles[file.relativePath] = {
      size: file.size,
      mtimeMs: file.mtimeMs,
    };
    uploaded += 1;
  }

  const changed =
    !existed ||
    bootstrapped > 0 ||
    uploaded > 0 ||
    skippedSecret > 0 ||
    skippedLargeBinary > 0 ||
    loggedLocalDeletes > 0;
  if (changed) {
    await writeCodebaseR2Manifest(vaultRoot, { version: 1, files: nextFiles });
  }

  return {
    ran: true,
    bootstrapped,
    uploaded,
    skippedSecret,
    skippedLargeBinary,
    skippedRace,
    loggedLocalDeletes,
    remaining: Math.max(0, toPush.length - batch.length) + skippedRace,
  };
}
