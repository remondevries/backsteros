import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, beforeEach, describe, it } from "node:test";

import {
  isCloudR2OnlyAllVaultDataEnabled,
  isCloudR2OnlyBinaryDocumentsEnabled,
  isR2OnlyAllVaultDataFlagEnabled,
  isR2OnlyBinaryDocumentsFlagEnabled,
  isR2UploadTempSpoolFallbackEnabled,
  putR2ObjectStream,
  RangeNotSatisfiableError,
} from "./r2-object-store.js";
import { cloudShouldSkipPeerVaultPull } from "../services/vault-document-metadata.js";
import {
  deleteObject,
  evictLocalObject,
  getObject,
  getObjectFileMetadata,
  getObjectStream,
  isBinaryProjectDocumentStorageKey,
  isInR2AllVaultDataScope,
  isR2OnlyStorageKey,
  moveObject,
  parseByteRange,
  putObject,
  putObjectStream,
  reconcileObjectToPreferredKey,
  renameProjectR2Documents,
  setVaultPathCache,
} from "./storage.js";
import { verifyR2BinaryProjectDocuments } from "./r2-document-verifier.js";
import {
  applyVaultFileDelete,
  applyVaultFilePut,
  applyVaultFileStream,
  listCloudVaultManifestFiles,
  mergeR2OnlyDocumentsIntoManifest,
  readVaultFileStream,
  readVaultMarkdownBase64,
} from "../services/core-replication/vault-replication.js";

type StoredObj = {
  body: Buffer;
  contentType: string;
  lastModified: Date;
  etag: string;
};

type MultipartState = {
  key: string;
  contentType: string;
  parts: Map<number, Buffer>;
};

