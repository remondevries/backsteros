import { and, asc, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";

import type {
  CreateDocumentInput,
  DocumentType,
  UpdateDocumentContentInput,
  UpdateDocumentInput,
} from "@backsteros/contracts";

import { db } from "../db/index.js";
import { documentSearchIndex, documents, projects, tasks } from "../db/schema.js";
import { newId } from "../lib/crypto.js";
import { bodyForSnippet } from "../lib/document-frontmatter.js";
import { MAX_DOCUMENT_FILE_BYTES } from "../lib/project-document-files.js";
import type { FileInputStream } from "../lib/stream-file.js";
import {
  resolveDocumentListPagination,
  resolveSectionIfMatchVersion,
} from "../lib/document-property-filters.js";
import {
  clampRetrievalBudget,
  DOCUMENT_RETRIEVAL_BODY_CONCURRENCY,
  DOCUMENT_RETRIEVAL_SLOW_MS,
  DOCUMENT_RETRIEVAL_DEFAULT_CANDIDATE_LIMIT,
  indexedBodyIsFresh,
  loadRetrievalCandidateBodies,
  retrieveDocumentSections,
  type RetrievalHit,
} from "../lib/document-retrieval.js";
import {
  DocumentSectionError,
  readDocumentSection,
  replaceDocumentSectionBody,
} from "../lib/document-sections.js";
import { appendOpsLog } from "../lib/ops-log-buffer.js";
import { bumpAgentSearchCache } from "../lib/agent-search-cache.js";
import * as timeEntryService from "./time-entries/index.js";
import {
  contentTypeForDocumentPath,
  isMarkdownContentType,
  isMarkdownDocumentPath,
  snippetForBinaryDocument,
} from "../lib/project-document-files.js";
import {
  buildStorageKey,
  checksumForContent,
  deleteObject,
  documentContentEtag,
  ensureProjectVaultFolders,
  getObject,
  getObjectFile,
  getObjectStream,
  putObject,
  putObjectStream,
  snippetForContent,
  SPACES_CATEGORY_KNOWLEDGE_BASE,
  SPACES_CATEGORY_SUPPORT,
  SPACES_CATEGORY_WEBSITES,
  SPACES_SECOND_BRAIN_FOLDER,
  SPACES_SECOND_BRAIN_RELATIVE,
  rewriteLegacyKnowledgeBaseStorageKey,
} from "../lib/storage.js";
import { compareAndSwapDocumentContent } from "./document-content-cas-write.js";
import { diskContentNeedsMetadataHeal } from "./document-content-heal.js";
import { withDocumentContentRowLock } from "./document-content-row-lock.js";
import {
  DocumentPropertyError,
  syncDocumentContentProperties,
} from "./document-properties.js";
import { awaitDocumentContentSaveTestGate } from "./document-content-save-test-gate.js";
import {
  DOCUMENT_CONTENT_SAVE_TIMEOUT_MS,
  withDocumentContentSaveTimeout,
} from "./document-content-timeout.js";
import { syncDocumentMetadataFromStorageKey } from "./vault-document-metadata.js";
import {
  documentsPlainQuerySql,
  upsertDocumentSearchIndex,
} from "./document-search-index.js";
import { upsertDocumentVersion } from "./document-versions.js";
import { recordDocumentContentSyncEvent } from "./sync.js";
import { getProjectById } from "./tasks-projects.js";
import {
  healSpacesHierarchy,
  moveDocumentWithPathRewrite,
} from "./spaces-hierarchy.js";

export { diskContentNeedsMetadataHeal } from "./document-content-heal.js";
export { healSpacesHierarchy } from "./spaces-hierarchy.js";

type DbExecutor = Pick<typeof db, "select" | "insert" | "update">;

const SPACES_HIERARCHY_SEED: ReadonlyArray<{
  path: string;
  title: string;
  parentPath: string | null;
}> = [
  {
    path: SPACES_CATEGORY_KNOWLEDGE_BASE,
    title: "Knowledge Base",
    parentPath: null,
  },
  {
    path: SPACES_SECOND_BRAIN_RELATIVE,
    title: "Second brain",
    parentPath: SPACES_CATEGORY_KNOWLEDGE_BASE,
  },
  {
    path: SPACES_CATEGORY_SUPPORT,
    title: "Support",
    parentPath: null,
  },
  {
    path: SPACES_CATEGORY_WEBSITES,
    title: "Websites",
    parentPath: null,
  },
];

const SPACES_CATEGORY_ROOT_PATHS = new Set(
  SPACES_HIERARCHY_SEED.filter((row) => row.parentPath == null).map(
    (row) => row.path,
  ),
);

async function getDocumentRow(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
) {
  const [row] = await executor
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.workspaceId, workspaceId),
        eq(documents.id, id),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function findDocumentByPath(
  workspaceId: string,
  type: DocumentType,
  path: string,
  projectId?: string | null,
  executor: DbExecutor = db,
) {
  const conditions = [
    eq(documents.workspaceId, workspaceId),
    eq(documents.type, type),
    eq(documents.path, path),
    isNull(documents.deletedAt),
  ];

  if (type === "project") {
    conditions.push(eq(documents.projectId, projectId ?? ""));
  } else {
    conditions.push(sql`${documents.projectId} IS NULL`);
  }

  const [row] = await executor
    .select()
    .from(documents)
    .where(and(...conditions))
    .limit(1);

  return row ?? null;
}

function propertyScalarIn(
  key: "type" | "audience" | "status" | "project",
  values: string[],
) {
  if (values.length === 1) {
    return sql`${documents.properties}->>${key} = ${values[0]}`;
  }
  return or(
    ...values.map((value) => sql`${documents.properties}->>${key} = ${value}`),
  )!;
}

export async function listDocuments(
  workspaceId: string,
  filters?: {
    type?: DocumentType | DocumentType[];
    projectId?: string;
    /** Semantic type from the OS-26 properties index (front matter `type`). */
    propertyType?: string[];
    /** Property audience from the OS-26 properties index. */
    audience?: string[];
    /** Property status from the OS-26 properties index. */
    status?: string[];
    /**
     * Restrict to these document ids (OS-206). Empty → no rows.
     * Unknown / other-workspace / deleted ids are omitted.
     */
    ids?: string[];
    /** Page size after filters (omit for all matching rows). */
    limit?: number;
    /** Rows to skip after filters (only applied when `limit` is set). */
    offset?: number;
  },
  executor: DbExecutor = db,
) {
  const structuralTypes = filters?.type
    ? Array.isArray(filters.type)
      ? filters.type
      : [filters.type]
    : [];

  // OS-162 / audit #14: never ensure/heal hierarchy on list (write-on-read).
  // Use POST /api/v1/spaces/heal or spaces create paths instead.

  const ids = (filters?.ids ?? [])
    .map((id) => id.trim())
    .filter(Boolean);
  if (filters?.ids && ids.length === 0) {
    return [];
  }

  const conditions = [
    eq(documents.workspaceId, workspaceId),
    isNull(documents.deletedAt),
  ];

  if (ids.length > 0) {
    conditions.push(inArray(documents.id, ids));
  }

  if (structuralTypes.length === 1) {
    conditions.push(eq(documents.type, structuralTypes[0]!));
  } else if (structuralTypes.length > 1) {
    conditions.push(inArray(documents.type, structuralTypes));
  }

  if (filters?.projectId) {
    conditions.push(eq(documents.projectId, filters.projectId));
  }

  if (filters?.propertyType?.length) {
    conditions.push(propertyScalarIn("type", filters.propertyType));
  }
  if (filters?.audience?.length) {
    conditions.push(propertyScalarIn("audience", filters.audience));
  }
  if (filters?.status?.length) {
    conditions.push(propertyScalarIn("status", filters.status));
  }

  const { limit, offset } = resolveDocumentListPagination({
    limit: filters?.limit,
    offset: filters?.offset,
  });

  const query = executor
    .select()
    .from(documents)
    .where(and(...conditions))
    .orderBy(desc(documents.updatedAt));

  // Apply pagination only after WHERE filters (see applyDocumentListPagination).
  if (limit == null) return query;
  if (offset != null && offset > 0) return query.limit(limit).offset(offset);
  return query.limit(limit);
}

/**
 * Ensure Knowledge Base / Support / Websites folder rows exist, and attach
 * orphan root knowledge documents under Second brain.
 */
export async function ensureSpacesHierarchy(
  workspaceId: string,
  executor: DbExecutor = db,
): Promise<void> {
  const byPath = new Map<string, string>();

  for (const seed of SPACES_HIERARCHY_SEED) {
    let row = await findDocumentByPath(
      workspaceId,
      "knowledge",
      seed.path,
      null,
      executor,
    );
    if (!row) {
      const parentId = seed.parentPath
        ? (byPath.get(seed.parentPath) ?? null)
        : null;
      try {
        row = await createDocument(
          workspaceId,
          {
            type: "knowledge",
            kind: "folder",
            title: seed.title,
            path: seed.path,
            parentId: parentId ?? undefined,
            content: "",
          },
          newId(),
          executor,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "DOCUMENT_PATH_EXISTS"
        ) {
          row = await findDocumentByPath(
            workspaceId,
            "knowledge",
            seed.path,
            null,
            executor,
          );
        } else {
          throw error;
        }
      }
    } else if (seed.parentPath) {
      const expectedParentId = byPath.get(seed.parentPath) ?? null;
      if (expectedParentId && row.parentId !== expectedParentId) {
        await executor
          .update(documents)
          .set({ parentId: expectedParentId, updatedAt: new Date() })
          .where(eq(documents.id, row.id));
        row = { ...row, parentId: expectedParentId };
      }
    }
    if (row) byPath.set(seed.path, row.id);
  }

  const secondBrainId = byPath.get(SPACES_SECOND_BRAIN_RELATIVE);
  if (!secondBrainId) return;

  const knowledgeRows = await executor
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.workspaceId, workspaceId),
        eq(documents.type, "knowledge"),
        isNull(documents.deletedAt),
      ),
    );

  const seedPaths = new Set(SPACES_HIERARCHY_SEED.map((s) => s.path));
  for (const row of knowledgeRows) {
    if (seedPaths.has(row.path)) continue;
    if (SPACES_CATEGORY_ROOT_PATHS.has(row.path)) continue;

    const nextStorageKey = rewriteLegacyKnowledgeBaseStorageKey(row.storageKey);
    const patches: {
      parentId?: string;
      storageKey?: string;
      updatedAt: Date;
    } = { updatedAt: new Date() };
    let changed = false;

    // Root folders with a single path segment are Spaces categories
    // (seeded defaults + user-created). Do not tuck them under Second brain.
    const rootPath = (row.path ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const isCategoryRootFolder =
      row.kind === "folder" &&
      row.parentId == null &&
      Boolean(rootPath) &&
      !rootPath.includes("/");

    if (row.parentId == null && !isCategoryRootFolder) {
      patches.parentId = secondBrainId;
      changed = true;
    }
    if (nextStorageKey !== row.storageKey) {
      patches.storageKey = nextStorageKey;
      changed = true;
    }
    if (!changed) continue;

    await executor
      .update(documents)
      .set(patches)
      .where(eq(documents.id, row.id));
  }

  // Align paths with parent chain; move Portal under Support when misplaced.
  try {
    await healSpacesHierarchy(workspaceId, executor);
  } catch (error) {
    console.warn("[spaces] hierarchy heal failed", error);
  }
}

