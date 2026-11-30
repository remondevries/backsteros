import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checksumForContent,
  documentContentEtag,
} from "../lib/storage.ts";
import {
  assertAllowedTestDatabaseUrl,
  assertConnectedDatabaseIsTest,
  assertSqlClientConnectedToTestDatabase,
  isAllowedTestDatabaseUrl,
  isLiveBacksterosDatabaseUrl,
} from "./document-search-live-url.ts";
import { decideBackfillStamp } from "./document-search-stamp.ts";

describe("isLiveBacksterosDatabaseUrl", () => {
  it("detects the live database name and ignores backsteros_test", () => {
    assert.equal(
      isLiveBacksterosDatabaseUrl(
        "postgresql://backsteros:x@127.0.0.1:5433/backsteros",
      ),
      true,
    );
    assert.equal(
      isLiveBacksterosDatabaseUrl(
        "postgresql://backsteros:x@127.0.0.1:5433/backsteros_test",
      ),
      false,
    );
    assert.equal(
      isLiveBacksterosDatabaseUrl(
        "postgresql://backsteros:x@127.0.0.1:5433/backsteros?sslmode=disable",
      ),
      true,
    );
  });
});

describe("isAllowedTestDatabaseUrl (allowlist)", () => {
  it("only accepts plain backsteros_test path", () => {
    assert.equal(
      isAllowedTestDatabaseUrl(
        "postgresql://backsteros:x@127.0.0.1:5433/backsteros_test",
      ),
      true,
    );
    assert.equal(
      isAllowedTestDatabaseUrl(
        "postgresql://backsteros:x@127.0.0.1:5433/backsteros_test?sslmode=disable",
      ),
      true,
    );
    assert.equal(
      isAllowedTestDatabaseUrl(
        "postgresql://backsteros:x@127.0.0.1:5433/backsteros",
      ),
      false,
    );
    assert.equal(
      isAllowedTestDatabaseUrl(
        "postgresql://backsteros:x@127.0.0.1:5433/other_db",
      ),
      false,
    );
    assert.throws(() =>
      assertAllowedTestDatabaseUrl(
        "postgresql://backsteros:x@127.0.0.1:5433/backsteros",
      ),
    );
  });

  it("refuses path backsteros_test with database/dbname/options query retargets", () => {
    const base = "postgresql://backsteros:x@127.0.0.1:5433/backsteros_test";
    // Non-existent probe names only — never connect to live backsteros.
    for (const query of [
      "database=backsteros",
      "database=probe_os214_nonexistent",
      "db=probe_os214_nonexistent",
      "dbname=probe_os214_nonexistent",
      "options=-csearch_path%3Dpg_catalog",
      "DATABASE=Backsteros",
    ]) {
      assert.equal(
        isAllowedTestDatabaseUrl(`${base}?${query}`),
        false,
        query,
      );
      assert.throws(
        () => assertAllowedTestDatabaseUrl(`${base}?${query}`),
        /query parameter|retarget/i,
        query,
      );
    }
  });
});

describe("assertConnectedDatabaseIsTest", () => {
  it("accepts backsteros_test and refuses other / probe names without connecting", () => {
    assertConnectedDatabaseIsTest("backsteros_test");
    assert.throws(() => assertConnectedDatabaseIsTest("backsteros"));
    assert.throws(() =>
      assertConnectedDatabaseIsTest("probe_os214_nonexistent"),
    );
    assert.throws(() => assertConnectedDatabaseIsTest(""));
  });

  it("mocked sql client refuses non-test current_database", async () => {
    await assert.rejects(
      () =>
        assertSqlClientConnectedToTestDatabase({
          unsafe: async () => [{ current_database: "backsteros" }],
        }),
      /connected database/i,
    );
    await assert.rejects(
      () =>
        assertSqlClientConnectedToTestDatabase({
          unsafe: async () => [
            { current_database: "probe_os214_nonexistent" },
          ],
        }),
      /connected database/i,
    );
    const name = await assertSqlClientConnectedToTestDatabase({
      unsafe: async () => [{ current_database: "backsteros_test" }],
    });
    assert.equal(name, "backsteros_test");
  });
});

describe("decideBackfillStamp", () => {
  it("stamps the document etag when vault bytes match", () => {
    const body = "---\ntype: knowledge\n---\n\n# Vault\n";
    const etag = documentContentEtag(body);
    assert.deepEqual(
      decideBackfillStamp({
        rowContentEtag: etag,
        rowChecksum: checksumForContent(body),
        body,
      }),
      { kind: "match", contentEtag: etag },
    );
  });

  it("repairs YAML-rewrite rows whose checksum matches the vault", () => {
    const original = "# Notes\nplain body\n";
    const vault = "---\ntype: knowledge\n---\n\n# Notes\nplain body\n";
    const decision = decideBackfillStamp({
      rowContentEtag: documentContentEtag(original),
      rowChecksum: checksumForContent(vault),
      body: vault,
    });
    assert.equal(decision.kind, "yamlRepair");
    assert.equal(decision.contentEtag, documentContentEtag(vault));
  });

  it("counts etag drift when bytes and checksum both disagree", () => {
    const rowBody = "# Old\n";
    const vault = "# New vault bytes\n";
    const decision = decideBackfillStamp({
      rowContentEtag: documentContentEtag(rowBody),
      rowChecksum: checksumForContent(rowBody),
      body: vault,
    });
    assert.deepEqual(decision, {
      kind: "etagDrift",
      contentEtag: documentContentEtag(vault),
    });
  });

  it("stamps the bytes hash when the document etag is null", () => {
    const body = "# No etag yet\n";
    assert.deepEqual(
      decideBackfillStamp({
        rowContentEtag: null,
        rowChecksum: null,
        body,
      }),
      { kind: "nullEtag", contentEtag: documentContentEtag(body) },
    );
  });
});
