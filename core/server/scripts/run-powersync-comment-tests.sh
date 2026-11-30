#!/usr/bin/env bash
# OS-211: PowerSync comment save-path tests (email + task) for the default
# `pnpm test` / CI run. Brings up / reuses the Docker test DB and hard-fails
# unless DATABASE_URL is the allowlisted `backsteros_test` (no query retargets).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$SERVER_DIR/integration.env"
LIVE_DB_NAME="backsteros"
DEFAULT_TEST_DB_NAME="backsteros_test"

database_name_from_url() {
  local url="$1"
  node -e '
    const raw = process.argv[1] ?? "";
    let pathname = "";
    try { pathname = new URL(raw).pathname ?? ""; }
    catch {
      const match = raw.match(/\/([^\/\?\#]+)(?:[\?\#]|$)/);
      pathname = match ? `/${match[1]}` : "";
    }
    process.stdout.write((pathname.replace(/^\/+/, "").split("/")[0]) ?? "");
  ' "$url"
}

assert_allowed_test_db_url() {
  local url="$1"
  (
    cd "$SERVER_DIR"
    pnpm exec tsx -e '
      import { assertAllowedTestDatabaseUrl, databaseNameFromUrl } from "./src/services/document-search-live-url.ts";
      const url = process.argv[1] ?? "";
      assertAllowedTestDatabaseUrl(url);
      console.log("[powersync-comments] allowed test database:", databaseNameFromUrl(url));
    ' "$url"
  )
}

assert_connected_test_database() {
  local url="$1"
  (
    cd "$SERVER_DIR"
    DATABASE_URL="$url" pnpm exec tsx -e '
      import postgres from "postgres";
      import { assertConnectedDatabaseIsTest } from "./src/services/document-search-live-url.ts";
      const url = process.env.DATABASE_URL ?? "";
      const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 10 });
      void (async () => {
        try {
          const rows = await sql`select current_database() as current_database`;
          assertConnectedDatabaseIsTest(rows[0]?.current_database);
          console.log("[powersync-comments] connected current_database()=", rows[0]?.current_database);
        } finally {
          await sql.end({ timeout: 2 });
        }
      })().catch((error) => {
        console.error(error);
        process.exit(1);
      });
    '
  )
}

assert_not_live_db() {
  local url="$1"
  local db_name
  db_name="$(database_name_from_url "$url")"
  if [[ -z "$db_name" ]]; then
    echo "[powersync-comments] refusing: could not parse database name" >&2
    exit 1
  fi
  if [[ "$db_name" == "$LIVE_DB_NAME" ]]; then
    echo "[powersync-comments] refusing to run against live database '${LIVE_DB_NAME}'." >&2
    exit 1
  fi
  assert_allowed_test_db_url "$url"
}

if [[ -n "${INTEGRATION_DATABASE_URL:-}" ]]; then
  DATABASE_URL="$INTEGRATION_DATABASE_URL"
elif [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  set -a
  # Only pull DATABASE_URL from integration.env
  DATABASE_URL="$(
    node -e '
      const fs = require("node:fs");
      const text = fs.readFileSync(process.argv[1], "utf8");
      for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        if (line.slice(0, eq).trim() !== "DATABASE_URL") continue;
        let v = line.slice(eq + 1).trim();
        if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("'\''") && v.endsWith("'\''"))) v = v.slice(1, -1);
        process.stdout.write(v);
        break;
      }
    ' "$ENV_FILE"
  )"
  set +a
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "[powersync-comments] missing DATABASE_URL / INTEGRATION_DATABASE_URL / integration.env" >&2
  exit 1
fi

assert_not_live_db "$DATABASE_URL"
assert_connected_test_database "$DATABASE_URL"

echo "[powersync-comments] migrating test DB…"
(
  cd "$SERVER_DIR"
  DATABASE_URL="$DATABASE_URL" pnpm exec tsx --env-file-if-exists="$ENV_FILE" src/db/migrate.ts
)

echo "[powersync-comments] running save-path tests…"
(
  cd "$SERVER_DIR"
  unset CORE_REPLICATION_ROLE CORE_REPLICATION_PEER_URL CORE_REPLICATION_SECRET
  DATABASE_URL="$DATABASE_URL" \
    BACKSTEROS_INTEGRATION_TEST=1 \
    CORE_REPLICATION_RECONCILE=0 \
    POWERSYNC_JWT_SECRET="${POWERSYNC_JWT_SECRET:-test-powersync-jwt-secret-os213-do-not-use-live}" \
    POWERSYNC_AUDIENCE="${POWERSYNC_AUDIENCE:-backsteros-powersync}" \
    POWERSYNC_URL="${POWERSYNC_URL:-http://127.0.0.1:6001}" \
    pnpm exec tsx --env-file-if-exists="$ENV_FILE" --test \
      src/integration/powersync-email-threads.test.ts \
      src/integration/powersync-task-comments.test.ts \
      src/integration/powersync-agent-token.test.ts \
      src/integration/powersync-os214-lockout.test.ts \
      src/integration/powersync-0219-backfill.test.ts \
      src/integration/powersync-os214-scopes-bind.test.ts
)
