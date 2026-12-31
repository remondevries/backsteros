/**
 * Keep Postgres document metadata aligned with on-disk vault files.
 * Vault replication writes files without updating documents.byte_size — this
 * module repairs that drift and is invoked after replication applies files.
 * Markdown rows still get frontmatter indexing; binary Documents skip it.
 */
import { and, eq, isNull, sql } from "drizzle-orm";

import { db } from "../db/index.js";
import { documents } from "../db/schema.js";
import {
  contentTypeForDocumentPath,
  isMarkdownDocumentPath,
  snippetForBinaryDocument,
} from "../lib/project-document-files.js";
import { headR2Object } from "../lib/r2-object-store.js";
import {
  checksumForContent,
  documentContentEtag,
  getObject,
  getObjectFileMetadata,
  isR2OnlyStorageKey,
  putObject,
  r2ObjectKey,
  resolveVaultPath,
  snippetForContent,
} from "../lib/storage.js";
import { getCoreReplicationConfig } from "./core-replication/config.js";
import {
  applyVaultPullResponse,
  listMarkdownFiles,
} from "./core-replication/vault-replication.js";
import { withDocumentContentRowLock } from "./document-content-row-lock.js";
import { upsertDocumentSearchIndex } from "./document-search-index.js";

export type VaultMetadataReconcileResult = {
  scanned: number;
  metadataUpdated: number;
  pulledFromPeer: number;
  staleZeroMetadata: number;
  missingFileWithBytes: number;
  samples: Array<{
    path: string;
    storageKey: string;
    issue: string;
  }>;
};

function replicationWorkspaceId(): string | null {
  const raw = process.env.CORE_REPLICATION_WORKSPACE_IDS?.trim();
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim();
  return first || null;
}

