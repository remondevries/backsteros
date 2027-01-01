/**
 * Whole-tick vault sync against a fake cloud core, covering files the peer
 * lists that this core does not hold: they must be pulled, never reported to
 * the peer as local deletes.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { setVaultPathCache } from "../../lib/storage.js";
import {
  markVaultMarkdownDirty,
  readVaultManifest,
  resetVaultListingStateForTests,
  stopVaultChangeWatcherForTests,
  syncVaultWithPeer,
  writeVaultManifest,
} from "./vault-replication.js";

const ENV_KEYS = [
  "CORE_REPLICATION_PEER_URL",
  "CORE_REPLICATION_SECRET",
  "CORE_REPLICATION_ROLE",
  "CORE_REPLICATION_WORKSPACE_IDS",
] as const;

type PeerFile = { body: Buffer; mtimeMs: number };

describe("syncVaultWithPeer against a peer", () => {
  const files = new Map<string, PeerFile>();
  const deleteRequests: string[] = [];
  const putRequests: string[] = [];
  /** Cloud in R2-only mode answers DELETE with "skipped" and keeps the file. */
  let refuseDeletes = true;
  let server: Server;
  let root: string;
  const savedEnv = new Map<string, string | undefined>();

  before(async () => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname.endsWith("/vault/manifest")) {
        return json(200, {
          files: [...files].map(([relativePath, file]) => ({
            relativePath,
            mtimeMs: file.mtimeMs,
            size: file.body.byteLength,
          })),
        });
      }
      const requested = url.searchParams.get("path") ?? "";
      if (req.method === "DELETE") {
        deleteRequests.push(requested);
        if (refuseDeletes) return json(200, { result: "skipped" });
        files.delete(requested);
        return json(200, { result: "applied" });
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.method === "PUT") {
        const raw = Buffer.concat(chunks);
        if (url.pathname.endsWith("/vault/stream")) {
          putRequests.push(requested);
          files.set(requested, {
            body: raw,
            mtimeMs: Number(url.searchParams.get("mtimeMs")),
          });
        } else {
          const body = JSON.parse(raw.toString("utf8"));
          putRequests.push(body.path);
          files.set(body.path, {
            body: Buffer.from(body.contentBase64, "base64"),
            mtimeMs: body.mtimeMs,
          });
        }
        return json(200, { result: "applied" });
      }
      const file = files.get(requested);
      if (!file) return json(404, { error: "missing" });
      return json(200, {
        path: requested,
        mtimeMs: file.mtimeMs,
        contentBase64: file.body.toString("base64"),
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
  });

  after(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(async () => {
    // No workspace id: pulls must not touch the documents table in this test.
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.CORE_REPLICATION_PEER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.CORE_REPLICATION_SECRET = "test-secret";
    process.env.CORE_REPLICATION_ROLE = "local";
    files.clear();
    deleteRequests.length = 0;
    putRequests.length = 0;
    refuseDeletes = true;
    root = await mkdtemp(path.join(tmpdir(), "vault-sync-peer-"));
    setVaultPathCache(root);
    resetVaultListingStateForTests();
  });

  afterEach(async () => {
    stopVaultChangeWatcherForTests();
    resetVaultListingStateForTests();
    setVaultPathCache(null);
    await rm(root, { recursive: true, force: true });
  });

  const addPeerFile = (relativePath: string, body: string) =>
    files.set(relativePath, { body: Buffer.from(body), mtimeMs: 1_798_622_419_000 });

  const manifestOf = (relativePath: string) => {
    const file = files.get(relativePath)!;
    return { mtimeMs: file.mtimeMs, size: file.body.byteLength };
  };

  /** A tick that walks the disk, like the periodic full scan. */
  const fullTick = async (pageSize?: number) => {
    markVaultMarkdownDirty("*");
    return syncVaultWithPeer(pageSize ? { pageSize } : {});
  };

  it("restores a file whose delete the peer refused, and asks only once", async () => {
    addPeerFile("Projects/HT/Documents/a.md", "# a\n");
    addPeerFile("Projects/HT/Documents/b.md", "# b\n");
    await fullTick();
    await rm(path.join(root, "Projects/HT/Documents/a.md"));

    for (let i = 0; i < 4; i += 1) await fullTick();

    assert.deepEqual(deleteRequests, ["Projects/HT/Documents/a.md"]);
    assert.equal(
      await readFile(path.join(root, "Projects/HT/Documents/a.md"), "utf8"),
      "# a\n",
    );
  });

  it("still sends a local delete the peer accepts, without restoring it", async () => {
    refuseDeletes = false;
    addPeerFile("Journal/a.md", "# a\n");
    addPeerFile("Journal/b.md", "# b\n");
    await fullTick();
    await rm(path.join(root, "Journal/a.md"));

    for (let i = 0; i < 3; i += 1) await fullTick();

    assert.deepEqual(deleteRequests, ["Journal/a.md"]);
    assert.deepEqual([...files.keys()], ["Journal/b.md"]);
    assert.equal(existsSync(path.join(root, "Journal/a.md")), false);
    assert.equal("Journal/a.md" in (await readVaultManifest(root)), false);
  });

  it("never deletes peer files that are still waiting to be pulled", async () => {
    refuseDeletes = false;
    for (let i = 0; i < 7; i += 1) addPeerFile(`Journal/peer-${i}.md`, `# ${i}\n`);
    // A local upload makes the push save the manifest while pulls remain.
    await mkdir(path.join(root, "Journal"), { recursive: true });
    await writeFile(path.join(root, "Journal/local.md"), "# local\n");

    for (let i = 0; i < 6; i += 1) await fullTick(2);

    assert.deepEqual(deleteRequests, []);
    assert.equal(files.size, 8);
    assert.equal((await readdir(path.join(root, "Journal"))).length, 8);
  });

  it("keeps the peer's spelling when the local folder differs only by case", async (t) => {
    await mkdir(path.join(root, "Projects/HT/Documents/Energy"), {
      recursive: true,
    });
    if (!existsSync(path.join(root, "Projects/HT/Documents/energy"))) {
      t.skip("needs a case-insensitive filesystem");
      return;
    }
    refuseDeletes = false;
    addPeerFile("Projects/HT/Documents/Energy/overview.md", "# overview\n");
    addPeerFile("Projects/HT/Documents/energy/offer.md", "# offer\n");

    for (let i = 0; i < 4; i += 1) await fullTick();
    // The file watcher reports the on-disk spelling.
    markVaultMarkdownDirty("Projects/HT/Documents/Energy/offer.md");
    await syncVaultWithPeer();
    await fullTick();

    assert.deepEqual(deleteRequests, []);
    assert.deepEqual(putRequests, []);
    assert.deepEqual([...files.keys()].sort(), [
      "Projects/HT/Documents/Energy/overview.md",
      "Projects/HT/Documents/energy/offer.md",
    ]);
    assert.equal(
      await readFile(
        path.join(root, "Projects/HT/Documents/energy/offer.md"),
        "utf8",
      ),
      "# offer\n",
    );

    // An edit still reaches the peer, under the peer's spelling.
    await writeFile(
      path.join(root, "Projects/HT/Documents/Energy/offer.md"),
      "# offer, edited\n",
    );
    await fullTick();
    assert.deepEqual(putRequests, ["Projects/HT/Documents/energy/offer.md"]);
  });

  it("does not remove the file when the peer only changed the case of its path", async (t) => {
    addPeerFile("Journal/Note.md", "# note\n");
    await fullTick();
    if (!existsSync(path.join(root, "Journal/note.md"))) {
      t.skip("needs a case-insensitive filesystem");
      return;
    }
    files.set("Journal/note.md", files.get("Journal/Note.md")!);
    files.delete("Journal/Note.md");

    for (let i = 0; i < 3; i += 1) await syncVaultWithPeer();
    await fullTick();

    assert.deepEqual(deleteRequests, []);
    assert.equal(
      await readFile(path.join(root, "Journal/note.md"), "utf8"),
      "# note\n",
    );
  });

  it("recovers from a manifest that already lists files missing here", async () => {
    addPeerFile("Projects/HT/Documents/a.md", "# a\n");
    addPeerFile("Projects/HT/Documents/b.md", "# b\n");
    await writeVaultManifest(root, {
      "Projects/HT/Documents/a.md": manifestOf("Projects/HT/Documents/a.md"),
      "Projects/HT/Documents/b.md": manifestOf("Projects/HT/Documents/b.md"),
    });

    for (let i = 0; i < 4; i += 1) await fullTick();

    assert.equal(deleteRequests.length, 2);
    assert.equal(existsSync(path.join(root, "Projects/HT/Documents/a.md")), true);
    assert.equal(existsSync(path.join(root, "Projects/HT/Documents/b.md")), true);
  });
});