export async function getDocumentById(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
) {
  return getDocumentRow(workspaceId, id, executor);
}

export async function createDocument(
  workspaceId: string,
  input: CreateDocumentInput,
  id = newId(),
  executor: DbExecutor = db,
) {
  let projectKey: string | undefined;
  let projectType: string | undefined;

  if (input.type === "project") {
    const project = await getProjectById(
      workspaceId,
      input.projectId!,
      executor,
    );
    if (!project) {
      throw new Error("PROJECT_NOT_FOUND");
    }
    projectKey = project.key;
    projectType = project.type;
  }

  const existing = await findDocumentByPath(
    workspaceId,
    input.type,
    input.path,
    input.projectId ?? null,
    executor,
  );
  if (existing) {
    throw new Error("DOCUMENT_PATH_EXISTS");
  }

  const storageKey = buildStorageKey(
    input.type,
    input.path,
    projectKey,
    workspaceId,
  );
  if (input.type === "project" && projectKey) {
    try {
      await ensureProjectVaultFolders(projectKey, undefined, {
        projectType,
      });
    } catch {
      // Vault may be unset yet — document create still proceeds until putObject.
    }
  }
  const content = input.content ?? "";
  const contentType = contentTypeForDocumentPath(
    storageKey,
    input.contentType,
  );
  const markdownBody = isMarkdownDocumentPath(storageKey);

  let byteSize = 0;
  let checksum: string | null = null;
  let snippet: string | null = null;
  let contentEtag: string | null = null;
  let contentVersion = 1;

  if (content.length > 0 && markdownBody) {
    try {
      const stored = await putObject(storageKey, content, contentType);
      byteSize = stored.byteSize;
      contentEtag = stored.etag;
      checksum = checksumForContent(content);
      snippet = snippetForContent(content);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "Code" in error &&
        error.Code === "AccessDenied"
      ) {
        throw new Error("STORAGE_ACCESS_DENIED");
      }
      throw error;
    }
  }

  const journalDate =
    input.journalDate ??
    (input.type === "journal" ? new Date().toISOString().slice(0, 10) : null);
  // Journal titles are the calendar date — never free-form labels.
  const title = input.type === "journal" && journalDate ? journalDate : input.title;

  const [row] = await executor
    .insert(documents)
    .values({
      id,
      workspaceId,
      type: input.type,
      projectId: input.projectId ?? null,
      parentId: input.parentId ?? null,
      kind: input.kind ?? "document",
      icon: input.icon ?? null,
      sortOrder: input.sortOrder ?? 0,
      journalDate,
      path: input.path,
      title,
      storageKey,
      contentType,
      byteSize,
      checksum,
      snippet,
      contentVersion,
      contentEtag,
    })
    .returning();

  if (row && content.length > 0 && markdownBody) {
    try {
      const synced = await syncDocumentContentProperties({
        workspaceId,
        row,
        content,
        assignDocKey: true,
        executor,
      });
      if (synced.content !== content) {
        const rewritten = await putObject(
          storageKey,
          synced.content,
          contentType,
        );
        contentEtag = rewritten.etag ?? documentContentEtag(synced.content);
      }
      const [indexed] = await executor
        .update(documents)
        .set({
          docKey: synced.docKey,
          properties: synced.properties,
          frontMatterValid: true,
          checksum: synced.checksum,
          snippet: synced.snippet,
          contentEtag,
          updatedAt: new Date(),
        })
        .where(eq(documents.id, row.id))
        .returning();
      await upsertDocumentSearchIndex(
        {
          documentId: row.id,
          workspaceId,
          searchBody: synced.content,
          contentEtag: contentEtag ?? documentContentEtag(synced.content),
        },
        executor,
      );
      bumpAgentSearchCache(workspaceId);
      return indexed ?? row;
    } catch (error) {
      if (
        error instanceof DocumentPropertyError &&
        error.code === "INVALID_YAML"
      ) {
        await executor
          .update(documents)
          .set({ frontMatterValid: false, properties: {}, updatedAt: new Date() })
          .where(eq(documents.id, row.id));
        await upsertDocumentSearchIndex(
          {
            documentId: row.id,
            workspaceId,
            searchBody: content,
            contentEtag: contentEtag ?? documentContentEtag(content),
          },
          executor,
        );
      } else {
        throw error;
      }
    }
  }

  bumpAgentSearchCache(workspaceId);
  return row;
}

