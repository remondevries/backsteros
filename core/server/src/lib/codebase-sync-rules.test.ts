import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";

import {
  checkCodebasePathRules,
  clearGitRepoListingCacheForTests,
  HELD_CODEBASE_CHECKSUM_MISMATCH_PATHS,
  isBinaryBuffer,
  isCodebaseStorageKey,
  listEligibleCodebaseFiles,
  scanContentForSecrets,
} from "./codebase-sync-rules.js";
import {
  isCodebaseR2SyncFlagEnabled,
  isLocalCodebaseR2SyncEnabled,
} from "./r2-object-store.js";
import {
  resetCodebaseR2SyncThrottleForTests,
  syncCodebaseToR2,
} from "../services/core-replication/codebase-r2-sync.js";
import {
  planVaultPull,
  planVaultPullDeletes,
} from "../services/core-replication/vault-plan.js";

const execFileAsync = promisify(execFile);

type StoredObj = { body: Buffer; contentType: string; lastModified: Date; etag: string };

function createMockR2Server() {
  const objects = new Map<string, StoredObj>();
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const key = parts.slice(1).map(decodeURIComponent).join("/");
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const body = Buffer.concat(chunks);

    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const items = [...objects.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(
          ([k, o]) =>
            `<Contents><Key>${k}</Key><Size>${o.body.byteLength}</Size><LastModified>${o.lastModified.toISOString()}</LastModified><ETag>"${o.etag}"</ETag></Contents>`,
        )
        .join("");
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
      return;
    }

    if (req.method === "PUT") {
      const etag = createHash("md5").update(body).digest("hex");
      objects.set(key, {
        body,
        contentType: req.headers["content-type"] ?? "application/octet-stream",
        lastModified: new Date(),
        etag,
      });
      res.writeHead(200, { ETag: `"${etag}"` });
      res.end();
      return;
    }

    if (req.method === "HEAD") {
      const obj = objects.get(key);
      if (!obj) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, {
        "Content-Length": String(obj.body.byteLength),
        "Content-Type": obj.contentType,
        "Last-Modified": obj.lastModified.toUTCString(),
        ETag: `"${obj.etag}"`,
      });
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });
  return { server, objects };
}

