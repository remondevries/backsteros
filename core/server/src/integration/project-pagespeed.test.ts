/** PageSpeed scores: checked at Google, saved per device per day, read back. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import {
  apiKeyRequestLogs,
  apiKeys,
  projectPagespeedChecks,
  projects,
  users,
  workspaces,
} from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { normalizePagespeedUrl, pagespeedUrl, parsePagespeedIssues, parsePagespeedScores } from "../services/project-pagespeed.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;

after(async () => {
  await sqlClient.end();
});

test("pagespeedUrl accepts a domain and refuses anything else", () => {
  assert.equal(pagespeedUrl("Example.com"), "https://example.com/");
  assert.equal(pagespeedUrl("https://shop.example.com/a?b"), "https://shop.example.com/");
  for (const bad of [null, "", "localhost", "a b.com", "user@example.com"]) {
    assert.equal(pagespeedUrl(bad), null);
  }
});

test("normalizePagespeedUrl keeps the page and refuses what Google cannot open", () => {
  assert.equal(normalizePagespeedUrl(" Example.com/shop?a=1#top "), "https://example.com/shop?a=1");
  assert.equal(normalizePagespeedUrl("http://example.com"), "http://example.com/");
  for (const bad of ["localhost", "https://10.0.0.1/", "ftp://example.com", "https://a:b@example.com", "a b"]) {
    assert.throws(() => normalizePagespeedUrl(bad), /public page address/);
  }
});

test("parsePagespeedScores keeps a zero and a missing category apart", () => {
  assert.deepEqual(
    parsePagespeedScores({
      lighthouseResult: { categories: { performance: { score: 0 }, seo: { score: 0.924 } } },
    }),
    { performance: 0, accessibility: null, bestPractices: null, seo: 92, agenticBrowsing: null },
  );
  assert.equal(parsePagespeedScores({}), null);
});

test("parsePagespeedIssues keeps failed checks in plain text, heaviest first", () => {
  const issues = parsePagespeedIssues({
    lighthouseResult: {
      categories: {
        performance: {
          auditRefs: [
            { id: "lcp", weight: 25, group: "metrics" },
            { id: "unused-js", weight: 0, group: "diagnostics" },
          ],
        },
        seo: {
          auditRefs: [
            { id: "passed", weight: 5 },
            { id: "label", weight: 10 },
          ],
        },
      },
      audits: {
        lcp: { score: 0.2, scoreDisplayMode: "numeric", title: "LCP" },
        passed: { score: 1, scoreDisplayMode: "binary", title: "Passed" },
        "unused-js": {
          score: 0.5,
          scoreDisplayMode: "metricSavings",
          title: "Reduce unused JavaScript",
          displayValue: "Est savings of 61 KiB",
          description: "Defer `scripts`. [Learn how](https://example.com/js).",
          details: { items: [{ url: "https://example.com/a.js", wastedBytes: 1 }] },
        },
        label: {
          score: 0,
          scoreDisplayMode: "binary",
          title: "No label.",
          description: "Use a [label](https://example.com/label).",
          details: { items: [{ node: { snippet: "<input>" } }, null, 3] },
        },
      },
    },
  });
  assert.deepEqual(issues, [
    {
      id: "label",
      category: "seo",
      title: "No label",
      severity: "high",
      value: null,
      explanation: "Use a label.",
      helpUrl: "https://example.com/label",
      where: ["<input>"],
    },
    {
      id: "unused-js",
      category: "performance",
      title: "Reduce unused JavaScript",
      severity: "medium",
      value: "Est savings of 61 KiB",
      explanation: "Defer scripts.",
      helpUrl: "https://example.com/js",
      where: ["https://example.com/a.js"],
    },
  ]);
});

test("PageSpeed routes check, save and read scores", async (context) => {
  const app = createApp();
  const userId = id("user");
  const workspaceId = id("workspace");
  const siteId = id("project");
  const plainId = id("project");
  const secret = `sk_live_${randomUUID().replaceAll("-", "")}`;
  const previousRole = process.env.CORE_REPLICATION_ROLE;
  const previousKey = process.env.PAGESPEED_API_KEY;
  delete process.env.CORE_REPLICATION_ROLE;
  process.env.PAGESPEED_API_KEY = "test-pagespeed-key";

  context.after(async () => {
    if (previousRole !== undefined) process.env.CORE_REPLICATION_ROLE = previousRole;
    if (previousKey === undefined) delete process.env.PAGESPEED_API_KEY;
    else process.env.PAGESPEED_API_KEY = previousKey;
    await db.delete(apiKeyRequestLogs).where(eq(apiKeyRequestLogs.workspaceId, workspaceId));
    await db.delete(apiKeys).where(eq(apiKeys.workspaceId, workspaceId));
    await db.delete(projects).where(eq(projects.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.id, userId));
  });

  await db.insert(users).values({
    id: userId,
    clerkId: id("clerk"),
    email: `owner-${randomUUID()}@example.test`,
  });
  await db
    .insert(workspaces)
    .values({ id: workspaceId, name: "PageSpeed", slug: id("pagespeed"), ownerUserId: userId });
  await db.insert(projects).values([
    {
      id: siteId,
      workspaceId,
      key: "SITE",
      name: "Site",
      type: "codebase",
      healthCheckDomain: "example.com",
    },
    { id: plainId, workspaceId, key: "NONE", name: "No website", type: "codebase" },
  ]);
  await db.insert(apiKeys).values({
    id: id("key"),
    workspaceId,
    userId,
    name: "owner",
    prefix: apiKeyLookupPrefix(secret),
    keyHash: hashApiKey(secret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });

  let desktopFails = false;
  let blocked = false;
  const requested: URL[] = [];
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requested.push(url);
    const mobile = url.searchParams.get("strategy") === "mobile";
    if (!mobile && desktopFails) {
      return Response.json({ error: { message: "Page could not load" } }, { status: 500 });
    }
    const score = mobile ? 0.61 : 0.97;
    return Response.json({
      lighthouseResult: {
        categories: {
          performance: { score },
          accessibility: { score: 0.9 },
          "best-practices": { score: 1 },
          seo: { score: null },
          "agentic-browsing": {
            score: 0.5,
            auditRefs: [{ id: "llms-txt" }, { id: "tree" }, { id: "webmcp" }],
          },
        },
        audits: {
          ...(blocked ? { "http-status-code": { score: 0, displayValue: "403" } } : {}),
          "llms-txt": { score: 0, scoreDisplayMode: "binary", title: "No llms.txt" },
          tree: { score: 1, scoreDisplayMode: "binary" },
          webmcp: { score: null, scoreDisplayMode: "notApplicable" },
        },
      },
    });
  });
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };

  const before = await send("GET", `/api/v1/projects/${siteId}/pagespeed`);
  assert.equal(before.status, 200);
  assert.equal(before.body.configured, true);
  assert.equal(before.body.stale, true);
  assert.equal(before.body.mobile, null);
  assert.equal(requested.length, 0);

  // Two callers at once share one run: one request per device.
  const [checked] = await Promise.all([
    send("POST", `/api/v1/projects/${siteId}/pagespeed/check`),
    send("POST", `/api/v1/projects/${siteId}/pagespeed/check`),
  ]);
  assert.equal(checked.status, 200);
  assert.equal(checked.body.mobile.performance, 61);
  assert.equal(checked.body.desktop.performance, 97);
  assert.equal(checked.body.mobile.seo, null);
  assert.deepEqual(checked.body.mobile.agenticBrowsing, { passed: 1, total: 2 });
  assert.equal(checked.body.mobile.issues[0].title, "No llms.txt");
  assert.equal(checked.body.stale, false);
  assert.equal(checked.body.error, null);
  assert.equal(JSON.stringify(checked.body).includes("test-pagespeed-key"), false);
  assert.equal(requested[0]?.searchParams.get("url"), "https://example.com/");
  assert.equal(requested[0]?.searchParams.getAll("category").length, 5);

  // A failing device keeps its previous scores and reports why.
  desktopFails = true;
  const partial = await send("POST", `/api/v1/projects/${siteId}/pagespeed/check`);
  assert.equal(partial.status, 200);
  assert.equal(partial.body.desktop.performance, 97);
  assert.equal(partial.body.error, "Page could not load");
  const rows = await db
    .select()
    .from(projectPagespeedChecks)
    .where(eq(projectPagespeedChecks.projectId, siteId));
  assert.ok(rows.length >= 2 && rows.length <= 4);

  // An error page is not the site: nothing is saved over the real scores.
  desktopFails = false;
  blocked = true;
  const refused = await send("POST", `/api/v1/projects/${siteId}/pagespeed/check`);
  assert.match(refused.body.error, /error page \(403\)/);
  assert.equal(refused.body.mobile.checkedAt, partial.body.mobile.checkedAt);

  // Another domain does not inherit these scores.
  await db.update(projects).set({ healthCheckDomain: "other.example" }).where(eq(projects.id, siteId));
  const moved = await send("GET", `/api/v1/projects/${siteId}/pagespeed`);
  assert.equal(moved.body.mobile, null);

  const plain = await send("GET", `/api/v1/projects/${plainId}/pagespeed`);
  assert.equal(plain.body.configured, false);
  assert.equal((await send("POST", `/api/v1/projects/${plainId}/pagespeed/check`)).status, 400);

  // A chosen page is checked instead, also without a website address.
  blocked = false;
  const target = `/api/v1/projects/${plainId}/pagespeed`;
  assert.equal((await send("PATCH", target, { url: "localhost" })).status, 400);
  assert.equal((await send("PATCH", target, {})).status, 400);
  const chosen = await send("PATCH", target, { url: "example.com/shop" });
  assert.equal(chosen.status, 200);
  assert.equal(chosen.body.url, "https://example.com/shop");
  assert.equal(chosen.body.stale, true);
  await send("POST", `${target}/check`);
  assert.equal(requested.at(-1)?.searchParams.get("url"), "https://example.com/shop");
  const cleared = await send("PATCH", target, { url: null });
  assert.equal(cleared.body.customUrl, null);
  assert.equal(cleared.body.configured, false);
});
