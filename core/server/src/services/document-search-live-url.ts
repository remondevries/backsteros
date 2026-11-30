/** Exact allowlisted test DB name — never live `backsteros`. */
export const ALLOWED_TEST_DATABASE_NAME = "backsteros_test";

/**
 * Query keys that can retarget the database or session in postgres.js /
 * libpq-style clients. `?database=` is merged into the startup message and
 * overwrites the path; `options` can set search_path and other GUCs.
 */
export const FORBIDDEN_TEST_DATABASE_URL_QUERY_KEYS = [
  "database",
  "db",
  "dbname",
  "options",
] as const;

/** Parse the database name from a Postgres URL (path segment only). */
export function databaseNameFromUrl(databaseUrl: string): string | null {
  try {
    const parsed = new URL(
      databaseUrl.replace(/^postgres(ql)?:\/\//, "http://"),
    );
    const name = decodeURIComponent(
      parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "",
    );
    return name || null;
  } catch {
    const match = databaseUrl.match(/\/([^\/\?\#]+)(?:[\?\#]|$)/);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  }
}

/** Query keys present on the URL (lowercased). */
export function databaseUrlQueryKeys(databaseUrl: string): string[] {
  try {
    const parsed = new URL(
      databaseUrl.replace(/^postgres(ql)?:\/\//, "http://"),
    );
    return [...parsed.searchParams.keys()].map((key) => key.toLowerCase());
  } catch {
    const q = databaseUrl.indexOf("?");
    if (q < 0) return [];
    const search = databaseUrl.slice(q + 1).split("#")[0] ?? "";
    return search
      .split("&")
      .map((part) => part.split("=")[0]?.trim().toLowerCase() ?? "")
      .filter(Boolean);
  }
}

export function forbiddenTestDatabaseUrlQueryKeys(
  databaseUrl: string,
): string[] {
  const present = new Set(databaseUrlQueryKeys(databaseUrl));
  return FORBIDDEN_TEST_DATABASE_URL_QUERY_KEYS.filter((key) =>
    present.has(key),
  );
}

/** True when DATABASE_URL points at the live local-core DB `backsteros`. */
export function isLiveBacksterosDatabaseUrl(databaseUrl: string): boolean {
  return databaseNameFromUrl(databaseUrl) === "backsteros";
}

/**
 * Allowlist: integration / destructive tests may only use path
 * `backsteros_test` with no query keys that retarget DB/session.
 */
export function isAllowedTestDatabaseUrl(databaseUrl: string): boolean {
  if (databaseNameFromUrl(databaseUrl) !== ALLOWED_TEST_DATABASE_NAME) {
    return false;
  }
  return forbiddenTestDatabaseUrlQueryKeys(databaseUrl).length === 0;
}

export function assertAllowedTestDatabaseUrl(databaseUrl: string): void {
  if (isAllowedTestDatabaseUrl(databaseUrl)) return;
  const name = databaseNameFromUrl(databaseUrl) || "<empty>";
  const forbidden = forbiddenTestDatabaseUrlQueryKeys(databaseUrl);
  if (forbidden.length > 0) {
    throw new Error(
      `Refusing test DATABASE_URL: query parameter(s) ${forbidden.join(", ")} can retarget the database or session. Use a plain …/${ALLOWED_TEST_DATABASE_NAME} URL with no database/db/dbname/options query settings.`,
    );
  }
  throw new Error(
    `Refusing to run against database '${name}'. Use ${ALLOWED_TEST_DATABASE_NAME} only (never live backsteros).`,
  );
}

/**
 * Hard-fail unless the already-open connection's `current_database()` is
 * exactly `backsteros_test`. Call before destructive test cleanup.
 * Pure name check — pass a mocked / probe name in unit tests; never connect
 * to live `backsteros` from tests.
 */
export function assertConnectedDatabaseIsTest(
  currentDatabase: string | null | undefined,
): void {
  const name = currentDatabase?.trim() || "";
  if (name === ALLOWED_TEST_DATABASE_NAME) return;
  throw new Error(
    `Refusing destructive test work: connected database is '${name || "<empty>"}', expected '${ALLOWED_TEST_DATABASE_NAME}'.`,
  );
}

/**
 * Query `select current_database()` via a postgres.js-like client, then
 * assert. Used by integration setup before mass deletes.
 */
export async function assertSqlClientConnectedToTestDatabase(input: {
  unsafe: (query: string) => Promise<unknown>;
}): Promise<string> {
  const rows = (await input.unsafe(
    "select current_database() as current_database",
  )) as Array<{ current_database?: string }>;
  const name =
    typeof rows[0]?.current_database === "string"
      ? rows[0].current_database
      : "";
  assertConnectedDatabaseIsTest(name);
  return name;
}
