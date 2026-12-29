import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { eq } from "drizzle-orm";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import { apiKeys, projects, users, workspaces } from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { clearProjectReadmeCache } from "../services/project-readme.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

test("project README routes", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const secret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const codebaseId = id("project");
  const generalId = id("project");
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_API_TOKEN;
  process.env.GITHUB_API_TOKEN = "test-token";
  clearProjectReadmeCache();

  context.after(async () => {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GITHUB_API_TOKEN;
    else process.env.GITHUB_API_TOKEN = originalToken;
    clearProjectReadmeCache();
    await db.delete(projects).where(eq(projects.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
    await sqlClient.end();
  });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname !== "api.github.com") return originalFetch(input, init);
    if (url.pathname === "/repos/acme/readme-test") {
      return Response.json({ id: 1, full_name: "acme/readme-test", name: "readme-test", private: true, default_branch: "main", html_url: "https://github.com/acme/readme-test", description: null });
    }
    if (url.pathname.endsWith("/branches")) return Response.json([{ name: "main", commit: { sha: "a" } }]);
    if (url.pathname.endsWith("/readme")) {
      return Response.json({ path: "README.md", sha: "s", encoding: "base64", content: Buffer.from("# Hello").toString("base64"), html_url: "https://github.com/acme/readme-test/blob/main/README.md" });
    }
    if (url.pathname.endsWith("/contents/logo.png")) return new Response(new Uint8Array([1, 2, 3]));
    return Response.json({}, { status: 404 });
  }) as typeof fetch;

  await db.insert(users).values({ id: userId, clerkId: id("clerk"), email: "readme@example.test" });
  await db.insert(workspaces).values({ id: workspaceId, name: "readme", slug: id("rd"), ownerUserId: userId });
  await db.insert(apiKeys).values({
    id: id("key"),
    workspaceId,
    userId,
    name: "read",
    prefix: apiKeyLookupPrefix(secret),
    keyHash: hashApiKey(secret),
    scopes: ["projects:read"],
  });
  await db.insert(projects).values([
    { id: codebaseId, workspaceId, key: "RDM", name: "Readme", type: "codebase", githubRepository: "acme/readme-test" },
    { id: generalId, workspaceId, key: "GEN", name: "General", type: "general" },
  ]);

  const get = (p: string) => app.request(p, { headers: { authorization: `Bearer ${secret}` } });

  assert.equal((await app.request(`/api/v1/projects/${codebaseId}/github/readme`)).status, 401);
  assert.equal((await get(`/api/v1/projects/${generalId}/github/readme`)).status, 400);

  const response = await get(`/api/v1/projects/${codebaseId}/github/readme`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { status: string; content: string; branch: string };
  assert.equal(body.status, "found");
  assert.equal(body.content, "# Hello");
  assert.equal(body.branch, "main");

  const asset = await get(`/api/v1/projects/${codebaseId}/github/readme/asset?path=logo.png&branch=main`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-type"), "image/png");
  assert.equal((await get(`/api/v1/projects/${codebaseId}/github/readme/asset?path=.env`)).status, 400);
});
