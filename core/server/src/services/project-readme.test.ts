import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  chooseReadmeBranch,
  clearProjectReadmeCache,
  getProjectReadme,
  normalizeReadmeAssetPath,
  normalizeReadmeBranch,
} from "./project-readme.js";

const branches = [
  { name: "main", commitSha: "a" },
  { name: "development", commitSha: "b" },
  { name: "release", commitSha: "c" },
];

describe("chooseReadmeBranch", () => {
  it("prefers an explicit override", async () => {
    const choice = await chooseReadmeBranch({
      defaultBranch: "main",
      branches,
      overrideBranch: "release",
      compare: async () => ({ aheadBy: 3, behindBy: 0 }),
    });
    assert.deepEqual(choice, { branch: "release", source: "override" });
  });

  it("uses a working branch that is ahead of the default branch", async () => {
    const choice = await chooseReadmeBranch({
      defaultBranch: "main",
      branches,
      compare: async () => ({ aheadBy: 6, behindBy: 0 }),
    });
    assert.deepEqual(choice, { branch: "development", source: "working" });
  });

  it("ignores a working branch that is behind or diverged", async () => {
    for (const comparison of [{ aheadBy: 0, behindBy: 4 }, { aheadBy: 2, behindBy: 70 }, null]) {
      const choice = await chooseReadmeBranch({
        defaultBranch: "main",
        branches,
        compare: async () => comparison,
      });
      assert.deepEqual(choice, { branch: "main", source: "default" });
    }
  });

  it("uses the project's configured branch when no working branch is ahead", async () => {
    const choice = await chooseReadmeBranch({
      defaultBranch: "main",
      branches,
      projectBranch: "release",
      compare: async () => ({ aheadBy: 0, behindBy: 1 }),
    });
    assert.deepEqual(choice, { branch: "release", source: "project" });
  });
});

describe("getProjectReadme", () => {
  const originalFetch = globalThis.fetch;
  let calls: string[] = [];
  let readmeStatus = 200;

  beforeEach(() => {
    clearProjectReadmeCache();
    calls = [];
    readmeStatus = 200;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      calls.push(url.pathname + url.search);
      if (url.pathname === "/repos/acme/site") {
        return Response.json({ id: 1, full_name: "acme/site", name: "site", private: true, default_branch: "main", html_url: "https://github.com/acme/site", description: null });
      }
      if (url.pathname.endsWith("/branches")) {
        return Response.json([
          { name: "main", commit: { sha: "a" } },
          { name: "development", commit: { sha: "b" } },
        ]);
      }
      if (url.pathname.includes("/compare/")) return Response.json({ ahead_by: 2, behind_by: 0 });
      if (url.pathname.endsWith("/readme")) {
        if (readmeStatus !== 200) return Response.json({}, { status: readmeStatus });
        const ref = url.searchParams.get("ref");
        return Response.json({
          path: "Readme.md",
          sha: "s",
          encoding: "base64",
          content: Buffer.from(`# Site ${ref}`).toString("base64"),
          html_url: `https://github.com/acme/site/blob/${ref}/Readme.md`,
        });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearProjectReadmeCache();
  });

  const input = {
    workspaceId: "ws",
    githubRepository: "acme/site",
    resolveToken: async () => "token",
  };

  it("reads the README from the working branch and caches it", async () => {
    const first = await getProjectReadme(input);
    assert.equal(first.status, "found");
    assert.equal(first.branch, "development");
    assert.equal(first.path, "Readme.md");
    assert.equal(first.content, "# Site development");
    assert.equal(first.private, true);
    const count = calls.length;
    assert.equal(await getProjectReadme(input), first);
    assert.equal(calls.length, count);
    await getProjectReadme({ ...input, refresh: true });
    assert.ok(calls.length > count);
  });

  it("honors a branch override", async () => {
    const readme = await getProjectReadme({ ...input, overrideBranch: "main" });
    assert.equal(readme.content, "# Site main");
    assert.equal(readme.branchSource, "override");
  });

  it("reports a missing README", async () => {
    readmeStatus = 404;
    const readme = await getProjectReadme(input);
    assert.equal(readme.status, "missing");
    assert.equal(readme.reason, "no_readme");
  });

  it("falls back to the local folder", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "readme-"));
    try {
      await writeFile(path.join(dir, "README.md"), "# Local");
      const local = await getProjectReadme({ ...input, githubRepository: null, localDirectory: dir });
      assert.equal(local.source, "local");
      assert.equal(local.content, "# Local");
      const fallback = await getProjectReadme({
        ...input,
        localDirectory: dir,
        resolveToken: async () => {
          throw new Error("no token");
        },
      });
      assert.equal(fallback.source, "local");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports when there is no repository", async () => {
    const readme = await getProjectReadme({ ...input, githubRepository: null });
    assert.equal(readme.reason, "no_repository");
  });
});

describe("README input checks", () => {
  it("accepts images and rejects other files and traversal", () => {
    assert.deepEqual(normalizeReadmeAssetPath("./docs/logo.PNG"), { path: "docs/logo.PNG", contentType: "image/png" });
    assert.throws(() => normalizeReadmeAssetPath("../secret.png"));
    assert.throws(() => normalizeReadmeAssetPath(".env"));
    assert.throws(() => normalizeReadmeAssetPath(".git/x.png"));
  });

  it("validates branch names", () => {
    assert.equal(normalizeReadmeBranch(" feature/x "), "feature/x");
    assert.equal(normalizeReadmeBranch(""), null);
    assert.throws(() => normalizeReadmeBranch("a..b"));
  });
});
