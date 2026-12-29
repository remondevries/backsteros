/**
 * Merged search routes (OS-73 / OS-76).
 *
 * Canonical path: `GET /api/v1/search` (agent document/task search + pagination).
 * Batch: `POST /api/v1/search/batch` — parallel search + document retrieve.
 * Alias: `GET /api/v1/global-search` → same handler, multi-entity palette profile.
 * Task hits share key/status/projectId; palette task rows come from `searchTasks`.
 *
 * `include=task`: document hits only on the first page; `cursor` paginates tasks.
 */
import type { Context, Hono } from "hono";

import {
  searchBatchRequestSchema,
  type SearchBatchQueryItem,
  type SearchBatchResponse,
} from "@backsteros/contracts";

import { requireScope } from "../middleware/auth.js";
import {
  ListQueryError,
  collectQueryParams,
  parseGlobalSearchQuery,
  parseSearchQuery,
  parseTaskSearchStatuses,
} from "../lib/list-query.js";
import { TASK_LIST_DEFAULT_EXCLUSION_HINT } from "../lib/task-filters.js";
import {
  parseExactMultiQueryValues,
  parseMultiQueryValues,
} from "../lib/document-property-filters.js";
import * as circleService from "../services/crm-domain.js";
import {
  runAgentRetrieve,
  runAgentSearch,
} from "../services/agent-search.js";
import { searchFirmChatMessages } from "../services/firm-chat.js";
import { requestedChatEnvironment } from "../lib/chat-environment.js";
import {
  forbidden,
  getAuth,
  listQueryErrorBody,
  unauthorized,
} from "./route-helpers.js";

/** Cap concurrent batch item work (each item may run multiple DB queries). */
const SEARCH_BATCH_CONCURRENCY = 4;

