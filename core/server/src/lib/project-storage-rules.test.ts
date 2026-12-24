import assert from "node:assert/strict";
import test from "node:test";

import { mapUsagePayload } from "./cloudflare-r2.js";
import {
  buildStorageHostname,
  classifyStorageAction,
  estimateMonthlyStorageCost,
  isValidBucketName,
  normalizeStorageSubdomain,
  storageActionClass,
  suggestBucketName,
  summarizeUsage,
} from "./project-storage-rules.js";

test("subdomains are lowercased, validated, and empty means the apex", () => {
  assert.equal(normalizeStorageSubdomain(" Files "), "files");
  assert.equal(normalizeStorageSubdomain("files.eu."), "files.eu");
  assert.equal(normalizeStorageSubdomain(""), "");
  assert.equal(normalizeStorageSubdomain("-files"), null);
  assert.equal(normalizeStorageSubdomain("files_eu"), null);
  assert.equal(normalizeStorageSubdomain("a..b"), null);
});

test("hostnames join the subdomain and the zone", () => {
  assert.equal(buildStorageHostname("files", "Example.com."), "files.example.com");
  assert.equal(buildStorageHostname("", "example.com"), "example.com");
});

test("bucket names follow R2's rules", () => {
  assert.ok(isValidBucketName("schotpoort-assets"));
  assert.ok(isValidBucketName("abc"));
  assert.ok(!isValidBucketName("ab"));
  assert.ok(!isValidBucketName("Upper"));
  assert.ok(!isValidBucketName("-dash"));
  assert.ok(!isValidBucketName("dash-"));
  assert.ok(!isValidBucketName("a".repeat(64)));
});

test("bucket name suggestions are valid slugs", () => {
  assert.equal(suggestBucketName("Schotpoort Assets"), "schotpoort-assets");
  assert.equal(suggestBucketName("Café & Co"), "cafe-co");
  assert.equal(suggestBucketName("X"), "x-storage");
  assert.equal(suggestBucketName("!!!"), "files-storage");
  assert.ok(isValidBucketName(suggestBucketName("a".repeat(80))));
});

test("request actions map to client meaning and billing class", () => {
  assert.equal(classifyStorageAction("PutObject"), "upload");
  assert.equal(classifyStorageAction("CompleteMultipartUpload"), "upload");
  assert.equal(classifyStorageAction("GetObject"), "download");
  assert.equal(classifyStorageAction("DeleteObject"), "delete");
  assert.equal(classifyStorageAction("ListObjectsV2"), "list");
  assert.equal(classifyStorageAction("PutBucketCors"), "other");
  assert.equal(storageActionClass("PutObject"), "A");
  assert.equal(storageActionClass("ListObjects"), "A");
  assert.equal(storageActionClass("GetObject"), "B");
  assert.equal(storageActionClass("HeadBucket"), "B");
  assert.equal(storageActionClass("DeleteObject"), "free");
});

test("monthly cost uses R2 Standard prices without the free tier", () => {
  assert.equal(
    estimateMonthlyStorageCost({ bytes: 100_000_000_000, classARequests: 1_000_000, classBRequests: 10_000_000 }),
    1.5 + 4.5 + 3.6,
  );
  assert.equal(estimateMonthlyStorageCost({ bytes: 0, classARequests: 0, classBRequests: 0 }), 0);
});

test("GraphQL usage rows become a sorted daily series and action totals", () => {
  const usage = mapUsagePayload({
    data: {
      viewer: {
        accounts: [
          {
            storage: [
              { max: { objectCount: 4, payloadSize: 900, metadataSize: 100 }, dimensions: { date: "2026-12-02" } },
              { max: { objectCount: 2, payloadSize: 400, metadataSize: 100 }, dimensions: { date: "2026-12-01" } },
            ],
            operations: [
              { sum: { requests: 3 }, dimensions: { actionType: "GetObject" } },
              { sum: { requests: 5 }, dimensions: { actionType: "PutObject" } },
              { sum: { requests: 2 }, dimensions: { actionType: "GetObject" } },
            ],
          },
        ],
      },
    },
  });
  assert.deepEqual(usage.days, [
    { date: "2026-12-01", bytes: 500, objects: 2 },
    { date: "2026-12-02", bytes: 1000, objects: 4 },
  ]);
  assert.deepEqual(usage.operations, [
    { action: "GetObject", requests: 5 },
    { action: "PutObject", requests: 5 },
  ]);
  assert.deepEqual(mapUsagePayload(null), { days: [], operations: [] });
});

