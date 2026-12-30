import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  applyVaultFileStream,
  applyVaultPullResponse,
  readVaultFileStream,
} from "../services/core-replication/vault-replication.js";
import {
  MAX_DOCUMENT_FILE_BYTES,
  vaultReplicationMaxBytes,
} from "./project-document-files.js";
import { StreamFileError, writeStreamToFile } from "./stream-file.js";

const roots: string[] = [];
async function tempRoot() {
  const root = await mkdtemp(path.join(tmpdir(), "document-stream-"));
  roots.push(root);
  return root;
}
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

function stream(parts: string[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i === parts.length) {
        controller.close();
        return;
      }
      controller.enqueue(new TextEncoder().encode(parts[i++]));
    },
  });
}

describe("streamed document uploads", () => {
  it("writes chunked content and computes its checksum", async () => {
    const root = await tempRoot();
    const file = path.join(root, "a.pdf");
    const result = await writeStreamToFile(file, stream(["hello", " world"]), {
      maxBytes: 20,
      rejectEmpty: true,
    });
    assert.equal(await readFile(file, "utf8"), "hello world");
    assert.equal(result.byteSize, 11);
    assert.equal(
      result.checksum,
      createHash("sha256").update("hello world").digest("hex"),
    );
    assert.deepEqual(await readdir(root), ["a.pdf"]);
  });

  it("preserves existing content when the upload is too large, empty, or interrupted", async () => {
    const root = await tempRoot();
    const file = path.join(root, "a.pdf");
    await writeFile(file, "original");
    await assert.rejects(
      writeStreamToFile(file, stream(["12345", "67890"]), { maxBytes: 8 }),
      (e: unknown) => e instanceof StreamFileError && e.code === "payload_too_large",
    );
    await assert.rejects(
      writeStreamToFile(file, null, { maxBytes: 8, rejectEmpty: true }),
      (e: unknown) => e instanceof StreamFileError && e.code === "empty_body",
    );
    await assert.rejects(
      writeStreamToFile(file, stream(["short"]), { maxBytes: 8, expectedSize: 8 }),
      (e: unknown) => e instanceof StreamFileError && e.code === "incomplete_body",
    );
    assert.equal(await readFile(file, "utf8"), "original");
    assert.deepEqual(await readdir(root), ["a.pdf"]);
  });

  it("replicates binary files as streams and preserves replication guards", async () => {
    const source = await tempRoot();
    const target = await tempRoot();
    const rel = "Projects/OS/Documents/test.pdf";
    await applyVaultFileStream(source, {
      path: rel,
      mtimeMs: 2_000_000,
      stream: stream(["pdf content"]),
    });
    const response = await readVaultFileStream(source, rel);
    assert.equal(response.headers.get("x-vault-transfer"), "raw");
    const pulled = await applyVaultPullResponse(target, response);
    assert.deepEqual(pulled, {
      result: "applied",
      path: rel,
      mtimeMs: 2_000_000,
      size: 11,
    });
    assert.equal(await readFile(path.join(target, rel), "utf8"), "pdf content");
    assert.equal(
      await applyVaultFileStream(target, {
        path: rel,
        mtimeMs: 3_000_000,
        stream: stream([]),
      }),
      "skipped",
    );
    assert.equal(await readFile(path.join(target, rel), "utf8"), "pdf content");
  });

  it("allows 500 MB binary documents without changing the markdown limit", () => {
    assert.equal(MAX_DOCUMENT_FILE_BYTES, 500 * 1024 * 1024);
    assert.equal(
      vaultReplicationMaxBytes("Projects/OS/Documents/a.pdf"),
      500 * 1024 * 1024,
    );
    assert.equal(
      vaultReplicationMaxBytes("Projects/OS/Documents/a.md"),
      5 * 1024 * 1024,
    );
  });
});