type UpdateDocumentServiceInput = UpdateDocumentInput & {
  /** Internal sync / properties path; not on the public PATCH schema. */
  projectId?: string | null;
};

export async function updateDocument(
  workspaceId: string,
  id: string,
  input: UpdateDocumentServiceInput,
  executor: DbExecutor = db,
  options: {
    /**
     * Replaying the other core's write: follow its path even when another
     * row here still holds it (that row's own change fixes it). A path move
     * only changes the column, never the stored file.
     */
    peerReplay?: boolean;
  } = {},
) {
  const existing = await getDocumentRow(workspaceId, id, executor);
  if (!existing) {
    return null;
  }

  if (input.path && input.path !== existing.path && !options.peerReplay) {
    const conflict = await findDocumentByPath(
      workspaceId,
      existing.type as DocumentType,
      input.path,
      existing.projectId,
      executor,
    );
    if (conflict) {
      throw new Error("DOCUMENT_PATH_EXISTS");
    }
  }

  const nextJournalDate =
    input.journalDate !== undefined ? input.journalDate : existing.journalDate;
  // Journal titles stay locked to the entry date (YYYY-MM-DD).
  const nextTitle =
    existing.type === "journal"
      ? (nextJournalDate ?? existing.title)
      : input.title;

  const trackedDurationTouched =
    input.trackedDurationSeconds !== undefined ||
    input.trackedMinutes !== undefined;
  let nextLastTrackedAt: Date | null | undefined = undefined;
  if (input.lastTrackedAt !== undefined) {
    nextLastTrackedAt =
      input.lastTrackedAt == null ? null : new Date(input.lastTrackedAt);
  } else if (trackedDurationTouched) {
    const nextSeconds =
      input.trackedDurationSeconds !== undefined
        ? input.trackedDurationSeconds
        : input.trackedMinutes != null
          ? input.trackedMinutes * 60
          : null;
    if (nextSeconds != null && nextSeconds > 0) {
      nextLastTrackedAt = new Date();
    }
  }

  const [updated] = await executor
    .update(documents)
    .set({
      title: nextTitle,
      path: input.path,
      parentId: input.parentId,
      icon: input.icon,
      sortOrder: input.sortOrder,
      journalDate: input.journalDate,
      publishStatus: input.publishStatus,
      publishSlug: input.publishSlug,
      seoTitle: input.seoTitle,
      seoDescription: input.seoDescription,
      audience: input.audience,
      contactIds: input.contactIds,
      placementFolderId: input.placementFolderId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      // Duration cache is recomputed from time_entries (apply below).
      ...(nextLastTrackedAt !== undefined
        ? { lastTrackedAt: nextLastTrackedAt }
        : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(documents.workspaceId, workspaceId), eq(documents.id, id)))
    .returning();

  let row = updated;
  if (row) {
    if (
      trackedDurationTouched &&
      input.trackedDurationSeconds !== undefined &&
      input.trackedDurationSeconds !==
        (existing.trackedDurationSeconds ?? null)
    ) {
      await timeEntryService.applyEntityTrackedDuration(
        workspaceId,
        {
          entityType: "document",
          entityId: id,
          nextDurationSeconds: input.trackedDurationSeconds ?? 0,
        },
        executor as unknown as timeEntryService.DbExecutor,
      );
      const refreshed = await executor
        .select()
        .from(documents)
        .where(
          and(eq(documents.workspaceId, workspaceId), eq(documents.id, id)),
        )
        .limit(1);
      if (refreshed[0]) row = refreshed[0];
    }
    bumpAgentSearchCache(workspaceId);
  }
  return row ?? null;
}

export async function deleteDocument(
  workspaceId: string,
  id: string,
  executor: DbExecutor = db,
) {
  const existing = await getDocumentRow(workspaceId, id, executor);
  if (!existing) {
    return null;
  }

  const [row] = await executor
    .update(documents)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(documents.workspaceId, workspaceId), eq(documents.id, id)))
    .returning();

  if (row) bumpAgentSearchCache(workspaceId);
  return row ?? null;
}