/** Sync one document row from its vault file (if present). */
export async function syncDocumentMetadataFromStorageKey(
  workspaceId: string,
  storageKey: string,
): Promise<"updated" | "skipped" | "no_row"> {
  const [lookup] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.workspaceId, workspaceId),
        eq(documents.storageKey, storageKey),
        isNull(documents.deletedAt),
        eq(documents.kind, "document"),
      ),
    )
    .limit(1);

  if (!lookup) {
    return "no_row";
  }

  // Index / DOC-n allocation / vault rewrite must share the content row lock
  // with updateDocumentContent — otherwise concurrent heals mint distinct
  // DOC-n keys and overwrite each other's CAS winners.
  const result = await withDocumentContentRowLock(
    workspaceId,
    lookup.id,
    async (row, tx) => {
      let content: string;
      let bytes: Uint8Array;
      let byteSize: number;
      let objectContentType: string;
      let streamedChecksum: string | null = null;
      try {
        if (!isMarkdownDocumentPath(storageKey)) {
          if (isR2OnlyStorageKey(storageKey) && row.checksum && row.byteSize > 0) {
            const head = await headR2Object(r2ObjectKey(storageKey));
            if (head && head.size === row.byteSize) {
              content = "";
              bytes = new Uint8Array();
              byteSize = head.size;
              objectContentType =
                row.contentType?.trim() || contentTypeForDocumentPath(storageKey);
              streamedChecksum = row.checksum;
            } else {
              const file = await getObjectFileMetadata(storageKey);
              content = "";
              bytes = new Uint8Array();
              byteSize = file.byteSize;
              objectContentType = file.contentType;
              streamedChecksum = file.checksum;
            }
          } else {
            const file = await getObjectFileMetadata(storageKey);
            content = "";
            bytes = new Uint8Array();
            byteSize = file.byteSize;
            objectContentType = file.contentType;
            streamedChecksum = file.checksum;
          }
        } else {
          const object = await getObject(storageKey);
          content = object.body;
          bytes = object.bytes;
          byteSize = object.byteSize;
          objectContentType = object.contentType;
        }
      } catch {
        return "skipped" as const;
      }

      const markdown = isMarkdownDocumentPath(storageKey);
      const contentType =
        row.contentType?.trim() ||
        contentTypeForDocumentPath(storageKey) ||
        objectContentType;

      let checksum =
        byteSize > 0
          ? streamedChecksum ?? checksumForContent(markdown ? content : bytes)
          : null;
      let snippet = byteSize > 0
        ? markdown
          ? snippetForContent(content)
          : snippetForBinaryDocument({
              path: row.path,
              title: row.title,
              byteSize,
            })
        : null;
      let contentEtag =
        byteSize > 0
          ? streamedChecksum?.slice(0, 32) ?? documentContentEtag(markdown ? content : bytes)
          : null;

      if (
        row.byteSize === byteSize &&
        row.checksum === checksum &&
        row.snippet === snippet
      ) {
        if (byteSize > 0 && markdown) {
          if ((row.contentEtag ?? null) !== contentEtag) {
            await tx
              .update(documents)
              .set({ contentEtag, updatedAt: sql`${documents.updatedAt}` })
              .where(eq(documents.id, row.id));
          }
          await upsertDocumentSearchIndex(
            {
              documentId: row.id,
              workspaceId,
              searchBody: content,
              contentEtag,
            },
            tx,
          );
        }
        return "skipped" as const;
      }

      // Never let an empty on-disk file zero out richer metadata and bump
      // contentVersion — that LWW-wins against a peer that still has the body.
      if (byteSize === 0 && row.byteSize > 0) {
        return "skipped" as const;
      }

      let contentChanged =
        row.byteSize !== byteSize || row.checksum !== checksum;

      let propertyFields: {
        properties?: Record<string, unknown>;
        docKey?: string | null;
        frontMatterValid?: boolean;
        checksum?: string;
        snippet?: string | null;
      } = {};

      if (byteSize > 0 && markdown) {
        const { indexDocumentFromContent } = await import(
          "./document-properties.js"
        );
        const indexed = await indexDocumentFromContent({
          workspaceId,
          row,
          content,
          assignDocKey: true,
          executor: tx,
        });
        if ("invalidYaml" in indexed) {
          propertyFields = {
            frontMatterValid: false,
            properties: {},
          };
        } else {
          if (indexed.content !== content) {
            await putObject(storageKey, indexed.content, contentType);
            content = indexed.content;
            byteSize = Buffer.byteLength(content, "utf8");
            checksum = checksumForContent(content);
            contentEtag = documentContentEtag(content);
            snippet = indexed.snippet;
            contentChanged = true;
          } else {
            snippet = indexed.snippet;
            checksum = indexed.checksum;
          }
          propertyFields = {
            properties: indexed.properties,
            docKey: indexed.docKey,
            frontMatterValid: true,
            checksum,
            snippet,
          };
        }
      } else if (byteSize > 0 && !markdown) {
        propertyFields = {
          frontMatterValid: false,
          properties: {},
          checksum: checksum ?? undefined,
          snippet,
        };
      }

      const nextContentVersion = contentChanged
        ? row.contentVersion + 1
        : row.contentVersion;

      await tx
        .update(documents)
        .set({
          byteSize,
          contentType,
          checksum: propertyFields.checksum ?? checksum,
          snippet: propertyFields.snippet ?? snippet,
          contentVersion: nextContentVersion,
          contentEtag,
          properties: propertyFields.properties ?? row.properties,
          docKey: propertyFields.docKey ?? row.docKey,
          frontMatterValid:
            propertyFields.frontMatterValid ?? row.frontMatterValid,
          updatedAt: new Date(),
        })
        .where(eq(documents.id, row.id));

      if (byteSize > 0 && markdown) {
        await upsertDocumentSearchIndex(
          {
            documentId: row.id,
            workspaceId,
            searchBody: content,
            contentEtag,
          },
          tx,
        );
      }

      return {
        status: "updated" as const,
        contentChanged,
        nextContentVersion,
        projectId: row.projectId,
        documentId: row.id,
      };
    },
  );

  if (!result) {
    return "no_row";
  }
  if (result === "skipped") {
    return "skipped";
  }

  // Vault / replication drift that bumps the body version — notify open shells
  // (agents editing .md on disk) without waiting for PowerSync, and nudge the
  // peer core so cloud↔local stay live.
  if (result.contentChanged) {
    const { publishDocumentWorkspaceUpdated } = await import(
      "../lib/workspace-events.js"
    );
    publishDocumentWorkspaceUpdated(workspaceId, result.documentId, {
      projectId: result.projectId,
      contentVersion: result.nextContentVersion,
    });
    const { notifyPeerOfDocumentWrite } = await import(
      "./core-replication/nudge.js"
    );
    notifyPeerOfDocumentWrite({
      workspaceId,
      reason: "document",
      entity: "document",
      entityId: result.documentId,
      storageKey,
      contentVersion: result.nextContentVersion,
      projectId: result.projectId,
    });
  }

  return "updated";
}