export type SearchProfile = "agent" | "palette";

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (true) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        results[index] = await fn(items[index]!, index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export type MergedSearchDeps = {
  readonly globalSearch?: typeof circleService.globalSearch;
  readonly runAgentSearch?: typeof runAgentSearch;
};

/**
 * Single search implementation for agent + palette profiles.
 * `/api/v1/global-search` is a thin alias that forces `profile: "palette"`.
 */
export async function handleMergedSearch(
  c: Context,
  profile: SearchProfile,
  deps: MergedSearchDeps = {},
) {
  const auth = getAuth(c);
  if (!requireScope("search:query")(auth)) {
    return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
  }

  const raw = collectQueryParams(new URL(c.req.url));
  const globalSearch = deps.globalSearch ?? circleService.globalSearch;
  const agentSearch = deps.runAgentSearch ?? runAgentSearch;

  if (profile === "palette") {
    let parsed;
    try {
      parsed = parseGlobalSearchQuery(raw);
    } catch (error) {
      if (error instanceof ListQueryError) {
        return c.json(listQueryErrorBody(error), 400);
      }
      throw error;
    }
    if (parsed.limitClamped) {
      c.header(
        "X-BacksterOS-Hint",
        "limit clamped to 100 (maximum for global-search).",
      );
    }
    return c.json({
      results: await globalSearch(
        auth.workspaceId,
        parsed.q,
        parsed.limit,
        {
          mode: parsed.mode,
          contextKind: parsed.contextKind,
          projectId: parsed.projectId,
          projectSection: parsed.projectSection,
          contactId: parsed.contactId,
          contactSection: parsed.contactSection,
          organizationId: parsed.organizationId,
          organizationSection: parsed.organizationSection,
        },
      ),
    });
  }

  let parsed;
  try {
    parsed = parseSearchQuery(raw);
  } catch (error) {
    if (error instanceof ListQueryError) {
      return c.json(listQueryErrorBody(error), 400);
    }
    throw error;
  }

  if (parsed.type === "chat") {
    try {
      const payload = await searchFirmChatMessages(auth.workspaceId, {
        q: parsed.q,
        environment: requestedChatEnvironment(c) === "dev" ? "dev" : "production",
        projectId: parsed.projectId,
        limit: parsed.limit,
        cursor: parsed.cursor,
      });
      return c.json({
        results: payload.results.map((hit) => ({
          id: hit.id,
          type: "chat" as const,
          threadId: hit.threadId,
          projectId: hit.projectId,
          scope: hit.scope,
          speakerKind: hit.speakerKind,
          source: hit.source,
          title: hit.title,
          snippet: hit.snippet,
          updatedAt: hit.updatedAt,
        })),
        nextCursor: payload.nextCursor,
      });
    } catch (error) {
      if (error instanceof ListQueryError) {
        return c.json(listQueryErrorBody(error), 400);
      }
      throw error;
    }
  }

  try {
    const payload = await agentSearch({
      workspaceId: auth.workspaceId,
      q: parsed.q,
      type: parsed.type,
      projectId: parsed.projectId,
      statuses: parsed.statuses.length ? parsed.statuses : undefined,
      limit: parsed.limit,
      cursor: parsed.cursor,
      includeTasks: parsed.includeTasks,
    });
    if (payload.appliedDefaults) {
      c.header("X-BacksterOS-Hint", TASK_LIST_DEFAULT_EXCLUSION_HINT);
    }
    return c.json(payload);
  } catch (error) {
    if (error instanceof ListQueryError) {
      return c.json(listQueryErrorBody(error), 400);
    }
    throw error;
  }
}

async function runBatchItem(
  workspaceId: string,
  item: SearchBatchQueryItem,
): Promise<SearchBatchResponse["results"][number]> {
  try {
    if (item.kind === "retrieve") {
      const payload = await runAgentRetrieve({
        workspaceId,
        q: item.q,
        propertyType: parseMultiQueryValues(item.type),
        audience: parseMultiQueryValues(item.audience),
        status: parseMultiQueryValues(item.status),
        project: parseExactMultiQueryValues(item.project),
        budget: item.budget,
        limit: item.limit,
      });
      return {
        id: item.id,
        kind: "retrieve",
        results: payload.results,
        budget: payload.budget,
        truncated: payload.truncated,
        skipped: payload.skipped,
      };
    }

    const typeRaw = item.type;
    const type =
      typeRaw === "tasks"
        ? "task"
        : typeRaw === "task" ||
            typeRaw === "project" ||
            typeRaw === "knowledge" ||
            typeRaw === "journal" ||
            typeRaw === "chat"
          ? typeRaw
          : undefined;
    const includeTasks =
      item.include === "task" || item.include === "tasks"
        ? true
        : undefined;
    if (includeTasks && type === "task") {
      return {
        id: item.id,
        kind: "search",
        error: "include is only valid for document search",
        field: "include",
      };
    }

    const statuses = parseTaskSearchStatuses(item.status);
    if (type === "chat") {
      const payload = await searchFirmChatMessages(workspaceId, {
        q: item.q,
        projectId: item.projectId,
        limit: item.limit,
        cursor: item.cursor,
      });
      return {
        id: item.id,
        kind: "search",
        results: payload.results.map((hit) => ({
          id: hit.id,
          type: "chat" as const,
          threadId: hit.threadId,
          projectId: hit.projectId,
          scope: hit.scope,
          speakerKind: hit.speakerKind,
          source: hit.source,
          title: hit.title,
          snippet: hit.snippet,
          updatedAt: hit.updatedAt,
        })),
        nextCursor: payload.nextCursor,
      };
    }
    const payload = await runAgentSearch({
      workspaceId,
      q: item.q,
      type,
      projectId: item.projectId,
      statuses: statuses.length ? statuses : undefined,
      limit: item.limit,
      cursor: item.cursor,
      includeTasks,
    });
    return {
      id: item.id,
      kind: "search",
      results: payload.results,
      nextCursor: payload.nextCursor ?? null,
      ...(payload.appliedDefaults
        ? { appliedDefaults: payload.appliedDefaults }
        : {}),
    };
  } catch (error) {
    if (error instanceof ListQueryError) {
      return {
        id: item.id,
        kind: item.kind,
        error: error.message,
        field: error.field,
      };
    }
    const message =
      error instanceof Error ? error.message : "Unexpected batch item error";
    return {
      id: item.id,
      kind: item.kind,
      error: message,
    };
  }
}

async function handleSearchBatch(c: Context) {
  const auth = getAuth(c);
  if (!requireScope("search:query")(auth)) {
    return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json(
      {
        error: "Invalid JSON body",
        code: "bad_request" as const,
        field: "body",
      },
      400,
    );
  }

  const parsed = searchBatchRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        error: "Invalid request body",
        code: "bad_request" as const,
        field: parsed.error.issues[0]?.path.join(".") || "body",
      },
      400,
    );
  }
  const body = parsed.data;
  const needsDocumentsRead = body.queries.some((q) => q.kind === "retrieve");
  if (needsDocumentsRead && !requireScope("documents:read")(auth)) {
    return c.json(forbidden(), 403);
  }

  // Per-item errors are returned in the body; never fail the whole batch with 500.
  const results = await mapPool(
    body.queries,
    SEARCH_BATCH_CONCURRENCY,
    (item) => runBatchItem(auth.workspaceId, item),
  );
  return c.json({ results } satisfies SearchBatchResponse);
}

export function registerSearchRoutes(app: Hono, deps: MergedSearchDeps = {}) {
  app.get("/api/v1/search", (c) => handleMergedSearch(c, "agent", deps));
  app.post("/api/v1/search/batch", handleSearchBatch);
  // Thin alias for callers (backsteros/mobile command palette) that still use the old path.
  app.get("/api/v1/global-search", (c) => handleMergedSearch(c, "palette", deps));
}