export async function getDocumentContent(workspaceId: string, id: string) {
  const row = await getDocumentRow(workspaceId, id);
  if (!row) {
    return null;
  }

  try {
    const object = await getObject(row.storageKey);
    const diskChecksum =
      object.byteSize > 0
        ? checksumForContent(
            isMarkdownContentType(row.contentType)
              ? object.body
              : object.bytes,
          )
        : null;

    if (
      diskContentNeedsMetadataHeal({
        rowByteSize: row.byteSize ?? 0,
        rowChecksum: row.checksum ?? null,
        diskByteSize: object.byteSize,
        diskChecksum,
      })
    ) {
      await syncDocumentMetadataFromStorageKey(workspaceId, row.storageKey);
      const refreshed = await getDocumentRow(workspaceId, id);
      return {
        row: refreshed ?? row,
        content: object.body,
      };
    }

    return {
      row,
      content: object.body,
    };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "STORAGE_OBJECT_NOT_FOUND"
    ) {
      // Metadata may still say empty for a brand-new doc with no file yet.
      if ((row.byteSize ?? 0) === 0) {
        return {
          row,
          content: "",
        };
      }
      throw error;
    }
    throw error;
  }
}

export async function getDocumentBinaryContent(
  workspaceId: string,
  id: string,
): Promise<{
  row: NonNullable<Awaited<ReturnType<typeof getDocumentRow>>>;
  bytes: Uint8Array;
  contentType: string;
} | null> {
  const row = await getDocumentRow(workspaceId, id);
  if (!row) return null;

  try {
    const object = await getObject(row.storageKey);
    const contentType =
      row.contentType?.trim() ||
      object.contentType ||
      contentTypeForDocumentPath(row.storageKey);
    return { row, bytes: object.bytes, contentType };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "STORAGE_OBJECT_NOT_FOUND"
    ) {
      if ((row.byteSize ?? 0) === 0) {
        return {
          row,
          bytes: new Uint8Array(),
          contentType:
            row.contentType?.trim() ||
            contentTypeForDocumentPath(row.storageKey),
        };
      }
      throw error;
    }
    throw error;
  }
}

export async function getDocumentBinaryFile(workspaceId: string, id: string) {
  const row = await getDocumentRow(workspaceId, id);
  if (!row) return null;
  try {
    const file = await getObjectFile(row.storageKey);
    return {
      row,
      absolute: file.absolute as string | null,
      byteSize: file.byteSize,
      contentType:
        row.contentType?.trim() ||
        file.contentType ||
        contentTypeForDocumentPath(row.storageKey),
    };
  } catch (error) {
    if (error instanceof Error && error.message === "STORAGE_OBJECT_NOT_FOUND") {
      if ((row.byteSize ?? 0) === 0) {
        return {
          row,
          absolute: null as string | null,
          byteSize: 0,
          contentType:
            row.contentType?.trim() ||
            contentTypeForDocumentPath(row.storageKey),
        };
      }
    }
    throw error;
  }
}

export async function getDocumentBinaryStream(
  workspaceId: string,
  id: string,
  options?: { range?: string | null },
) {
  const row = await getDocumentRow(workspaceId, id);
  if (!row) return null;
  try {
    const opened = await getObjectStream(row.storageKey, options);
    return {
      row,
      stream: opened.stream as ReadableStream<Uint8Array> | null,
      statusCode: opened.statusCode,
      contentLength: opened.contentLength,
      contentRange: opened.contentRange,
      acceptRanges: opened.acceptRanges,
      contentType:
        row.contentType?.trim() ||
        opened.contentType ||
        contentTypeForDocumentPath(row.storageKey),
    };
  } catch (error) {
    if (error instanceof Error && error.message === "STORAGE_OBJECT_NOT_FOUND") {
      if ((row.byteSize ?? 0) === 0) {
        return {
          row,
          stream: null as ReadableStream<Uint8Array> | null,
          statusCode: 200 as const,
          contentLength: 0,
          contentRange: null as string | null,
          acceptRanges: "bytes" as const,
          contentType:
            row.contentType?.trim() ||
            contentTypeForDocumentPath(row.storageKey),
        };
      }
    }
    throw error;
  }
}

export async function putDocumentBinaryContent(
  workspaceId: string,
  id: string,
  input: {
    bytes: Uint8Array;
    contentType?: string | null;
  },
): Promise<NonNullable<Awaited<ReturnType<typeof getDocumentRow>>> | null> {
  return writeDocumentBinaryContent(workspaceId, id, input);
}

export async function putDocumentBinaryStream(
  workspaceId: string,
  id: string,
  input: {
    stream: FileInputStream;
    contentType?: string | null;
  },
): Promise<NonNullable<Awaited<ReturnType<typeof getDocumentRow>>> | null> {
  return writeDocumentBinaryContent(workspaceId, id, input);
}

