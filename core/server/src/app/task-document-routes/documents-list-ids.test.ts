import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { Hono } from "hono";

import { DOCUMENT_IDS_MAX_LIMIT } from "@backsteros/contracts";
import type { AuthContext } from "../../middleware/auth.js";

process.env.DATABASE_URL ??=
  "postgres://backsteros:backsteros@127.0.0.1:5433/backsteros_test";

const { documentsListRouteDeps, registerDocumentsRoutes } = await import(
  "./documents-routes.js"
);
const { listDocuments } = await import("../../services/documents.js");

const authRead: AuthContext = {
  kind: "api_key",
  userId: null,
  clerkUserId: null,
  apiKeyId: "key-docs-read",
  contactId: null,
  workspaceId: "ws_1",
  membershipRole: null,
  scopes: ["documents:read"],
};

const authOtherWorkspace: AuthContext = {
  ...authRead,
  workspaceId: "ws_other",
  apiKeyId: "key-other",
};

afterEach(() => {
  mock.restoreAll();
});

function sampleRow(id: string, publishStatus = "published") {
  return {
    id,
    workspaceId: "ws_1",
    type: "knowledge" as const,
    kind: "document" as const,
    title: id,
    path: `/${id}.md`,
    parentId: null,
    projectId: null,
    sortOrder: 0,
    content: "",
    contentVersion: 1,
    publishStatus,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    deletedAt: null,
  };
}

function appWithAuth(auth: AuthContext | null) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (auth) c.set("auth", auth);
    await next();
  });
  registerDocumentsRoutes(app);
  return app;
}

describe("GET /api/v1/documents?ids= (OS-206)", () => {
  it("returns only the requested workspace documents with publishStatus", async () => {
    const calls: unknown[] = [];
    mock.method(
      documentsListRouteDeps,
      "listDocuments",
      async (workspaceId: string, filters?: { ids?: string[]; limit?: number }) => {
        calls.push({ workspaceId, filters });
        assert.equal(workspaceId, "ws_1");
        assert.deepEqual(filters?.ids, ["doc_a", "doc_b"]);
        return [sampleRow("doc_a", "published"), sampleRow("doc_b", "offline")];
      },
    );

    const app = appWithAuth(authRead);
    const res = await app.request("/api/v1/documents?ids=doc_a,doc_b");
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      documents: Array<{ id: string; publishStatus: string }>;
    };
    assert.deepEqual(
      body.documents.map((d) => ({ id: d.id, publishStatus: d.publishStatus })),
      [
        { id: "doc_a", publishStatus: "published" },
        { id: "doc_b", publishStatus: "offline" },
      ],
    );
    assert.equal(calls.length, 1);
    assert.equal(
      (calls[0] as { filters?: { limit?: number } }).filters?.limit,
      undefined,
      "ids list must not apply the default page limit",
    );
  });

  it("accepts repeated ids query keys", async () => {
    mock.method(
      documentsListRouteDeps,
      "listDocuments",
      async (_ws: string, filters?: { ids?: string[] }) => {
        assert.deepEqual(filters?.ids, ["a", "b"]);
        return [sampleRow("a"), sampleRow("b")];
      },
    );
    const app = appWithAuth(authRead);
    const res = await app.request("/api/v1/documents?ids=a&ids=b");
    assert.equal(res.status, 200);
  });

  it("omits unknown ids (service returns only matches)", async () => {
    mock.method(
      documentsListRouteDeps,
      "listDocuments",
      async (_ws: string, filters?: { ids?: string[] }) => {
        assert.deepEqual(filters?.ids, ["known", "missing"]);
        return [sampleRow("known", "concept")];
      },
    );
    const app = appWithAuth(authRead);
    const res = await app.request("/api/v1/documents?ids=known,missing");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { documents: Array<{ id: string }> };
    assert.deepEqual(
      body.documents.map((d) => d.id),
      ["known"],
    );
  });

  it("returns an empty list for empty ids", async () => {
    let called = false;
    mock.method(documentsListRouteDeps, "listDocuments", async () => {
      called = true;
      return [];
    });
    const app = appWithAuth(authRead);
    const res = await app.request("/api/v1/documents?ids=");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { documents: unknown[] };
    assert.deepEqual(body.documents, []);
    assert.equal(called, false, "empty ids short-circuits before listDocuments");
  });

  it("rejects oversized ids lists with 400", async () => {
    let called = false;
    mock.method(documentsListRouteDeps, "listDocuments", async () => {
      called = true;
      return [];
    });
    const ids = Array.from(
      { length: DOCUMENT_IDS_MAX_LIMIT + 1 },
      (_, i) => `id_${i}`,
    ).join(",");
    const app = appWithAuth(authRead);
    const res = await app.request(`/api/v1/documents?ids=${ids}`);
    assert.equal(res.status, 400);
    const body = (await res.json()) as { field?: string; code?: string };
    assert.equal(body.field, "ids");
    assert.equal(body.code, "bad_request");
    assert.equal(called, false);
  });

  it("requires documents:read (401 without auth)", async () => {
    const app = appWithAuth(null);
    const res = await app.request("/api/v1/documents?ids=doc_a");
    assert.equal(res.status, 401);
  });

  it("scopes listDocuments to the auth workspace", async () => {
    mock.method(
      documentsListRouteDeps,
      "listDocuments",
      async (workspaceId: string) => {
        assert.equal(workspaceId, "ws_other");
        return [];
      },
    );
    const app = appWithAuth(authOtherWorkspace);
    const res = await app.request("/api/v1/documents?ids=doc_a");
    assert.equal(res.status, 200);
  });

  it("leaves list-without-ids behaviour unchanged (default limit)", async () => {
    mock.method(
      documentsListRouteDeps,
      "listDocuments",
      async (_ws: string, filters?: { ids?: string[]; limit?: number }) => {
        assert.equal(filters?.ids, undefined);
        assert.equal(filters?.limit, 100);
        return [sampleRow("doc_default")];
      },
    );
    const app = appWithAuth(authRead);
    const res = await app.request("/api/v1/documents");
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("X-BacksterOS-Hint")?.includes("Default limit=100"));
  });
});

describe("listDocuments ids filter (OS-206)", () => {
  it("returns [] immediately for empty ids without hitting the DB", async () => {
    const rows = await listDocuments("ws_1", { ids: [] });
    assert.deepEqual(rows, []);
  });
});