function createMockR2Server() {
  const objects = new Map<string, StoredObj>();
  const multiparts = new Map<string, MultipartState>();
  const abortedUploads: string[] = [];
  let nextUploadId = 1;

  const xmlEscape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const readBody = (req: import("node:http").IncomingMessage): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      // Path-style or virtual-host style: /bucket/key or /key
      const rawPath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const parts = rawPath.split("/");
      const bucket = parts[0] || "";
      const key = parts.slice(1).join("/");
      const method = req.method || "GET";

      // ListObjectsV2: GET /bucket?list-type=2&prefix=...
      if (method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") || "";
        const matched = Array.from(objects.entries())
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b));
        const itemsXml = matched
          .map(
            ([k, obj]) =>
              `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${obj.lastModified.toISOString()}</LastModified><ETag>${obj.etag}</ETag><Size>${obj.body.byteLength}</Size></Contents>`,
          )
          .join("");
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${xmlEscape(bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${matched.length}</KeyCount><IsTruncated>false</IsTruncated>${itemsXml}</ListBucketResult>`;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(xml);
        return;
      }

      // CreateMultipartUpload: POST /bucket/key?uploads
      if (method === "POST" && url.searchParams.has("uploads")) {
        const uploadId = "up-" + nextUploadId++;
        multiparts.set(uploadId, {
          key,
          contentType: String(req.headers["content-type"] || "application/octet-stream"),
          parts: new Map(),
        });
        const xml = `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${xmlEscape(bucket)}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(xml);
        return;
      }

      // UploadPart: PUT /bucket/key?partNumber=N&uploadId=ID
      if (method === "PUT" && url.searchParams.has("uploadId") && url.searchParams.has("partNumber")) {
        const uploadId = url.searchParams.get("uploadId")!;
        const partNumber = Number(url.searchParams.get("partNumber"));
        const mp = multiparts.get(uploadId);
        if (!mp) {
          res.writeHead(404);
          res.end();
          return;
        }
        const buf = await readBody(req);
        mp.parts.set(partNumber, buf);
        const etag = '"' + createHash("md5").update(buf).digest("hex") + '"';
        res.writeHead(200, { ETag: etag });
        res.end();
        return;
      }

      // CompleteMultipartUpload: POST /bucket/key?uploadId=ID
      if (method === "POST" && url.searchParams.has("uploadId")) {
        const uploadId = url.searchParams.get("uploadId")!;
        const mp = multiparts.get(uploadId);
        await readBody(req);
        if (!mp) {
          res.writeHead(404);
          res.end();
          return;
        }
        const ordered = Array.from(mp.parts.entries())
          .sort(([a], [b]) => a - b)
          .map(([, b]) => b);
        const full = Buffer.concat(ordered);
        const etag = '"' + createHash("md5").update(full).digest("hex") + '"';
        objects.set(mp.key, {
          body: full,
          contentType: mp.contentType,
          lastModified: new Date(),
          etag,
        });
        multiparts.delete(uploadId);
        const xml = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>${xmlEscape(bucket)}</Bucket><Key>${xmlEscape(mp.key)}</Key><ETag>${etag}</ETag></CompleteMultipartUploadResult>`;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(xml);
        return;
      }

      // AbortMultipartUpload: DELETE /bucket/key?uploadId=ID
      if (method === "DELETE" && url.searchParams.has("uploadId")) {
        const uploadId = url.searchParams.get("uploadId")!;
        multiparts.delete(uploadId);
        abortedUploads.push(uploadId);
        res.writeHead(204);
        res.end();
        return;
      }

      // CopyObject: PUT /bucket/key with x-amz-copy-source
      if (method === "PUT" && req.headers["x-amz-copy-source"]) {
        const srcRaw = decodeURIComponent(String(req.headers["x-amz-copy-source"])).replace(/^\/+/, "");
        const srcParts = srcRaw.split("/");
        const srcKey = srcParts.slice(1).join("/");
        const srcObj = objects.get(srcKey);
        if (!srcObj) {
          res.writeHead(404, { "Content-Type": "application/xml" });
          res.end(`<Error><Code>NoSuchKey</Code></Error>`);
          return;
        }
        objects.set(key, {
          body: Buffer.from(srcObj.body),
          contentType: srcObj.contentType,
          lastModified: new Date(),
          etag: srcObj.etag,
        });
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(`<CopyObjectResult><ETag>${srcObj.etag}</ETag></CopyObjectResult>`);
        return;
      }

      // PutObject
      if (method === "PUT") {
        const buf = await readBody(req);
        const etag = '"' + createHash("md5").update(buf).digest("hex") + '"';
        objects.set(key, {
          body: buf,
          contentType: String(req.headers["content-type"] || "application/octet-stream"),
          lastModified: new Date(),
          etag,
        });
        res.writeHead(200, { ETag: etag });
        res.end();
        return;
      }

      // HeadObject
      if (method === "HEAD") {
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Length": String(obj.body.byteLength),
          "Content-Type": obj.contentType,
          "Last-Modified": obj.lastModified.toUTCString(),
          ETag: obj.etag,
          "Accept-Ranges": "bytes",
        });
        res.end();
        return;
      }

      // GetObject (with Range support)
      if (method === "GET") {
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404, { "Content-Type": "application/xml" });
          res.end(`<Error><Code>NoSuchKey</Code></Error>`);
          return;
        }
        const rangeHeader = req.headers.range;
        if (rangeHeader) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(String(rangeHeader));
          const total = obj.body.byteLength;
          const start = m ? Number(m[1]) : -1;
          const end = m && m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
          if (!m || start < 0 || start >= total || end < start) {
            res.writeHead(416, { "Content-Range": `bytes */${total}` });
            res.end();
            return;
          }
          const slice = obj.body.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Type": obj.contentType,
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Accept-Ranges": "bytes",
            "Last-Modified": obj.lastModified.toUTCString(),
            ETag: obj.etag,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          "Content-Type": obj.contentType,
          "Content-Length": String(obj.body.byteLength),
          "Accept-Ranges": "bytes",
          "Last-Modified": obj.lastModified.toUTCString(),
          ETag: obj.etag,
        });
        res.end(obj.body);
        return;
      }

      // DeleteObject
      if (method === "DELETE") {
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });

  return { server, objects, multiparts, abortedUploads };
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function readWebStream(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

describe("R2-only binary project documents", () => {
  const mock = createMockR2Server();
  let endpoint = "";
  let vaultRoot = "";
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CORE_REPLICATION_ROLE",
    "BACKSTEROS_R2_BUCKET",
    "BACKSTEROS_R2_ENDPOINT",
    "BACKSTEROS_R2_ACCESS_KEY_ID",
    "BACKSTEROS_R2_SECRET_ACCESS_KEY",
    "BACKSTEROS_R2_REGION",
    "BACKSTEROS_R2_ONLY_BINARY_DOCUMENTS",
    "BACKSTEROS_R2_UPLOAD_TEMP_SPOOL",
    "BACKSTEROS_VAULT_PATH",
  ];

  before(async () => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    await new Promise<void>((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
    const addr = mock.server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind mock R2");
    endpoint = `http://127.0.0.1:${addr.port}`;
    vaultRoot = await mkdtemp(path.join(os.tmpdir(), "backsteros-r2-only-test-"));
    setVaultPathCache(vaultRoot);
  });

  beforeEach(() => {
    mock.objects.clear();
    mock.multiparts.clear();
    mock.abortedUploads.length = 0;
    process.env.CORE_REPLICATION_ROLE = "cloud";
    process.env.BACKSTEROS_R2_BUCKET = "test-bucket";
    process.env.BACKSTEROS_R2_ENDPOINT = endpoint;
    process.env.BACKSTEROS_R2_ACCESS_KEY_ID = "test-key";
    process.env.BACKSTEROS_R2_SECRET_ACCESS_KEY = "test-secret";
    process.env.BACKSTEROS_R2_REGION = "auto";
    process.env.BACKSTEROS_R2_ONLY_BINARY_DOCUMENTS = "1";
    process.env.BACKSTEROS_R2_UPLOAD_TEMP_SPOOL = "0";
    process.env.BACKSTEROS_VAULT_PATH = vaultRoot;
  });

  after(async () => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    setVaultPathCache(null);
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    await rm(vaultRoot, { recursive: true, force: true });
  });

  it("gates R2-only mode behind cloud-only flag (default OFF) and binary project doc scope", () => {
    assert.equal(isR2OnlyBinaryDocumentsFlagEnabled({}), false);
    assert.equal(isR2UploadTempSpoolFallbackEnabled({}), false);
    assert.equal(
      isCloudR2OnlyBinaryDocumentsEnabled({
        CORE_REPLICATION_ROLE: "local",
        BACKSTEROS_R2_ONLY_BINARY_DOCUMENTS: "1",
        BACKSTEROS_R2_BUCKET: "b",
        BACKSTEROS_R2_ENDPOINT: endpoint,
        BACKSTEROS_R2_ACCESS_KEY_ID: "k",
        BACKSTEROS_R2_SECRET_ACCESS_KEY: "s",
      }),
      false,
    );
    assert.equal(isCloudR2OnlyBinaryDocumentsEnabled(process.env), true);

    // Scope: only non-Markdown files under Projects/*/Documents/
    assert.equal(isBinaryProjectDocumentStorageKey("Projects/OS/Documents/spec.pdf"), true);
    assert.equal(isBinaryProjectDocumentStorageKey("Projects/OS/Documents/nested/photo.png"), true);
    assert.equal(isBinaryProjectDocumentStorageKey("Projects/OS/Documents/notes.md"), false);
    assert.equal(isBinaryProjectDocumentStorageKey("Projects/OS/Codebase/app.ts"), false);
    assert.equal(isBinaryProjectDocumentStorageKey("Letters/2026/L-1.pdf"), false);
    assert.equal(isBinaryProjectDocumentStorageKey("Spaces/Home/doc.pdf"), false);
    assert.equal(isBinaryProjectDocumentStorageKey("Journal/2026-12-31.md"), false);
    assert.equal(isBinaryProjectDocumentStorageKey(".backsteros/meta.json"), false);
    assert.equal(isR2OnlyStorageKey("Projects/OS/Documents/spec.pdf"), true);
    assert.equal(isR2OnlyStorageKey("Projects/OS/Documents/notes.md"), false);
  });

  it("streams small uploads directly to R2 with zero disk copy, and downloads with Range support", async () => {
    const key = "Projects/OS/Documents/hello.pdf";
    const payload = Buffer.from("%PDF-1.4\nHello R2-only world!\n");
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    const stored = await putObjectStream(
      key,
      Readable.from([payload.subarray(0, 10), payload.subarray(10)]),
      "application/pdf",
      1024 * 1024,
    );
    assert.equal(stored.byteSize, payload.byteLength);
    assert.equal(stored.checksum, expectedSha);

    // Zero disk copy on cloud vault
    assert.equal(await fileExists(path.join(vaultRoot, key)), false);
    assert.ok(mock.objects.has(key));

    // Full download streams from R2 without rehydrating disk
    const full = await getObjectStream(key);
    assert.equal(full.statusCode, 200);
    assert.equal(full.source, "r2");
    assert.equal(full.acceptRanges, "bytes");
    assert.deepEqual(await readWebStream(full.stream), payload);
    assert.equal(await fileExists(path.join(vaultRoot, key)), false);

    // Partial Range request (206)
    const partial = await getObjectStream(key, { range: "bytes=0-7" });
    assert.equal(partial.statusCode, 206);
    assert.equal(partial.contentLength, 8);
    assert.equal(partial.contentRange, `bytes 0-7/${payload.byteLength}`);
    assert.deepEqual(await readWebStream(partial.stream), payload.subarray(0, 8));

    // Out-of-bounds Range request (416)
    await assert.rejects(
      () => getObjectStream(key, { range: "bytes=9999-10000" }),
      (err: unknown) =>
        err instanceof RangeNotSatisfiableError && err.totalSize === payload.byteLength,
    );

    // Metadata check hashes from R2 stream without rehydrating disk
    const meta = await getObjectFileMetadata(key);
    assert.equal(meta.byteSize, payload.byteLength);
    assert.equal(meta.checksum, expectedSha);
    assert.equal(await fileExists(path.join(vaultRoot, key)), false);
  });

  it("streams large uploads via R2 multipart upload and aborts cleanly on oversize", async () => {
    const key = "Projects/OS/Documents/large.bin";
    const payload = Buffer.alloc(6500, 0xab);
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    const res = await putR2ObjectStream(
      key,
      Readable.from([payload.subarray(0, 3000), payload.subarray(3000)]),
      "application/octet-stream",
      { maxBytes: 10000, rejectEmpty: true, partSizeBytes: 2048 },
    );
    assert.equal(res.multipart, true);
    assert.equal(res.byteSize, 6500);
    assert.equal(res.checksum, expectedSha);
    assert.deepEqual(mock.objects.get(key)?.body, payload);
    assert.equal(await fileExists(path.join(vaultRoot, key)), false);

    // Oversize triggers AbortMultipartUpload
    await assert.rejects(
      () =>
        putR2ObjectStream(
          "Projects/OS/Documents/too-big.bin",
          Readable.from([Buffer.alloc(3000, 1), Buffer.alloc(3000, 2)]),
          "application/octet-stream",
          { maxBytes: 4000, partSizeBytes: 2048 },
        ),
      /exceeds 4000 bytes/,
    );
    assert.equal(mock.abortedUploads.length, 1);
    assert.equal(mock.objects.has("Projects/OS/Documents/too-big.bin"), false);
  });

  it("supports temp-spool fallback flag without leaving any permanent vault disk copy", async () => {
    process.env.BACKSTEROS_R2_UPLOAD_TEMP_SPOOL = "1";
    const key = "Projects/OS/Documents/fallback.bin";
    const payload = Buffer.from("temp-spool-fallback-bytes");
    const stored = await putObjectStream(
      key,
      Readable.from([payload]),
      "application/octet-stream",
      1024 * 1024,
    );
    assert.equal(stored.byteSize, payload.byteLength);
    assert.deepEqual(mock.objects.get(key)?.body, payload);
    assert.equal(await fileExists(path.join(vaultRoot, key)), false);
  });

  it("keeps evictLocalObject local-only while deleteObject removes from R2", async () => {
    const key = "Projects/OS/Documents/evict-me.pdf";
    const abs = path.join(vaultRoot, key);
    const payload = Buffer.from("pdf-bytes");

    // Seed both R2 and local disk
    await putObject(key, payload, "application/pdf", vaultRoot);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, payload);
    assert.equal(await fileExists(abs), true);
    assert.equal(mock.objects.has(key), true);

    // Evict local only -> disk gone, R2 still intact
    const evicted = await evictLocalObject(key, vaultRoot);
    assert.equal(evicted, true);
    assert.equal(await fileExists(abs), false);
    assert.equal(mock.objects.has(key), true);
    assert.deepEqual((await getObject(key, vaultRoot)).bytes, payload);

    // Normal delete -> removes from R2 as well
    await deleteObject(key, vaultRoot);
    assert.equal(mock.objects.has(key), false);
  });

  it("handles R2-aware moveObject and renameProjectR2Documents without local copies", async () => {
    const fromKey = "Projects/ALPHA/Documents/a.pdf";
    const toKey = "Projects/ALPHA/Documents/renamed.pdf";
    const payload = Buffer.from("move-and-rename-bytes");

    await putObject(fromKey, payload, "application/pdf", vaultRoot);
    assert.equal(await fileExists(path.join(vaultRoot, fromKey)), false);

    // Move within project
    await moveObject(fromKey, toKey, vaultRoot);
    assert.equal(mock.objects.has(fromKey), false);
    assert.deepEqual(mock.objects.get(toKey)?.body, payload);

    // Rename project key ALPHA -> BETA
    const moved = await renameProjectR2Documents("ALPHA", "BETA", [toKey]);
    assert.equal(moved.length, 1);
    assert.equal(moved[0]?.from, toKey);
    assert.equal(moved[0]?.to, "Projects/BETA/Documents/renamed.pdf");
    assert.equal(mock.objects.has(toKey), false);
    assert.deepEqual(
      mock.objects.get("Projects/BETA/Documents/renamed.pdf")?.body,
      payload,
    );
  });

  it("handles replication manifest, R2 reads, Mac pushes to R2, and never deletes R2 on vault delete", async () => {
    const key = "Projects/OS/Documents/sync-test.pdf";
    const payload = Buffer.from("mac-to-cloud-r2-sync");
    const sha = createHash("sha256").update(payload).digest("hex");

    // Mac pushes binary doc to cloud via stream -> goes straight to R2, zero cloud disk copy
    const pushRes = await applyVaultFileStream(vaultRoot, {
      path: key,
      mtimeMs: Date.now() + 5000,
      stream: Readable.toWeb(Readable.from([payload])) as ReadableStream<Uint8Array>,
      expectedChecksum: sha,
      expectedSize: payload.byteLength,
    });
    assert.equal(pushRes, "applied");
    assert.equal(await fileExists(path.join(vaultRoot, key)), false);
    assert.deepEqual(mock.objects.get(key)?.body, payload);

    // Cloud manifest includes R2-only doc even though disk list is empty
    const manifest = mergeR2OnlyDocumentsIntoManifest(
      [{ relativePath: "Projects/OS/Documents/readme.md", size: 10, mtimeMs: 1000 }],
      [
        { storageKey: key, byteSize: payload.byteLength, updatedAtMs: 2000 },
        { storageKey: "Projects/OS/Documents/readme.md", byteSize: 99, updatedAtMs: 3000 },
        { storageKey: "Letters/2026/L-1.pdf", byteSize: 50, updatedAtMs: 3000 },
        { storageKey: "Projects/OS/Documents/empty.pdf", byteSize: 0, updatedAtMs: 3000 },
      ],
    );
    assert.deepEqual(
      manifest.map((f) => f.relativePath),
      ["Projects/OS/Documents/readme.md", key],
    );

    // Cloud serves R2-only doc via raw stream and legacy base64 without touching disk
    const streamRes = await readVaultFileStream(vaultRoot, key);
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.headers.get("X-Vault-Transfer"), "raw");
    assert.deepEqual(Buffer.from(await streamRes.arrayBuffer()), payload);

    const b64Res = await readVaultMarkdownBase64(vaultRoot, key);
    assert.deepEqual(Buffer.from(b64Res.contentBase64, "base64"), payload);

    // Legacy base64 push also writes straight to R2
    const payload2 = Buffer.from("mac-to-cloud-v2-base64");
    const putRes = await applyVaultFilePut(vaultRoot, {
      path: key,
      mtimeMs: Date.now() + 10_000,
      contentBase64: payload2.toString("base64"),
    });
    assert.equal(putRes, "applied");
    assert.deepEqual(mock.objects.get(key)?.body, payload2);
    assert.equal(await fileExists(path.join(vaultRoot, key)), false);

    // applyVaultFileDelete never deletes R2 object
    await applyVaultFileDelete(vaultRoot, key);
    assert.equal(mock.objects.has(key), true);
  });

  it("parses HTTP Range headers accurately", () => {
    assert.deepEqual(parseByteRange("bytes=0-9", 100), { start: 0, end: 9 });
    assert.deepEqual(parseByteRange("bytes=90-", 100), { start: 90, end: 99 });
    assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
    assert.throws(() => parseByteRange("bytes=100-105", 100), RangeNotSatisfiableError);
    assert.throws(() => parseByteRange("bytes=20-10", 100), RangeNotSatisfiableError);
  });

  it("dry-run verifier reports matches, mismatches, and missing R2 objects without touching disk", async () => {
    const vRoot = await mkdtemp(path.join(os.tmpdir(), "backsteros-verifier-test-"));
    try {
      const mkLocal = async (rel: string, content: string) => {
        const abs = path.join(vRoot, rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, content);
        return {
          bytes: Buffer.from(content),
          sha: createHash("sha256").update(content).digest("hex"),
        };
      };

      const okDoc = await mkLocal("Projects/OS/Documents/ok.pdf", "exact-match");
      const missingDoc = await mkLocal("Projects/OS/Documents/missing.pdf", "only-on-disk");
      const mismatchDoc = await mkLocal("Projects/OS/Documents/mismatch.pdf", "local-version");
      const dbMismatchDoc = await mkLocal("Projects/OS/Documents/db-drift.pdf", "disk-and-r2-same");
      await mkLocal("Projects/OS/Documents/ignored.md", "# markdown ignored");

      const r2Map = new Map<string, Buffer>([
        ["Projects/OS/Documents/ok.pdf", okDoc.bytes],
        ["Projects/OS/Documents/mismatch.pdf", Buffer.from("r2-different")],
        ["Projects/OS/Documents/db-drift.pdf", dbMismatchDoc.bytes],
        ["Projects/OS/Documents/r2-only.pdf", Buffer.from("lives-only-in-r2")],
      ]);
      const r2OnlySha = createHash("sha256").update("lives-only-in-r2").digest("hex");

      const summary = await verifyR2BinaryProjectDocuments({
        vaultRoot: vRoot,
        dbRows: [
          { id: "1", storageKey: "Projects/OS/Documents/ok.pdf", byteSize: okDoc.bytes.length, checksum: okDoc.sha },
          { id: "2", storageKey: "Projects/OS/Documents/missing.pdf", byteSize: missingDoc.bytes.length, checksum: missingDoc.sha },
          { id: "3", storageKey: "Projects/OS/Documents/mismatch.pdf", byteSize: mismatchDoc.bytes.length, checksum: mismatchDoc.sha },
          { id: "4", storageKey: "Projects/OS/Documents/db-drift.pdf", byteSize: dbMismatchDoc.bytes.length, checksum: "0".repeat(64) },
          { id: "5", storageKey: "Projects/OS/Documents/r2-only.pdf", byteSize: 16, checksum: r2OnlySha },
          { id: "6", storageKey: "Projects/OS/Documents/r2-only-gone.pdf", byteSize: 20, checksum: "a".repeat(64) },
        ],
        readR2Stream: async (key) => {
          const b = r2Map.get(key);
          return b ? { body: Readable.from([b]), contentLength: b.byteLength } : null;
        },
      });

      assert.equal(summary.dryRun, true);
      assert.equal(summary.scannedLocalBinaryDocs, 4);
      assert.equal(summary.verifiedMatch, 1);
      assert.equal(summary.missingInR2, 1);
      assert.equal(summary.r2Mismatch, 1);
      assert.equal(summary.dbMismatch, 1);
      assert.equal(summary.r2OnlyPresent, 1);
      assert.equal(summary.r2OnlyMissingInR2, 1);
      assert.equal(summary.reclaimableLocalBytes, okDoc.bytes.length);

      // Strictly read-only: local file still exists untouched
      assert.equal(await readFile(path.join(vRoot, "Projects/OS/Documents/ok.pdf"), "utf8"), "exact-match");
    } finally {
      await rm(vRoot, { recursive: true, force: true });
    }
  });

  it("incident fix (a): manifest merge never overrides an existing disk entry's mtime or size", () => {
    const disk = [
      { relativePath: "Projects/OS/Documents/on-disk.pdf", size: 100, mtimeMs: 1000 },
      { relativePath: "Projects/OS/Documents/size-differs.pdf", size: 100, mtimeMs: 1000 },
    ];
    const merged = mergeR2OnlyDocumentsIntoManifest(disk, [
      { storageKey: "Projects/OS/Documents/on-disk.pdf", byteSize: 100, updatedAtMs: 9000 },
      { storageKey: "Projects/OS/Documents/size-differs.pdf", byteSize: 250, updatedAtMs: 9000 },
      { storageKey: "Projects/OS/Documents/r2-only.pdf", byteSize: 42, updatedAtMs: 5000 },
    ]);
    const byPath = new Map(merged.map((f) => [f.relativePath, f]));
    assert.deepEqual(byPath.get("Projects/OS/Documents/on-disk.pdf"), disk[0]);
    assert.deepEqual(byPath.get("Projects/OS/Documents/size-differs.pdf"), disk[1]);
    assert.deepEqual(byPath.get("Projects/OS/Documents/r2-only.pdf"), {
      relativePath: "Projects/OS/Documents/r2-only.pdf",
      size: 42,
      mtimeMs: 5000,
    });
  });

  it("incident fix (b): writes, replication pushes and moves never unlink an existing cloud disk copy", async () => {
    const seed = async (key: string, body: string) => {
      const abs = path.join(vaultRoot, key);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, body);
      return abs;
    };

    const putKey = "Projects/OS/Documents/keep-put.pdf";
    const putAbs = await seed(putKey, "old-put");
    await putObject(putKey, "new-put", "application/pdf", vaultRoot);
    assert.equal(await fileExists(putAbs), true, "putObject must keep disk copy");
    assert.equal(await readFile(putAbs, "utf8"), "old-put");

    const streamKey = "Projects/OS/Documents/keep-stream.pdf";
    const streamAbs = await seed(streamKey, "old-stream");
    await putObjectStream(streamKey, Readable.from([Buffer.from("new-stream")]), "application/pdf", 1024 * 1024);
    assert.equal(await fileExists(streamAbs), true, "putObjectStream must keep disk copy");

    process.env.BACKSTEROS_R2_UPLOAD_TEMP_SPOOL = "1";
    const spoolKey = "Projects/OS/Documents/keep-spool.pdf";
    const spoolAbs = await seed(spoolKey, "old-spool");
    await putObjectStream(spoolKey, Readable.from([Buffer.from("new-spool")]), "application/pdf", 1024 * 1024);
    assert.equal(await fileExists(spoolAbs), true, "temp-spool fallback must keep disk copy");
    process.env.BACKSTEROS_R2_UPLOAD_TEMP_SPOOL = "0";

    const pushKey = "Projects/OS/Documents/keep-push.pdf";
    const pushAbs = await seed(pushKey, "old-push");
    const pushed = Buffer.from("mac-push-bytes");
    await applyVaultFilePut(vaultRoot, {
      path: pushKey,
      mtimeMs: Date.now() + 60_000,
      contentBase64: pushed.toString("base64"),
    });
    assert.equal(await fileExists(pushAbs), true, "replication base64 push must keep disk copy");

    const streamPushKey = "Projects/OS/Documents/keep-stream-push.pdf";
    const streamPushAbs = await seed(streamPushKey, "old-stream-push");
    await applyVaultFileStream(vaultRoot, {
      path: streamPushKey,
      mtimeMs: Date.now() + 60_000,
      stream: Readable.toWeb(Readable.from([Buffer.from("mac-stream-push")])) as ReadableStream<Uint8Array>,
    });
    assert.equal(await fileExists(streamPushAbs), true, "replication stream push must keep disk copy");

    const moveFrom = "Projects/OS/Documents/keep-move.pdf";
    const moveAbs = await seed(moveFrom, "move-bytes");
    await putObject(moveFrom, "move-bytes", "application/pdf", vaultRoot);
    await writeFile(moveAbs, "move-bytes");
    await moveObject(moveFrom, "Projects/OS/Documents/keep-move-renamed.pdf", vaultRoot);
    assert.equal(await fileExists(moveAbs), true, "moveObject must not unlink the source disk copy");

    // Explicit eviction stays available as a separate, manual-only function.
    assert.equal(await evictLocalObject(putKey, vaultRoot), true);
    assert.equal(await fileExists(putAbs), false);
    assert.equal(mock.objects.has(putKey), true);
  });

  it("incident fix (b): replication DELETE on cloud does not unlink an R2-only disk copy", async () => {
    const key = "Projects/OS/Documents/keep-delete.pdf";
    const abs = path.join(vaultRoot, key);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, "disk-copy");
    await putObject(key, "disk-copy", "application/pdf", vaultRoot);
    process.env.CORE_REPLICATION_PEER_URL = "http://127.0.0.1:9";
    process.env.CORE_REPLICATION_SECRET = "test-secret";
    try {
      const result = await applyVaultFileDelete(vaultRoot, key);
      assert.equal(result, "skipped");
      assert.equal(await fileExists(abs), true);
      assert.equal(mock.objects.has(key), true);
    } finally {
      delete process.env.CORE_REPLICATION_PEER_URL;
      delete process.env.CORE_REPLICATION_SECRET;
    }
  });

  it("incident fix (c): cloud skips bounce-back peer pulls for R2-only files it already holds", async () => {
    const key = "Projects/OS/Documents/bounce.pdf";
    process.env.CORE_REPLICATION_PEER_URL = "http://127.0.0.1:9";
    process.env.CORE_REPLICATION_SECRET = "test-secret";
    try {
      // Not in R2 -> nothing to protect, pull allowed.
      assert.equal(await cloudShouldSkipPeerVaultPull(key), false);
      await putObject(key, "bounce-bytes", "application/pdf", vaultRoot);
      // In R2 and no DB row -> skip the bounce-back pull.
      assert.equal(await cloudShouldSkipPeerVaultPull(key), true);
      // Non-binary / out-of-scope paths are never skipped.
      assert.equal(await cloudShouldSkipPeerVaultPull("Projects/OS/Documents/notes.md"), false);
      // Local role never skips.
      process.env.CORE_REPLICATION_ROLE = "local";
      assert.equal(await cloudShouldSkipPeerVaultPull(key), false);
    } finally {
      process.env.CORE_REPLICATION_ROLE = "cloud";
      delete process.env.CORE_REPLICATION_PEER_URL;
      delete process.env.CORE_REPLICATION_SECRET;
    }
  });

  it("prerequisite fix: R2-only entries stay in cloud manifest and remain readable even when all R2-only flags are OFF", async () => {
    // Upload a binary project doc and a Journal + Spaces md file while Phase 2 flag is ON (so none exist on cloud disk).
    process.env.BACKSTEROS_R2_ONLY_ALL_VAULT_DATA = "1";
    const binKey = "Projects/OS/Documents/r2-only-survives-flag-off.pdf";
    const journalKey = "Journal/2026-12-31.md";
    const spaceKey = "Spaces/Engineering/r2-only-note.md";
    try {
      await putObject(binKey, "pdf-bytes-flag-off", "application/pdf", vaultRoot);
      await putObject(journalKey, "# Journal entry", "text/markdown; charset=utf-8", vaultRoot);
      await putObject(spaceKey, "# Space note", "text/markdown; charset=utf-8", vaultRoot);
    } finally {
      delete process.env.BACKSTEROS_R2_ONLY_ALL_VAULT_DATA;
    }
    // Now turn BOTH flags OFF.
    const prevBin = process.env.BACKSTEROS_R2_ONLY_BINARY_DOCUMENTS;
    process.env.BACKSTEROS_R2_ONLY_BINARY_DOCUMENTS = "0";
    process.env.BACKSTEROS_R2_ONLY_ALL_VAULT_DATA = "0";
    try {
      assert.equal(isCloudR2OnlyBinaryDocumentsEnabled(), false);
      assert.equal(isCloudR2OnlyAllVaultDataEnabled(), false);
      // Manifest merge includes all R2-only vault entries by default without overriding disk mtime.
      const diskFile = { relativePath: "Spaces/Engineering/on-disk.md", size: 10, mtimeMs: 111111 };
      const merged = mergeR2OnlyDocumentsIntoManifest([diskFile], [
        { storageKey: diskFile.relativePath, byteSize: 99, updatedAtMs: 999999 },
        { storageKey: binKey, byteSize: 18, updatedAtMs: 222222 },
        { storageKey: journalKey, byteSize: 15, updatedAtMs: 333333 },
        { storageKey: spaceKey, byteSize: 12, updatedAtMs: 444444 },
      ]);
      assert.deepEqual(merged.find((f) => f.relativePath === diskFile.relativePath), diskFile);
      assert.ok(merged.find((f) => f.relativePath === binKey));
      assert.ok(merged.find((f) => f.relativePath === journalKey));
      assert.ok(merged.find((f) => f.relativePath === spaceKey));
      // Replication reads still fall back to R2 when disk copy is missing and flags are OFF.
      const readMd = await readVaultMarkdownBase64(vaultRoot, journalKey);
      assert.equal(Buffer.from(readMd.contentBase64, "base64").toString("utf8"), "# Journal entry");
      const readStream = await readVaultFileStream(vaultRoot, binKey);
      assert.equal(readStream.status, 200);
      assert.equal(await readStream.text(), "pdf-bytes-flag-off");
      // Neither fallback read rehydrated cloud disk.
      assert.equal(await fileExists(path.join(vaultRoot, binKey)), false);
      assert.equal(await fileExists(path.join(vaultRoot, journalKey)), false);
      // listCloudVaultManifestFiles is exported and callable (smoke-check type).
      assert.equal(typeof listCloudVaultManifestFiles, "function");
    } finally {
      process.env.BACKSTEROS_R2_ONLY_BINARY_DOCUMENTS = prevBin;
      delete process.env.BACKSTEROS_R2_ONLY_ALL_VAULT_DATA;
    }
  });

  it("phase 2: gates R2-only all-vault-data scope behind cloud-only flag and excludes Codebase and replication state", () => {
    const baseEnv = {
      BACKSTEROS_R2_BUCKET: "b",
      BACKSTEROS_R2_ENDPOINT: "https://example.r2.cloudflarestorage.com",
      BACKSTEROS_R2_ACCESS_KEY_ID: "k",
      BACKSTEROS_R2_SECRET_ACCESS_KEY: "s",
    };
    assert.equal(isR2OnlyAllVaultDataFlagEnabled(baseEnv), false);
    assert.equal(isCloudR2OnlyAllVaultDataEnabled({ ...baseEnv, CORE_REPLICATION_ROLE: "cloud" }), false);
    assert.equal(isCloudR2OnlyAllVaultDataEnabled({ ...baseEnv, CORE_REPLICATION_ROLE: "local", BACKSTEROS_R2_ONLY_ALL_VAULT_DATA: "1" }), false);
    const cloudAll = { ...baseEnv, CORE_REPLICATION_ROLE: "cloud", BACKSTEROS_R2_ONLY_ALL_VAULT_DATA: "1" };
    assert.equal(isCloudR2OnlyAllVaultDataEnabled(cloudAll), true);
    const inScope = [
      "Letters/2026/12/2026-12-31 - Tax.pdf",
      "Spaces/Engineering/Architecture.md",
      "Journal/2026-12-31.md",
      "Projects/OS/Documents/spec.md",
      "Projects/OS/Documents/deck.pdf",
      "Projects/OS/Updates/2026-12-31.md",
      ".backsteros/avatars/contact-1.png",
      ".backsteros/attachments/tasks/t1/img.png",
      ".backsteros/space-covers/s1.webp",
      ".backsteros/finance-imports/acc/import.csv",
    ];
    for (const k of inScope) {
      assert.equal(isInR2AllVaultDataScope(k), true, `expected in scope: ${k}`);
      assert.equal(isR2OnlyStorageKey(k, cloudAll), true, `expected R2-only: ${k}`);
    }
    const outOfScope = [
      "Projects/OS/Codebase/README.md",
      "Projects/OS/Codebase/src/index.ts",
      ".backsteros/replication/vault-manifest.json",
    ];
    for (const k of outOfScope) {
      assert.equal(isInR2AllVaultDataScope(k), false, `expected out of scope: ${k}`);
      assert.equal(isR2OnlyStorageKey(k, cloudAll), false, `expected NOT R2-only: ${k}`);
    }
  });

  it("phase 2: writes and reads Letters, Spaces, Journal, markdown, Updates, and .backsteros in R2-only mode with direct + temp-spool fallback and zero disk rehydration", async () => {
    process.env.BACKSTEROS_R2_ONLY_ALL_VAULT_DATA = "1";
    try {
      const cases = [
        { key: "Letters/2026/12/2026-12-31 - Smoke.pdf", body: "%PDF-1.4 smoke", ct: "application/pdf" },
        { key: "Spaces/Product/Roadmap.md", body: "# Roadmap\nR2 only", ct: "text/markdown; charset=utf-8" },
        { key: "Journal/2026-12-31.md", body: "# Dec 31\nAll in R2", ct: "text/markdown; charset=utf-8" },
        { key: "Projects/OS/Documents/notes.md", body: "# Notes\nMarkdown doc", ct: "text/markdown; charset=utf-8" },
        { key: "Projects/OS/Updates/2026-12-31.md", body: "# Update\nShipped", ct: "text/markdown; charset=utf-8" },
        { key: ".backsteros/avatars/u1.png", body: "PNGDATA", ct: "image/png" },
      ];
      for (const item of cases) {
        await putObject(item.key, item.body, item.ct, vaultRoot);
        assert.equal(await fileExists(path.join(vaultRoot, item.key)), false, `no disk copy for ${item.key}`);
        const got = await getObject(item.key, vaultRoot);
        assert.equal(got.body, item.body);
        assert.equal(await fileExists(path.join(vaultRoot, item.key)), false, `no rehydration for ${item.key}`);
        assert.equal(await reconcileObjectToPreferredKey(item.key, vaultRoot), false);
      }
      // Temp-spool fallback on putObject: writes temp file, uploads, deletes temp file, never touches vault disk.
      process.env.BACKSTEROS_R2_UPLOAD_TEMP_SPOOL = "1";
      const spoolKey = "Spaces/Product/Spooled.md";
      await putObject(spoolKey, "# Spooled", "text/markdown; charset=utf-8", vaultRoot);
      assert.equal(await fileExists(path.join(vaultRoot, spoolKey)), false);
      assert.equal((await getObject(spoolKey, vaultRoot)).body, "# Spooled");
      // Existing disk copy must NEVER be unlinked on write.
      const keepKey = "Journal/2026-12-30.md";
      const keepAbs = path.join(vaultRoot, keepKey);
      await mkdir(path.dirname(keepAbs), { recursive: true });
      await writeFile(keepAbs, "old-disk");
      await putObject(keepKey, "new-r2", "text/markdown; charset=utf-8", vaultRoot);
      assert.equal(await fileExists(keepAbs), true);
      // renameProjectR2Documents moves Documents/ and Updates/ and leaves Codebase/ untouched.
      await putObject("Projects/OLD/Documents/a.md", "doc", "text/markdown; charset=utf-8", vaultRoot);
      await putObject("Projects/OLD/Updates/u.md", "upd", "text/markdown; charset=utf-8", vaultRoot);
      mock.objects.set("Projects/OLD/Codebase/README.md", { body: Buffer.from("code"), contentType: "text/markdown", lastModified: new Date(), etag: "e" });
      await renameProjectR2Documents("OLD", "NEW");
      assert.equal(mock.objects.has("Projects/NEW/Documents/a.md"), true);
      assert.equal(mock.objects.has("Projects/NEW/Updates/u.md"), true);
      assert.equal(mock.objects.has("Projects/OLD/Codebase/README.md"), true);
      assert.equal(mock.objects.has("Projects/NEW/Codebase/README.md"), false);
    } finally {
      delete process.env.BACKSTEROS_R2_UPLOAD_TEMP_SPOOL;
      delete process.env.BACKSTEROS_R2_ONLY_ALL_VAULT_DATA;
    }
  });
});