async function writeDocumentBinaryContent(
  workspaceId: string,
  id: string,
  input: (
    | { bytes: Uint8Array; stream?: never }
    | { stream: FileInputStream; bytes?: never }
  ) & { contentType?: string | null },
): Promise<NonNullable<Awaited<ReturnType<typeof getDocumentRow>>> | null> {
  const existing = await getDocumentRow(workspaceId, id);
  if (!existing) return null;
  if (existing.kind === "folder") {
    throw new Error("FOLDER_HAS_NO_CONTENT");
  }

  const contentType = contentTypeForDocumentPath(
    existing.storageKey,
    input.contentType ?? existing.contentType,
  );
  if (isMarkdownDocumentPath(existing.storageKey)) {
    throw new Error("USE_MARKDOWN_CONTENT_ENDPOINT");
  }

  let stored: { etag: string | null; byteSize: number };
  let checksum: string;
  if ("stream" in input && input.stream !== undefined) {
    const streamed = await putObjectStream(
      existing.storageKey,
      input.stream,
      contentType,
      MAX_DOCUMENT_FILE_BYTES,
    );
    stored = streamed;
    checksum = streamed.checksum;
  } else {
    const bytes = input.bytes ?? new Uint8Array();
    stored = await putObject(existing.storageKey, bytes, contentType);
    checksum = checksumForContent(bytes);
  }
  const snippet = snippetForBinaryDocument({
    path: existing.path,
    title: existing.title,
    byteSize: stored.byteSize,
  });
  const contentVersion = (existing.contentVersion ?? 0) + 1;

  const [row] = await db
    .update(documents)
    .set({
      contentType,
      byteSize: stored.byteSize,
      checksum,
      snippet,
      contentEtag: stored.etag,
      contentVersion,
      frontMatterValid: false,
      properties: {},
      updatedAt: new Date(),
    })
    .where(and(eq(documents.workspaceId, workspaceId), eq(documents.id, id)))
    .returning();

  if (row) {
    bumpAgentSearchCache(workspaceId);
    try {
      await recordDocumentContentSyncEvent({
        workspaceId,
        documentId: row.id,
        mutationId: `rest:document-binary:${row.id}:${row.contentVersion}`,
        payload: {
          id: row.id,
          type: row.type,
          project_id: row.projectId,
          path: row.path,
          title: row.title,
          storage_key: row.storageKey,
          content_type: row.contentType,
          byte_size: row.byteSize,
          checksum: row.checksum,
          snippet: row.snippet,
          content_version: row.contentVersion,
          content_etag: row.contentEtag,
          updated_at: row.updatedAt.toISOString(),
        },
      });
    } catch {
      /* sync event best-effort */
    }
  }
  return row ?? null;
}

export async function getOrCreateJournalDocument(
  workspaceId: string,
  journalDate: string,
) {
  const existing = await getJournalDocument(workspaceId, journalDate);
  if (existing) return existing;
  return createDocument(workspaceId, {
    type: "journal",
    path: `${journalDate}.md`,
    title: journalDate,
    journalDate,
  });
}

export async function getJournalDocument(
  workspaceId: string,
  journalDate: string,
) {
  const [existing] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.workspaceId, workspaceId),
        eq(documents.type, "journal"),
        eq(documents.journalDate, journalDate),
        isNull(documents.deletedAt),
      ),
    )
    .limit(1);
  return existing ?? null;
}

export async function moveDocument(
  workspaceId: string,
  id: string,
  parentId: string | null,
) {
  return moveDocumentWithPathRewrite(workspaceId, id, parentId);
}

export async function reorderDocuments(workspaceId: string, orderedIds: string[]) {
  return db.transaction(async (tx) => {
    const owned = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.workspaceId, workspaceId),
          inArray(documents.id, orderedIds),
          isNull(documents.deletedAt),
        ),
      );
    if (owned.length !== new Set(orderedIds).size) throw new Error("DOCUMENT_NOT_FOUND");
    const rows = [];
    for (const [sortOrder, id] of orderedIds.entries()) {
      const [row] = await tx
        .update(documents)
        .set({ sortOrder, updatedAt: new Date() })
        .where(and(eq(documents.workspaceId, workspaceId), eq(documents.id, id)))
        .returning();
      if (row) rows.push(row);
    }
    return rows;
  });
}

export async function patchDocumentContentMetadataFromSyncPayload(
  workspaceId: string,
  id: string,
  payload: Record<string, unknown>,
  executor: DbExecutor = db,
) {
  const byteSize = payload.byte_size ?? payload.byteSize;
  const contentVersion = payload.content_version ?? payload.contentVersion;
  if (byteSize === undefined && contentVersion === undefined) {
    return null;
  }

  const existing = await getDocumentRow(workspaceId, id, executor);
  if (!existing) {
    return null;
  }

  const nextByteSize =
    byteSize === undefined || byteSize === null
      ? existing.byteSize
      : Number(byteSize);
  if (
    Number.isFinite(nextByteSize) &&
    nextByteSize === 0 &&
    (existing.byteSize ?? 0) > 0
  ) {
    return existing;
  }

  const parsedContentVersion =
    contentVersion === undefined || contentVersion === null
      ? existing.contentVersion
      : Number(contentVersion);
  // Never rewind content_version from a stale PowerSync PUT/PATCH after a
  // newer REST body save — that desync is what surfaces as
  // CONTENT_VERSION_CONFLICT on the next editor save.
  const nextContentVersion = Number.isFinite(parsedContentVersion)
    ? Math.max(existing.contentVersion, parsedContentVersion)
    : existing.contentVersion;
  const checksum =
    payload.checksum === undefined
      ? existing.checksum
      : (payload.checksum as string | null);
  const snippet =
    payload.snippet === undefined
      ? existing.snippet
      : (payload.snippet as string | null);
  const contentEtag =
    payload.content_etag === undefined && payload.contentEtag === undefined
      ? existing.contentEtag
      : ((payload.content_etag ?? payload.contentEtag) as string | null);
  const updatedAtRaw = payload.updated_at ?? payload.updatedAt;
  const updatedAt =
    updatedAtRaw != null ? new Date(String(updatedAtRaw)) : new Date();

  const docKey =
    payload.doc_key === undefined && payload.docKey === undefined
      ? undefined
      : ((payload.doc_key ?? payload.docKey) as string | null);
  const properties =
    payload.properties === undefined
      ? undefined
      : (payload.properties as Record<string, unknown> | null);
  const frontMatterValidRaw =
    payload.front_matter_valid ?? payload.frontMatterValid;
  const frontMatterValid =
    frontMatterValidRaw === undefined
      ? undefined
      : Boolean(frontMatterValidRaw);

  const [row] = await executor
    .update(documents)
    .set({
      byteSize: Number.isFinite(nextByteSize) ? nextByteSize : existing.byteSize,
      contentVersion: nextContentVersion,
      checksum,
      snippet,
      contentEtag,
      ...(docKey !== undefined ? { docKey } : {}),
      ...(properties !== undefined ? { properties } : {}),
      ...(frontMatterValid !== undefined ? { frontMatterValid } : {}),
      updatedAt,
    })
    .where(and(eq(documents.workspaceId, workspaceId), eq(documents.id, id)))
    .returning();

  return row ?? null;
}

