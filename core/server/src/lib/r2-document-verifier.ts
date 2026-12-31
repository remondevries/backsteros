/**
 * Strictly read-only dry-run verifier for binary project documents under
 * Projects/{key}/Documents/. Streams local disk SHA-256 against R2 object
 * SHA-256 and Postgres documents.checksum. Never modifies or deletes files.
 */
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

import {
  isMarkdownDocumentPath,
  isProjectDocumentsVaultPath,
} from "./project-document-files.js";
import { getR2ObjectStream } from "./r2-object-store.js";
import { isBinaryProjectDocumentStorageKey, r2ObjectKey } from "./storage.js";
import { hashFileStream } from "./stream-file.js";

export type DbDocumentChecksumRow = {
  id: string;
  storageKey: string;
  byteSize: number;
  checksum: string | null;
};

export type VerifyItemStatus =
  | "verified_match"
  | "verified_match_no_db_row"
  | "missing_in_r2"
  | "r2_mismatch"
  | "db_mismatch"
  | "r2_only_present"
  | "r2_only_missing_in_r2"
  | "r2_only_db_mismatch"
  | "error";

export type VerifyDocumentIssue = {
  storageKey: string;
  status: Exclude<VerifyItemStatus, "verified_match" | "verified_match_no_db_row" | "r2_only_present">;
  localSize: number | null;
  localSha256: string | null;
  r2Size: number | null;
  r2Sha256: string | null;
  dbSize: number | null;
  dbSha256: string | null;
  documentId: string | null;
  detail?: string;
};

export type R2VerificationSummary = {
  dryRun: true;
  scannedLocalBinaryDocs: number;
  scannedDbBinaryDocs: number;
  verifiedMatch: number;
  verifiedMatchNoDbRow: number;
  reclaimableLocalBytes: number;
  missingInR2: number;
  r2Mismatch: number;
  dbMismatch: number;
  r2OnlyPresent: number;
  r2OnlyMissingInR2: number;
  r2OnlyDbMismatch: number;
  errors: number;
  issues: VerifyDocumentIssue[];
};

export type R2StreamReader = (
  key: string,
) => Promise<{ body: Readable; contentLength: number | null } | null>;

async function hashReadableStream(
  stream: Readable,
): Promise<{ byteSize: number; checksum: string }> {
  const hash = createHash("sha256");
  let byteSize = 0;
  try {
    for await (const chunk of stream) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      hash.update(buf);
      byteSize += buf.byteLength;
    }
  } finally {
    stream.destroy();
  }
  return { byteSize, checksum: hash.digest("hex") };
}

async function walkBinaryProjectDocs(
  vaultRoot: string,
  relPrefix: string,
  out: Array<{ storageKey: string; absolute: string; size: number }>,
): Promise<void> {
  const dir = relPrefix ? path.join(vaultRoot, relPrefix) : vaultRoot;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const rel = relPrefix ? relPrefix + "/" + entry.name : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkBinaryProjectDocs(vaultRoot, rel, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isProjectDocumentsVaultPath(rel) && !isMarkdownDocumentPath(rel)) {
      const info = await stat(abs);
      out.push({ storageKey: rel, absolute: abs, size: info.size });
    }
  }
}