test("usage summary reports the latest size, growth and request mix", () => {
  const summary = summarizeUsage(
    [
      { date: "2026-12-01", bytes: 500, objects: 2 },
      { date: "2026-12-02", bytes: 1500, objects: 5 },
    ],
    [
      { action: "PutObject", requests: 4 },
      { action: "GetObject", requests: 10 },
      { action: "DeleteObject", requests: 1 },
      { action: "ListObjectsV2", requests: 2 },
    ],
  );
  assert.equal(summary.bytes, 1500);
  assert.equal(summary.objects, 5);
  assert.equal(summary.bytesChange, 1000);
  assert.deepEqual(summary.requests, {
    uploads: 4,
    downloads: 10,
    deletes: 1,
    lists: 2,
    other: 0,
    classA: 6,
    classB: 10,
  });
  assert.equal(summary.windowDays, 30);
  assert.equal(summarizeUsage([], []).bytes, 0);
});

test("custom hostnames are normalized and validated", async () => {
  const { normalizeCustomHostname } = await import("./project-storage-rules.js");
  assert.equal(normalizeCustomHostname(" https://Files.Client.nl/path "), "files.client.nl");
  assert.equal(normalizeCustomHostname("client.nl."), "client.nl");
  assert.equal(normalizeCustomHostname("localhost"), null);
  assert.equal(normalizeCustomHostname("files.client.1"), null);
  assert.equal(normalizeCustomHostname("bad_host.nl"), null);
});

test("origin hostnames fold the custom hostname into one label", async () => {
  const { originHostnameFor, matchingZone } = await import("./project-storage-rules.js");
  assert.equal(originHostnameFor("files.client.nl", "lemo-design.com"), "files-client-nl.lemo-design.com");
  assert.equal(matchingZone("files.client.nl", ["client.nl", "other.nl"]), "client.nl");
  assert.equal(matchingZone("files.client.nl", ["lient.nl"]), null);
  assert.equal(matchingZone("a.b.client.nl", ["client.nl", "b.client.nl"]), "b.client.nl");
});

test("the proxy script routes the hostname to the origin through kamal-proxy", async () => {
  const { buildProxySetupScript } = await import("./project-storage-rules.js");
  const script = buildProxySetupScript({
    hostname: "files.client.nl",
    originHostname: "files-client-nl.lemo-design.com",
  });
  assert.match(script, /mkdir -p \/home\/deploy\/sites\/storage-files-client-nl\/nginx/);
  assert.match(script, /set \$origin files-client-nl\.lemo-design\.com;/);
  assert.match(script, /--target=storage-files-client-nl-nginx:80 --host=files\.client\.nl --tls/);
  assert.match(script, /return 200 "OK\\n";/);
});

test("the proxy script refuses a hostname another site already serves", async () => {
  const { buildProxySetupScript } = await import("./project-storage-rules.js");
  const script = buildProxySetupScript({
    hostname: "assets.schotpoort.nl",
    originHostname: "assets-schotpoort-nl.lemo-design.com",
  });
  const guard = script.indexOf("kamal-proxy list");
  assert.ok(guard > 0 && guard < script.indexOf("mkdir -p"), "guard runs before any change");
  assert.match(script, /awk -v host='assets\.schotpoort\.nl'/);
  assert.match(script, /"\$existing" != "storage-assets-schotpoort-nl"/);
  assert.match(script, /exit 3/);
});