/**
 * Mirror Tier-D bytes on local vault after cloud leader accepted content.
 * Uses the same row lock as updateDocumentContent so a concurrent save cannot
 * interleave putObject calls.
 */
export async function hydrateLocalDocumentVaultContent(
  workspaceId: string,
  id: string,
  content: string,
): Promise<void> {
  if (!content.length) return;
  await withDocumentContentRowLock(workspaceId, id, async (locked, tx) => {
    if (!locked.storageKey) return;
    const stored = await withDocumentContentSaveTimeout(
      putObject(locked.storageKey, content),
      DOCUMENT_CONTENT_SAVE_TIMEOUT_MS,
    );
    await upsertDocumentSearchIndex(
      {
        documentId: locked.id,
        workspaceId,
        searchBody: content,
        contentEtag: stored.etag ?? documentContentEtag(content),
      },
      tx,
    );
  });
}

export async function updateDocumentContent(
  workspaceId: string,
  id: string,
  input: UpdateDocumentContentInput,
  options?: {
    mutationId?: string;
    deviceId?: string;
    /** Optional actor stamped on the document_versions row (OS-204). */
    versionActor?: {
      kind?: "user" | "agent" | "system";
      userId?: string | null;
      contactId?: string | null;
      name?: string | null;
    } | null;
  },
) {
  let existing = await getDocumentRow(workspaceId, id);
  if (!existing) {
    return null;
  }
  if (
    existing.storageKey &&
    !isMarkdownDocumentPath(existing.storageKey) &&
    !isMarkdownContentType(existing.contentType)
  ) {
    throw new Error("USE_BINARY_CONTENT_ENDPOINT");
  }

  // Heal vault-side drift before ifMatch so a stale desktop cache cannot
  // overwrite a newer .md with a matching outdated content_version.
  if (existing.storageKey) {
    await syncDocumentMetadataFromStorageKey(workspaceId, existing.storageKey);
    const healed = await getDocumentRow(workspaceId, id);
    if (!healed) {
      return null;
    }
    existing = healed;
  }

  try {
    let contentForWrite = input.content;
    let propertyPatch:
      | {
          properties: Record<string, unknown>;
          docKey: string | null;
          frontMatterValid: boolean;
          checksum: string;
          snippet: string;
        }
      | undefined;

    const cas = await compareAndSwapDocumentContent(
      {
        // Bytes come from contentForWrite (set under the lock after property sync).
        get content() {
          return contentForWrite;
        },
        ifMatchVersion: input.ifMatchVersion,
      },
      {
        // Close over contentForWrite so put/hash always use the post-sync body
        // (plain `input.content` strings must not win over the getter).
        putObject: (key, _content) => putObject(key, contentForWrite),
        checksumForContent: (_content) => checksumForContent(contentForWrite),
        snippetForContent: (_content) =>
          snippetForContent(bodyForSnippet(contentForWrite)),
        beforePutObject: awaitDocumentContentSaveTestGate,
        withLockedRow: async (fn) =>
          withDocumentContentRowLock(workspaceId, id, async (locked, tx) => {
            const observedVersion = locked.contentVersion;
            try {
              const synced = await syncDocumentContentProperties({
                workspaceId,
                row: locked,
                content: input.content,
                assignDocKey: true,
                executor: tx,
              });
              contentForWrite = synced.content;
              propertyPatch = {
                properties: synced.properties,
                docKey: synced.docKey,
                frontMatterValid: true,
                checksum: synced.checksum,
                snippet: synced.snippet,
              };
            } catch (error) {
              if (error instanceof DocumentPropertyError) {
                if (error.code === "INVALID_YAML") {
                  throw new Error("INVALID_YAML");
                }
                if (
                  error.code === "INVALID_PROPERTY" ||
                  error.code === "REFERENCE_NOT_FOUND"
                ) {
                  throw new Error("INVALID_PROPERTY");
                }
              }
              throw error;
            }
            return fn({
              existing: {
                contentVersion: observedVersion,
                storageKey: locked.storageKey,
                byteSize: locked.byteSize,
              },
              writeMeta: async (meta) => {
                const [updated] = await tx
                  .update(documents)
                  .set({
                    byteSize: meta.byteSize,
                    // meta.checksum is hashed from contentForWrite (same bytes put).
                    checksum: meta.checksum,
                    snippet: propertyPatch?.snippet ?? meta.snippet,
                    contentVersion: observedVersion + 1,
                    contentEtag: meta.contentEtag,
                    docKey: propertyPatch?.docKey ?? locked.docKey,
                    properties: propertyPatch?.properties ?? locked.properties,
                    frontMatterValid:
                      propertyPatch?.frontMatterValid ?? locked.frontMatterValid,
                    updatedAt: new Date(),
                  })
                  .where(
                    and(
                      eq(documents.workspaceId, workspaceId),
                      eq(documents.id, id),
                      eq(documents.contentVersion, observedVersion),
                    ),
                  )
                  .returning();
                if (!updated) {
                  return null;
                }
                await upsertDocumentSearchIndex(
                  {
                    documentId: id,
                    workspaceId,
                    searchBody: contentForWrite,
                    contentEtag:
                      meta.contentEtag ?? documentContentEtag(contentForWrite),
                  },
                  tx,
                );
                // OS-204: store full text for this content_version (upsert on coalesce/retry).
                await upsertDocumentVersion(
                  {
                    workspaceId,
                    documentId: id,
                    contentVersion: updated.contentVersion,
                    content: contentForWrite,
                    actor: options?.versionActor,
                  },
                  tx,
                );
                return {
                  contentVersion: updated.contentVersion,
                  byteSize: updated.byteSize,
                  checksum: updated.checksum ?? meta.checksum,
                  snippet: updated.snippet ?? meta.snippet,
                  contentEtag: updated.contentEtag,
                };
              },
            });
          }),
      },
    );

    if (!cas) {
      return null;
    }

    const updated = await getDocumentRow(workspaceId, id);
    if (!updated) {
      return null;
    }

    await recordDocumentContentSyncEvent({
      workspaceId,
      documentId: updated.id,
      mutationId:
        options?.mutationId ??
        `rest:document-content:${updated.id}:${updated.contentVersion}`,
      deviceId: options?.deviceId,
      payload: {
        id: updated.id,
        type: updated.type,
        project_id: updated.projectId,
        path: updated.path,
        title: updated.title,
        storage_key: updated.storageKey,
        byte_size: updated.byteSize,
        checksum: updated.checksum,
        snippet: updated.snippet,
        content_version: updated.contentVersion,
        content_etag: updated.contentEtag,
        updated_at: updated.updatedAt.toISOString(),
      },
    });

    bumpAgentSearchCache(workspaceId);
    return updated;
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_YAML") {
      throw new Error("INVALID_YAML");
    }
    if (error instanceof Error && error.message === "INVALID_PROPERTY") {
      throw new Error("INVALID_PROPERTY");
    }
    if (
      error &&
      typeof error === "object" &&
      "Code" in error &&
      error.Code === "AccessDenied"
    ) {
      throw new Error("STORAGE_ACCESS_DENIED");
    }
    throw error;
  }
}