export async function verifyR2BinaryProjectDocuments(options: {
  vaultRoot: string;
  dbRows: readonly DbDocumentChecksumRow[];
  readR2Stream?: R2StreamReader;
  concurrency?: number;
  projectKeyFilter?: string;
}): Promise<R2VerificationSummary> {
  const readR2: R2StreamReader =
    options.readR2Stream ??
    (async (key) => {
      const res = await getR2ObjectStream(key);
      if (!res) return null;
      return { body: res.body, contentLength: res.contentLength };
    });

  const concurrency = Math.max(1, Math.min(32, options.concurrency ?? 8));
  const prefixFilter = options.projectKeyFilter
    ? "Projects/" + options.projectKeyFilter + "/Documents/"
    : null;

  const localFiles: Array<{ storageKey: string; absolute: string; size: number }> = [];
  const projectsDir = path.join(options.vaultRoot, "Projects");
  let projectEntries: Dirent[] = [];
  try {
    projectEntries = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    projectEntries = [];
  }
  for (const proj of projectEntries) {
    if (!proj.isDirectory() || proj.name.startsWith(".")) continue;
    if (options.projectKeyFilter && proj.name !== options.projectKeyFilter) continue;
    await walkBinaryProjectDocs(
      options.vaultRoot,
      "Projects/" + proj.name + "/Documents",
      localFiles,
    );
  }
  localFiles.sort((a, b) => a.storageKey.localeCompare(b.storageKey));

  const dbByKey = new Map<string, DbDocumentChecksumRow>();
  for (const row of options.dbRows) {
    const normalized = row.storageKey.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!isBinaryProjectDocumentStorageKey(normalized)) continue;
    if (prefixFilter && !normalized.startsWith(prefixFilter)) continue;
    dbByKey.set(normalized, { ...row, storageKey: normalized });
  }

  const localKeySet = new Set(localFiles.map((f) => f.storageKey));
  const r2OnlyDbRows = Array.from(dbByKey.values()).filter(
    (r) => !localKeySet.has(r.storageKey) && r.byteSize > 0,
  );

  const summary: R2VerificationSummary = {
    dryRun: true,
    scannedLocalBinaryDocs: localFiles.length,
    scannedDbBinaryDocs: dbByKey.size,
    verifiedMatch: 0,
    verifiedMatchNoDbRow: 0,
    reclaimableLocalBytes: 0,
    missingInR2: 0,
    r2Mismatch: 0,
    dbMismatch: 0,
    r2OnlyPresent: 0,
    r2OnlyMissingInR2: 0,
    r2OnlyDbMismatch: 0,
    errors: 0,
    issues: [],
  };

  const runPool = async <T>(
    items: readonly T[],
    worker: (item: T) => Promise<void>,
  ) => {
    let idx = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, items.length) },
      async () => {
        while (idx < items.length) {
          const item = items[idx++]!;
          await worker(item);
        }
      },
    );
    await Promise.all(workers);
  };

  await runPool(localFiles, async (local) => {
    const dbRow = dbByKey.get(local.storageKey) ?? null;
    try {
      const [localHashed, remoteStream] = await Promise.all([
        hashFileStream(local.absolute),
        readR2(r2ObjectKey(local.storageKey)),
      ]);
      if (!remoteStream) {
        summary.missingInR2 += 1;
        summary.issues.push({
          storageKey: local.storageKey,
          status: "missing_in_r2",
          localSize: localHashed.byteSize,
          localSha256: localHashed.checksum,
          r2Size: null,
          r2Sha256: null,
          dbSize: dbRow?.byteSize ?? null,
          dbSha256: dbRow?.checksum ?? null,
          documentId: dbRow?.id ?? null,
        });
        return;
      }
      const r2Hashed = await hashReadableStream(remoteStream.body);
      if (
        r2Hashed.byteSize !== localHashed.byteSize ||
        r2Hashed.checksum !== localHashed.checksum
      ) {
        summary.r2Mismatch += 1;
        summary.issues.push({
          storageKey: local.storageKey,
          status: "r2_mismatch",
          localSize: localHashed.byteSize,
          localSha256: localHashed.checksum,
          r2Size: r2Hashed.byteSize,
          r2Sha256: r2Hashed.checksum,
          dbSize: dbRow?.byteSize ?? null,
          dbSha256: dbRow?.checksum ?? null,
          documentId: dbRow?.id ?? null,
        });
        return;
      }
      if (!dbRow) {
        summary.verifiedMatchNoDbRow += 1;
        summary.reclaimableLocalBytes += localHashed.byteSize;
        return;
      }
      const dbChecksumMatches =
        !dbRow.checksum || dbRow.checksum.toLowerCase() === localHashed.checksum;
      const dbSizeMatches = dbRow.byteSize === localHashed.byteSize;
      if (!dbChecksumMatches || !dbSizeMatches) {
        summary.dbMismatch += 1;
        summary.issues.push({
          storageKey: local.storageKey,
          status: "db_mismatch",
          localSize: localHashed.byteSize,
          localSha256: localHashed.checksum,
          r2Size: r2Hashed.byteSize,
          r2Sha256: r2Hashed.checksum,
          dbSize: dbRow.byteSize,
          dbSha256: dbRow.checksum,
          documentId: dbRow.id,
        });
        return;
      }
      summary.verifiedMatch += 1;
      summary.reclaimableLocalBytes += localHashed.byteSize;
    } catch (error) {
      summary.errors += 1;
      summary.issues.push({
        storageKey: local.storageKey,
        status: "error",
        localSize: local.size,
        localSha256: null,
        r2Size: null,
        r2Sha256: null,
        dbSize: dbRow?.byteSize ?? null,
        dbSha256: dbRow?.checksum ?? null,
        documentId: dbRow?.id ?? null,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  });

  await runPool(r2OnlyDbRows, async (dbRow) => {
    try {
      const remoteStream = await readR2(r2ObjectKey(dbRow.storageKey));
      if (!remoteStream) {
        summary.r2OnlyMissingInR2 += 1;
        summary.issues.push({
          storageKey: dbRow.storageKey,
          status: "r2_only_missing_in_r2",
          localSize: null,
          localSha256: null,
          r2Size: null,
          r2Sha256: null,
          dbSize: dbRow.byteSize,
          dbSha256: dbRow.checksum,
          documentId: dbRow.id,
        });
        return;
      }
      const r2Hashed = await hashReadableStream(remoteStream.body);
      const dbChecksumMatches =
        !dbRow.checksum || dbRow.checksum.toLowerCase() === r2Hashed.checksum;
      const dbSizeMatches = dbRow.byteSize === r2Hashed.byteSize;
      if (!dbChecksumMatches || !dbSizeMatches) {
        summary.r2OnlyDbMismatch += 1;
        summary.issues.push({
          storageKey: dbRow.storageKey,
          status: "r2_only_db_mismatch",
          localSize: null,
          localSha256: null,
          r2Size: r2Hashed.byteSize,
          r2Sha256: r2Hashed.checksum,
          dbSize: dbRow.byteSize,
          dbSha256: dbRow.checksum,
          documentId: dbRow.id,
        });
        return;
      }
      summary.r2OnlyPresent += 1;
    } catch (error) {
      summary.errors += 1;
      summary.issues.push({
        storageKey: dbRow.storageKey,
        status: "error",
        localSize: null,
        localSha256: null,
        r2Size: null,
        r2Sha256: null,
        dbSize: dbRow.byteSize,
        dbSha256: dbRow.checksum,
        documentId: dbRow.id,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  });

  summary.issues.sort((a, b) => a.storageKey.localeCompare(b.storageKey));
  return summary;
}