describe("Codebase-to-R2 shared exclusion rules & automated sync (OS-232)", () => {
  const mock = createMockR2Server();
  let endpoint = "";
  let tmpRoot = "";
  const savedEnv = { ...process.env };

  before(async () => {
    await new Promise<void>((resolve) => {
      mock.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = mock.server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    endpoint = `http://127.0.0.1:${addr.port}`;
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "backsteros-codebase-sync-"));
  });

  after(async () => {
    Object.assign(process.env, savedEnv);
    delete process.env.BACKSTEROS_CODEBASE_R2_SYNC;
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    mock.objects.clear();
    clearGitRepoListingCacheForTests();
    resetCodebaseR2SyncThrottleForTests();
    process.env.CORE_REPLICATION_ROLE = "local";
    process.env.BACKSTEROS_R2_BUCKET = "test-bucket";
    process.env.BACKSTEROS_R2_ENDPOINT = endpoint;
    process.env.BACKSTEROS_R2_ACCESS_KEY_ID = "test-key";
    process.env.BACKSTEROS_R2_SECRET_ACCESS_KEY = "test-secret";
    process.env.BACKSTEROS_CODEBASE_R2_SYNC = "1";
  });

  it("gates BACKSTEROS_CODEBASE_R2_SYNC behind local-role-only flag (default off)", () => {
    const base = {
      BACKSTEROS_R2_BUCKET: "b",
      BACKSTEROS_R2_ENDPOINT: endpoint,
      BACKSTEROS_R2_ACCESS_KEY_ID: "k",
      BACKSTEROS_R2_SECRET_ACCESS_KEY: "s",
    };
    assert.equal(isCodebaseR2SyncFlagEnabled(base), false);
    assert.equal(isLocalCodebaseR2SyncEnabled({ ...base, CORE_REPLICATION_ROLE: "local" }), false);
    assert.equal(isLocalCodebaseR2SyncEnabled({ ...base, CORE_REPLICATION_ROLE: "cloud", BACKSTEROS_CODEBASE_R2_SYNC: "1" }), false);
    assert.equal(isLocalCodebaseR2SyncEnabled({ ...base, CORE_REPLICATION_ROLE: "local", BACKSTEROS_CODEBASE_R2_SYNC: "1" }), true);
  });

  it("enforces path rules 1, 3, 5, 7, 8, and 9 accurately", () => {
    // Allowed normal source + dotfile exceptions + .github/
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/src/index.ts").allowed, true);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/.gitignore").allowed, true);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/.env.example").allowed, true);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/.github/workflows/ci.yml").allowed, true);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/migrations/001_init.sql").allowed, true);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/src/credentials.ts").allowed, true);

    // Rule 1: excluded dirs + vendor/bundle
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/node_modules/pkg/index.js").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/apps/web/.next/server.js").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/dist/bundle.js").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/vendor/bundle/ruby/gem.rb").allowed, false);

    // Rule 3: hidden paths & macOS junk
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/.DS_Store").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/._foo.ts").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/.vscode/settings.json").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/.secret-dotfile").allowed, false);

    // Rule 5: secret filenames & dirs (case-insensitive)
    for (const p of [
      "Projects/OS/Codebase/.env",
      "Projects/OS/Codebase/.env.local",
      "Projects/OS/Codebase/.ENV.PRODUCTION",
      "Projects/OS/Codebase/.kamal/secrets",
      "Projects/OS/Codebase/ssl/cert.pem",
      "Projects/OS/Codebase/ssl/server.key",
      "Projects/OS/Codebase/wp-config.php",
      "Projects/OS/Codebase/service-account-prod.json",
      "Projects/OS/Codebase/secrets/api.txt",
      "Projects/OS/Codebase/.ssh/id_rsa",
      "Projects/OS/Codebase/credentials.json",
      "Projects/OS/Codebase/.dev.vars",
    ]) {
      const r = checkCodebasePathRules(p);
      assert.equal(r.allowed, false, `expected secret rule to block ${p}`);
    }

    // Rule 7: tmp-import & DB dumps
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/tmp-import/users.sql").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/backup.sql.gz").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/data.sqlite3").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/db.dump").allowed, false);

    // Rule 8: ambiguous paths
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/a\\b.ts").allowed, false);
    assert.equal(checkCodebasePathRules("Projects/OS/Codebase/../escape.ts").allowed, false);

    // Rule 9: previously held paths released; manual holds remain supported
    assert.equal(HELD_CODEBASE_CHECKSUM_MISMATCH_PATHS.size, 0);
    const previouslyHeld = "Projects/PAM/Codebase/README.md";
    assert.equal(checkCodebasePathRules(previouslyHeld).allowed, true);
    const manualHolds = HELD_CODEBASE_CHECKSUM_MISMATCH_PATHS as Set<string>;
    try {
      manualHolds.add(previouslyHeld);
      const r = checkCodebasePathRules(previouslyHeld);
      assert.equal(r.allowed, false);
      if (!r.allowed) assert.equal(r.rule, "rule9_held_mismatch");
    } finally {
      manualHolds.delete(previouslyHeld);
    }
  });

  it("enforces Rule 4 binary detection and Rule 6 content secret scanning", () => {
    assert.equal(isBinaryBuffer(Buffer.from("hello utf-8 text")), false);
    assert.equal(isBinaryBuffer(Buffer.from([0x41, 0x00, 0x42])), true);

    assert.equal(scanContentForSecrets(Buffer.from("export const x = 42;\n")).hasSecret, false);
    assert.equal(
      scanContentForSecrets(Buffer.from("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n")).hasSecret,
      true,
    );
    assert.equal(
      scanContentForSecrets(Buffer.from("const k = \"AKIAIOSFODNN7EXAMPLE\";")).hasSecret,
      false, // placeholder EXAMPLE ignored
    );
    assert.equal(
      scanContentForSecrets(Buffer.from("const k = \"AKIA9X8M7P6Q5R4T3V2W\";")).hasSecret,
      true,
    );
    assert.equal(
      scanContentForSecrets(Buffer.from("postgres://admin:S3cr3tP@ssw0rd!@db.prod.internal:5432/app")).hasSecret,
      true,
    );
    assert.equal(
      scanContentForSecrets(Buffer.from('const api_key = "a9B8c7D6e5F4g3H2";')).hasSecret,
      true,
    );
    assert.equal(
      scanContentForSecrets(Buffer.from('const api_key = "your_api_key_placeholder";')).hasSecret,
      false,
    );
  });

  it("enforces Rule 2 (git ls-files + nested repos + cache) and syncs Mac → R2 without pulling or deleting R2", async () => {
    const vaultRoot = path.join(tmpRoot, "vault");
    const repoRoot = path.join(vaultRoot, "Projects", "TST", "Codebase");
    const nestedRoot = path.join(repoRoot, "plugins", "nested-plugin");
    await mkdir(nestedRoot, { recursive: true });

    // Init parent git repo that ignores plugins/nested-plugin + ignored.log
    await execFileAsync("git", ["init", "-q", repoRoot]);
    await writeFile(path.join(repoRoot, ".gitignore"), "ignored.log\nplugins/nested-plugin/\n");
    await writeFile(path.join(repoRoot, "index.ts"), "export const v = 1;\n");
    await writeFile(path.join(repoRoot, "ignored.log"), "should be ignored by git\n");
    await writeFile(path.join(repoRoot, ".env"), "SECRET=superreal1234\n");
    await writeFile(path.join(repoRoot, "leaked.ts"), 'export const secret_key = "xK9mP2qR7vT4wZ8n";\n');
    await symlink(path.join(repoRoot, "index.ts"), path.join(repoRoot, "link.ts"));

    // Init nested git repo inside gitignored dir — nested repo must still be included!
    await execFileAsync("git", ["init", "-q", nestedRoot]);
    await writeFile(path.join(nestedRoot, "plugin.php"), "<?php echo 'hi';\n");

    const eligible = await listEligibleCodebaseFiles(vaultRoot, "TST");
    const rels = eligible.map((f) => f.relativePath);
    assert.ok(rels.includes("Projects/TST/Codebase/index.ts"));
    assert.ok(rels.includes("Projects/TST/Codebase/.gitignore"));
    assert.ok(rels.includes("Projects/TST/Codebase/plugins/nested-plugin/plugin.php"));
    assert.ok(!rels.includes("Projects/TST/Codebase/ignored.log"));
    assert.ok(!rels.includes("Projects/TST/Codebase/.env"));
    assert.ok(!rels.includes("Projects/TST/Codebase/link.ts"));

    // Run sync: pushes eligible clean files, blocks leaked.ts by Rule 6
    const r1 = await syncCodebaseToR2({ vaultRoot, projectKeys: ["TST"], force: true });
    assert.equal(r1.ran, true);
    assert.equal(r1.skippedSecret, 1);
    assert.equal(mock.objects.has("Projects/TST/Codebase/index.ts"), true);
    assert.equal(mock.objects.has("Projects/TST/Codebase/plugins/nested-plugin/plugin.php"), true);
    assert.equal(mock.objects.has("Projects/TST/Codebase/.env"), false);
    assert.equal(mock.objects.has("Projects/TST/Codebase/leaked.ts"), false);

    // Edit index.ts -> overwrites R2 with newer Mac version (Rule 9)
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(path.join(repoRoot, "index.ts"), "export const v = 2;\n");
    const r2 = await syncCodebaseToR2({ vaultRoot, projectKeys: ["TST"], force: true });
    assert.equal(r2.uploaded, 1);
    assert.equal(mock.objects.get("Projects/TST/Codebase/index.ts")?.body.toString("utf8"), "export const v = 2;\n");

    // Delete index.ts locally -> logs deletion, NEVER deletes from R2!
    await unlink(path.join(repoRoot, "index.ts"));
    const r3 = await syncCodebaseToR2({ vaultRoot, projectKeys: ["TST"], force: true });
    assert.equal(r3.loggedLocalDeletes, 1);
    assert.equal(mock.objects.has("Projects/TST/Codebase/index.ts"), true);

    // Vault pull planner NEVER pulls or pull-deletes Codebase files onto Mac
    assert.equal(isCodebaseStorageKey("Projects/TST/Codebase/README.md"), true);
    const pulls = planVaultPull(
      [],
      [{ relativePath: "Projects/TST/Codebase/README.md", size: 10, mtimeMs: 1000 }],
    );
    assert.equal(pulls.length, 0);
    const pullDeletes = planVaultPullDeletes(
      [{ relativePath: "Projects/TST/Codebase/README.md", size: 10, mtimeMs: 1000 }],
      [],
      { "Projects/TST/Codebase/README.md": { size: 10, mtimeMs: 1000 } },
    );
    assert.equal(pullDeletes.length, 0);
  });
  it("applies nested .gitignore rules relative to the directory in non-Git folders", async () => {
    const vault = await mkdtemp(path.join(os.tmpdir(), "codebase-nested-ignore-"));
    try {
      const base = path.join(vault, "Projects", "TST", "Codebase");
      const files: Record<string, string> = {
        ".gitignore": "root-only.txt",
        "root-only.txt": "ignored",
        "gen/schemas/root.json": "allowed",
        "local.txt": "allowed",
        "src-tauri/.gitignore": ["/gen/schemas", "local.txt", "*.tmp", "!keep.tmp"].join(String.fromCharCode(10)),
        "src-tauri/gen/schemas/schema.json": "ignored",
        "src-tauri/local.txt": "ignored",
        "src-tauri/nested/local.txt": "ignored",
        "src-tauri/drop.tmp": "ignored",
        "src-tauri/keep.tmp": "allowed",
        "src-tauri/nested/drop.tmp": "ignored",
        "src-tauri/source.ts": "allowed",
        "other/drop.tmp": "allowed",
      };
      for (const [rel, content] of Object.entries(files)) {
        const target = path.join(base, rel);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content);
      }
      const eligible = (await listEligibleCodebaseFiles(vault, "TST"))
        .map((f) => f.relativePath.slice("Projects/TST/Codebase/".length))
        .sort();
      assert.deepEqual(eligible, [
        ".gitignore",
        "gen/schemas/root.json",
        "local.txt",
        "other/drop.tmp",
        "src-tauri/.gitignore",
        "src-tauri/keep.tmp",
        "src-tauri/source.ts",
      ]);
    } finally {
      await rm(vault, { recursive: true, force: true });
    }
  });

});