export async function searchDocuments(input: {
  workspaceId: string;
  q: string;
  type?: DocumentType;
  projectId?: string;
  limit?: number;
}) {
  const pattern = `%${input.q}%`;
  const tsQuery = documentsPlainQuerySql(input.q);
  // FTS (GIN on search_tsv) + title/path/snippet ILIKE only — no properties::text.
  const conditions = [
    eq(documents.workspaceId, input.workspaceId),
    isNull(documents.deletedAt),
    or(
      sql`EXISTS (
        SELECT 1 FROM document_search_index dsi
        WHERE dsi.document_id = ${documents.id}
          AND dsi.search_tsv @@ ${tsQuery}
      )`,
      ilike(documents.title, pattern),
      ilike(documents.path, pattern),
      ilike(documents.snippet, pattern),
    )!,
  ];

  if (input.type) {
    conditions.push(eq(documents.type, input.type));
  }

  if (input.projectId) {
    conditions.push(eq(documents.projectId, input.projectId));
  }

  return db
    .select()
    .from(documents)
    .where(and(...conditions))
    .orderBy(desc(documents.updatedAt))
    .limit(input.limit ?? 20);
}

export async function purgeDocumentObject(workspaceId: string, id: string) {
  const row = await getDocumentRow(workspaceId, id);
  if (!row || row.byteSize === 0) {
    return;
  }

  await deleteObject(row.storageKey);
}

async function taskDisplayKey(
  workspaceId: string,
  taskId: string,
  executor: DbExecutor = db,
): Promise<string | null> {
  const [row] = await executor
    .select({
      number: tasks.number,
      projectKey: projects.key,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        eq(tasks.id, taskId),
        isNull(tasks.deletedAt),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1);
  if (!row?.projectKey) return null;
  return `${row.projectKey}-${row.number}`;
}

/**
 * Documents whose properties index `linkedTasks` lists this task's display key.
 * Returns null when the task does not exist (caller should 404).
 */
export async function listDocumentsForTask(
  workspaceId: string,
  taskId: string,
  executor: DbExecutor = db,
) {
  const [task] = await executor
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        eq(tasks.id, taskId),
        isNull(tasks.deletedAt),
      ),
    )
    .limit(1);
  if (!task) return null;

  const displayKey = await taskDisplayKey(workspaceId, taskId, executor);
  if (!displayKey) {
    return [];
  }

  return executor
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.workspaceId, workspaceId),
        isNull(documents.deletedAt),
        eq(documents.kind, "document"),
        // Array containment only — scalar `->>'linkedTasks' =` blocks GIN use.
        sql`${documents.properties}->'linkedTasks' @> ${JSON.stringify([displayKey])}::jsonb`,
      ),
    )
    .orderBy(desc(documents.updatedAt));
}

export async function getDocumentSection(
  workspaceId: string,
  id: string,
  heading: string,
) {
  const result = await getDocumentContent(workspaceId, id);
  if (!result) return null;
  try {
    const { section, text } = readDocumentSection(result.content, heading);
    return {
      row: result.row,
      heading: section.heading,
      headingPath: section.path,
      slug: section.slug,
      text,
      contentVersion: result.row.contentVersion,
    };
  } catch (error) {
    if (error instanceof DocumentSectionError) throw error;
    throw error;
  }
}

export async function updateDocumentSection(
  workspaceId: string,
  id: string,
  input: {
    heading: string;
    body: string;
    ifMatchVersion?: number;
  },
  options?: { mutationId?: string; deviceId?: string },
) {
  const existing = await getDocumentContent(workspaceId, id);
  if (!existing) return null;

  let nextContent: string;
  try {
    nextContent = replaceDocumentSectionBody(
      existing.content,
      input.heading,
      input.body,
    ).content;
  } catch (error) {
    if (error instanceof DocumentSectionError) throw error;
    throw error;
  }

  const row = await updateDocumentContent(
    workspaceId,
    id,
    {
      content: nextContent,
      ifMatchVersion: resolveSectionIfMatchVersion(
        input.ifMatchVersion,
        existing.row.contentVersion,
      ),
    },
    options,
  );
  if (!row) return null;

  const { section, text } = readDocumentSection(nextContent, input.heading);
  return {
    row,
    content: nextContent,
    heading: section.heading,
    headingPath: section.path,
    slug: section.slug,
    text,
  };
}

