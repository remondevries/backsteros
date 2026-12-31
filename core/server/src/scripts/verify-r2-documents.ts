/**
 * Dry-run CLI verifier: streams local SHA-256 against R2 and Postgres checksums
 * for all binary project documents under Projects/{key}/Documents/.
 * Read-only: never modifies or deletes any local file, R2 object, or DB row.
 *
 * Usage:
 *   pnpm --filter @backsteros/server vault:verify-r2 [--json] [--concurrency=8] [--project=OS]
 */
import { and, eq, isNull } from "drizzle-orm";

import { db, sqlClient } from "../db/index.js";
import { documents } from "../db/schema.js";
import { isR2Configured } from "../lib/r2-object-store.js";
import { verifyR2BinaryProjectDocuments } from "../lib/r2-document-verifier.js";
import { resolveVaultPath } from "../lib/storage.js";

function parseArg(name: string): string | undefined {
  const prefix = "--" + name + "=";
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

async function main() {
  if (!isR2Configured()) {
    console.error("R2 is not configured in environment.");
    process.exit(1);
  }
  const vaultRoot = await resolveVaultPath();
  const jsonOut = process.argv.includes("--json");
  const concurrency = Number(parseArg("concurrency") ?? "8");
  const projectKeyFilter = parseArg("project");

  const rows = await db
    .select({
      id: documents.id,
      storageKey: documents.storageKey,
      byteSize: documents.byteSize,
      checksum: documents.checksum,
    })
    .from(documents)
    .where(
      and(
        eq(documents.type, "project"),
        eq(documents.kind, "document"),
        isNull(documents.deletedAt),
      ),
    );

  const summary = await verifyR2BinaryProjectDocuments({
    vaultRoot,
    dbRows: rows,
    concurrency: Number.isFinite(concurrency) ? concurrency : 8,
    projectKeyFilter,
  });

  if (jsonOut) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    const gb = (summary.reclaimableLocalBytes / (1024 ** 3)).toFixed(2);
    console.log("R2 Binary Project Document Verification (DRY RUN — read-only)");
    console.log("  Local binary docs scanned :", summary.scannedLocalBinaryDocs);
    console.log("  DB binary docs scanned    :", summary.scannedDbBinaryDocs);
    console.log("  Verified full match       :", summary.verifiedMatch);
    console.log("  Verified match (no DB row):", summary.verifiedMatchNoDbRow);
    console.log("  Reclaimable local bytes   :", summary.reclaimableLocalBytes, "(" + gb + " GiB)");
    console.log("  Missing in R2             :", summary.missingInR2);
    console.log("  R2 checksum/size mismatch :", summary.r2Mismatch);
    console.log("  DB checksum/size mismatch :", summary.dbMismatch);
    console.log("  R2-only present (verified):", summary.r2OnlyPresent);
    console.log("  R2-only missing in R2     :", summary.r2OnlyMissingInR2);
    console.log("  R2-only DB mismatch       :", summary.r2OnlyDbMismatch);
    console.log("  Errors                    :", summary.errors);
    if (summary.issues.length > 0) {
      console.log("\nIssues:");
      for (const issue of summary.issues) {
        console.log(
          "  -",
          issue.status,
          issue.storageKey,
          JSON.stringify({
            localSize: issue.localSize,
            r2Size: issue.r2Size,
            dbSize: issue.dbSize,
            detail: issue.detail,
          }),
        );
      }
    }
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await sqlClient.end({ timeout: 5 }).catch(() => {});
  });