/** Pull a single vault markdown path from the replication peer into this core's vault. */
export async function pullVaultMarkdownFromPeer(
  relativePath: string,
  timeoutMs = 120_000,
): Promise<boolean> {
  const config = getCoreReplicationConfig();
  if (!config) {
    return false;
  }

  const vaultRoot = await resolveVaultPath().catch(() => null);
  if (!vaultRoot) {
    return false;
  }

  const url = new URL(`${config.peerUrl}/internal/core-replication/vault/file`);
  url.searchParams.set("path", relativePath);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers: {
        Authorization: "Bearer " + config.secret,
        ...(!isMarkdownDocumentPath(relativePath) ? { "X-Vault-Transfer": "raw" } : {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return false;
    }
    await applyVaultPullResponse(vaultRoot, response);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Cloud-side guard against bounce-back pulls (OS-230 incident).
 *
 * When cloud serves an R2-only file to the Mac, the Mac writes it locally and
 * heals metadata, which nudges cloud with that storage key. Cloud's nudge
 * handler then pulled the file back from the Mac through the replication write
 * path. Skip that pull when cloud already holds the object in R2 and the DB
 * size agrees with R2: the Mac cannot have anything newer that cloud lacks
 * unless the sizes differ. Real Mac edits still arrive through the Mac's own
 * vault push (PUT /vault/stream or /vault/file).
 */
export async function cloudShouldSkipPeerVaultPull(
  relativePath: string,
): Promise<boolean> {
  const config = getCoreReplicationConfig();
  if (!config || config.role !== "cloud") return false;
  const storageKey = relativePath.trim().replace(/\\/g, "/");
  if (!storageKey || !isR2OnlyStorageKey(storageKey)) return false;
  const head = await headR2Object(r2ObjectKey(storageKey)).catch(() => null);
  if (!head || head.size == null || head.size <= 0) return false;
  const [row] = await db
    .select({ byteSize: documents.byteSize })
    .from(documents)
    .where(
      and(eq(documents.storageKey, storageKey), isNull(documents.deletedAt)),
    )
    .limit(1);
  if (row && row.byteSize > 0 && row.byteSize !== head.size) return false;
  return true;
}

/**
 * Scan document rows vs vault files; pull from peer when local body is missing
 * or empty but metadata or peer manifest says there should be content.
 */
export async function reconcileVaultDocumentMetadata(
  workspaceId: string,
  options?: { pullFromPeer?: boolean; sampleLimit?: number },
): Promise<VaultMetadataReconcileResult> {
  const pullFromPeer = options?.pullFromPeer !== false;
  const sampleLimit = options?.sampleLimit ?? 12;

  const rows = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.workspaceId, workspaceId),
        isNull(documents.deletedAt),
        eq(documents.kind, "document"),
      ),
    );

  const vaultRoot = await resolveVaultPath().catch(() => null);
  const peerByPath = new Map<string, { size: number; mtimeMs: number }>();
  if (pullFromPeer && getCoreReplicationConfig()?.role === "local") {
    const config = getCoreReplicationConfig();
    if (config) {
      try {
        const response = await fetch(
          `${config.peerUrl}/internal/core-replication/vault/manifest`,
          {
            headers: { Authorization: `Bearer ${config.secret}` },
          },
        );
        if (response.ok) {
          const body = (await response.json()) as {
            files?: Array<{
              relativePath: string;
              size: number;
              mtimeMs: number;
            }>;
          };
          for (const file of body.files ?? []) {
            peerByPath.set(file.relativePath, {
              size: file.size,
              mtimeMs: file.mtimeMs,
            });
          }
        }
      } catch {
        // peer unreachable — still reconcile from local disk
      }
    }
  }

  let localByPath = new Map<string, { size: number; mtimeMs: number }>();
  if (vaultRoot) {
    const localFiles = await listMarkdownFiles(vaultRoot);
    localByPath = new Map(
      localFiles.map((f) => [f.relativePath, f] as const),
    );
  }

  const result: VaultMetadataReconcileResult = {
    scanned: rows.length,
    metadataUpdated: 0,
    pulledFromPeer: 0,
    staleZeroMetadata: 0,
    missingFileWithBytes: 0,
    samples: [],
  };

  for (const row of rows) {
    const storageKey = row.storageKey.replace(/\\/g, "/");
    const local = localByPath.get(storageKey);
    const peer = peerByPath.get(storageKey);

    let issue: string | null = null;

    if (row.byteSize === 0 && (local?.size ?? 0) > 0) {
      issue = "stale_zero_metadata_local_file";
      result.staleZeroMetadata += 1;
    } else if (row.byteSize === 0 && (peer?.size ?? 0) > 0) {
      issue = "stale_zero_metadata_peer_file";
      result.staleZeroMetadata += 1;
    } else if (row.byteSize > 0 && !local) {
      if (isR2OnlyStorageKey(storageKey)) {
        const head = await headR2Object(r2ObjectKey(storageKey)).catch(() => null);
        if (head && head.size === row.byteSize) {
          continue;
        }
      }
      issue = "missing_file_with_bytes";
      result.missingFileWithBytes += 1;
    } else if (
      row.byteSize > 0 &&
      local &&
      local.size === 0
    ) {
      issue = "empty_file_with_bytes";
      result.missingFileWithBytes += 1;
    } else if (
      row.byteSize > 0 &&
      local &&
      local.size > 0 &&
      local.size !== row.byteSize
    ) {
      issue = "size_mismatch";
    }

    const needsPeerPull =
      pullFromPeer &&
      issue !== null &&
      getCoreReplicationConfig()?.role === "local" &&
      peer &&
      peer.size > 0 &&
      (!local || local.size === 0 || peer.size > local.size);

    if (needsPeerPull) {
      const pulled = await pullVaultMarkdownFromPeer(storageKey);
      if (pulled) {
        result.pulledFromPeer += 1;
        const refreshed = await listMarkdownFiles(vaultRoot!);
        localByPath = new Map(
          refreshed.map((f) => [f.relativePath, f] as const),
        );
      }
    }

    const syncResult = await syncDocumentMetadataFromStorageKey(
      workspaceId,
      storageKey,
    );
    if (syncResult === "updated") {
      result.metadataUpdated += 1;
    }

    if (issue && result.samples.length < sampleLimit) {
      result.samples.push({
        path: row.path,
        storageKey,
        issue,
      });
    }
  }

  return result;
}

/** After vault replication writes a file, refresh the matching document row. */
export async function syncDocumentMetadataAfterVaultWrite(
  relativePath: string,
): Promise<void> {
  const workspaceId = replicationWorkspaceId();
  if (!workspaceId) return;
  const storageKey = relativePath.replace(/\\/g, "/");
  await syncDocumentMetadataFromStorageKey(workspaceId, storageKey);
}