export type RetrieveDocumentsTiming = {
  /** Wall time for the candidate SQL (FTS + ILIKE pre-filter + order). */
  candidateQueryMs: number;
  /** Wall time for concurrent body loads (indexed corpus, else vault/R2). */
  bodyFetchMs: number;
  /** Wall time for lexical section parse + score + budget trim. */
  rankingMs: number;
  /** End-to-end retrieve wall time. */
  totalMs: number;
  /** Candidates whose body came from document_search_index (no storage read). */
  indexedBodies: number;
};

export async function retrieveDocuments(input: {
  workspaceId: string;
  q: string;
  propertyType?: string[];
  audience?: string[];
  status?: string[];
  /** Project key from the properties index (front matter `project`). */
  project?: string[];
  budget?: number;
  limit?: number;
  /** Cap how many candidate documents are loaded from storage. */
  candidateLimit?: number;
}): Promise<{
  results: RetrievalHit[];
  budget: number;
  truncated: boolean;
  skipped: number;
  timing: RetrieveDocumentsTiming;
}> {
  const started = Date.now();
  const pattern = `%${input.q}%`;
  const tsQuery = documentsPlainQuerySql(input.q);
  const conditions = [
    eq(documents.workspaceId, input.workspaceId),
    isNull(documents.deletedAt),
    eq(documents.kind, "document"),
    // FTS (body) + title/path/snippet ILIKE. No properties::text ILIKE — that
    // cast defeats indexes and dominated retrieve cost (OS-162 / audit #7).
    or(
      sql`EXISTS (
        SELECT 1 FROM document_search_index dsi
        WHERE dsi.document_id = ${documents.id}
          AND dsi.search_tsv @@ ${tsQuery}
      )`,
      ilike(documents.title, pattern),
      ilike(documents.path, pattern),
      ilike(documents.snippet, pattern),
    )!,
  ];
  if (input.propertyType?.length) {
    conditions.push(propertyScalarIn("type", input.propertyType));
  }
  if (input.audience?.length) {
    conditions.push(propertyScalarIn("audience", input.audience));
  }
  if (input.status?.length) {
    conditions.push(propertyScalarIn("status", input.status));
  }
  if (input.project?.length) {
    conditions.push(propertyScalarIn("project", input.project));
  }

  const candidateLimit = input.candidateLimit ?? DOCUMENT_RETRIEVAL_DEFAULT_CANDIDATE_LIMIT;
  const queryStarted = Date.now();
  const rows = await db
    .select({
      id: documents.id,
      docKey: documents.docKey,
      title: documents.title,
      storageKey: documents.storageKey,
      contentEtag: documents.contentEtag,
      indexedBody: documentSearchIndex.searchBody,
      indexedContentEtag: documentSearchIndex.contentEtag,
    })
    .from(documents)
    .leftJoin(
      documentSearchIndex,
      eq(documentSearchIndex.documentId, documents.id),
    )
    .where(and(...conditions))
    .orderBy(
      // Prefer title/path/snippet hits, then FTS rank, then recency.
      sql`(CASE
        WHEN ${documents.title} ILIKE ${pattern} THEN 3
        WHEN ${documents.path} ILIKE ${pattern} THEN 2
        WHEN coalesce(${documents.snippet}, '') ILIKE ${pattern} THEN 1
        ELSE 0
      END) DESC`,
      sql`ts_rank_cd(coalesce(document_search_index.search_tsv, ''::tsvector), ${tsQuery}) DESC`,
      desc(documents.updatedAt),
    )
    .limit(candidateLimit);
  const candidateQueryMs = Date.now() - queryStarted;

  const indexedBodies = rows.filter((row) =>
    indexedBodyIsFresh(row.indexedBody, row.indexedContentEtag, row.contentEtag),
  ).length;

  const bodyStarted = Date.now();
  const { candidates, skipped } = await loadRetrievalCandidateBodies(rows, {
    // Trust vault when content_etag matches — skips per-candidate R2 HEAD
    // (the main cloud retrieve cost). Missing local still falls through to R2.
    getObject: (row) =>
      getObject(row.storageKey, null, {
        expectedEtag: row.contentEtag,
        // No etag in metadata: still prefer local for retrieve batches.
        skipRemoteRefresh: !row.contentEtag,
      }),
    concurrency: DOCUMENT_RETRIEVAL_BODY_CONCURRENCY,
    onSkip: (row) => {
      appendOpsLog(
        "warn",
        "documents retrieve skipped missing object",
        row.id,
      );
    },
  });
  const bodyFetchMs = Date.now() - bodyStarted;

  const rankStarted = Date.now();
  const ranked = retrieveDocumentSections({
    query: input.q,
    candidates,
    budget: clampRetrievalBudget(input.budget),
    limit: input.limit,
  });
  const rankingMs = Date.now() - rankStarted;

  const totalMs = Date.now() - started;
  const timing: RetrieveDocumentsTiming = {
    candidateQueryMs,
    bodyFetchMs,
    rankingMs,
    totalMs,
    indexedBodies,
  };
  if (totalMs > DOCUMENT_RETRIEVAL_SLOW_MS || process.env.DOCUMENT_RETRIEVAL_LOG_EVERY === "1") {
    appendOpsLog(
      totalMs > DOCUMENT_RETRIEVAL_SLOW_MS ? "warn" : "info",
      "documents retrieve timing",
      `qLen=${input.q.length} candidates=${rows.length} indexed=${indexedBodies} loaded=${candidates.length} skipped=${skipped} hits=${ranked.results.length} query=${candidateQueryMs}ms bodies=${bodyFetchMs}ms rank=${rankingMs}ms total=${totalMs}ms`,
    );
  }

  return { ...ranked, skipped, timing };
}

export { DocumentSectionError };
