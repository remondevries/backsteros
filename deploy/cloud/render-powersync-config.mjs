/**
 * Write deploy/cloud/powersync.generated.yaml for the cloud PowerSync profile.
 * Defaults to Postgres bucket storage (OS-220). Set POWERSYNC_STORAGE_TYPE=mongodb
 * to render the legacy MongoDB bucket storage config for rollback.
 * Does not print secrets.
 *
 *   set -a && source deploy/cloud/.env && set +a
 *   node deploy/cloud/render-powersync-config.mjs [--out /path/to/file.yaml]
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const secret = process.env.POWERSYNC_JWT_SECRET?.trim();
const password = process.env.POWERSYNC_DB_PASSWORD?.trim();
const user = process.env.POSTGRES_USER?.trim() || "backsteros";
const db = process.env.POSTGRES_DB?.trim() || "backsteros";
const storageTypeRaw = (process.env.POWERSYNC_STORAGE_TYPE?.trim() || "postgresql").toLowerCase();

if (!secret) {
  console.error("POWERSYNC_JWT_SECRET is required");
  process.exit(1);
}
if (!password) {
  console.error("POWERSYNC_DB_PASSWORD is required (powersync_role password from db:powersync-setup)");
  process.exit(1);
}

let storageBlock;
if (storageTypeRaw === "mongodb" || storageTypeRaw === "mongo") {
  const mongoUri =
    process.env.POWERSYNC_STORAGE_URI?.trim() ||
    "mongodb://mongo:27017/powersync_storage?replicaSet=rs0&directConnection=true";
  storageBlock = ["storage:", "  type: mongodb", "  uri: " + mongoUri].join("\n");
} else if (storageTypeRaw === "postgresql" || storageTypeRaw === "postgres") {
  const storageUriEnv = process.env.POWERSYNC_STORAGE_URI?.trim();
  const storageUser = process.env.POWERSYNC_STORAGE_USER?.trim() || user;
  const storagePassword =
    process.env.POWERSYNC_STORAGE_PASSWORD?.trim() ||
    process.env.POSTGRES_PASSWORD?.trim();
  const storageDb = process.env.POWERSYNC_STORAGE_DB?.trim() || "powersync_storage";

  if (!storageUriEnv && !storagePassword) {
    console.error("POWERSYNC_STORAGE_PASSWORD or POSTGRES_PASSWORD (or POWERSYNC_STORAGE_URI) is required for Postgres bucket storage");
    process.exit(1);
  }

  const storageUri =
    storageUriEnv ||
    "postgresql://" + encodeURIComponent(storageUser) + ":" + encodeURIComponent(storagePassword) + "@postgres:5432/" + encodeURIComponent(storageDb);

  storageBlock = ["storage:", "  type: postgresql", "  uri: " + storageUri, "  sslmode: disable"].join("\n");
} else {
  console.error("Unsupported POWERSYNC_STORAGE_TYPE: " + storageTypeRaw + " (expected postgresql or mongodb)");
  process.exit(1);
}

const k = Buffer.from(secret).toString("base64url");
const uri = "postgresql://powersync_role:" + encodeURIComponent(password) + "@postgres:5432/" + db;

const yaml = [
  "# Generated. Do not commit.",
  "replication:",
  "  connections:",
  "    - type: postgresql",
  "      uri: " + uri,
  "      sslmode: disable",
  "",
  storageBlock,
  "",
  "sync_config:",
  "  path: /config/sync-config.yaml",
  "",
  "client_auth:",
  '  audience: ["backsteros-powersync"]',
  "  jwks:",
  "    keys:",
  "      - kty: oct",
  "        alg: HS256",
  "        kid: backsteros-powersync-1",
  "        k: " + k,
  "",
].join("\n");

const outFlagIdx = process.argv.indexOf("--out");
const out =
  outFlagIdx >= 0 && process.argv[outFlagIdx + 1]
    ? path.resolve(process.argv[outFlagIdx + 1])
    : path.join(dir, "powersync.generated.yaml");

// 0644, not 0600. The file sits under /root (mode 0700), so host users cannot
// traverse to it. The PowerSync container runs as non-root and cannot read 0600.
writeFileSync(out, yaml, { mode: 0o644 });
console.log("wrote " + out + " (storage: " + storageTypeRaw + ")");
