/**
 * Shared Codebase-to-R2 exclusion and secret-scanning rules (OS-231 / OS-232).
 *
 * Implements Rules 1-9 from the Codebase R2 backfill:
 * 1. Dependencies, VCS & build output directories (even if tracked by git)
 * 2. Git ignore rules per repo (nested repos included), cached by HEAD + index mtime;
 *    .gitignore matching for non-Git folders; fail-closed if git listing fails
 * 3. Hidden paths (aligned with vault-plan.ts) with explicit dotfile & .github/ exceptions
 * 4. Large binary files (> 100 MB, binary detected from first 8 KB)
 * 5. Secrets by filename (case-insensitive) and secret directories
 * 6. Secrets by content (private-key headers, tokens/API keys, JWTs, URLs with passwords,
 *    quoted credential assignments, plus archive inspection) — run only on files being pushed
 * 7. Temporary imports (tmp-import/) and database dumps
 * 8. Non-regular files (symlinks/special), invalid UTF-8 / ambiguous paths (backslash/NUL)
 * 9. Held checksum-mismatch paths from OS-231 (left unchanged pending Remon's decision)
 */

import { execFile } from "node:child_process";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Rule 4: maximum size for binary files (100 MB decimal, matching OS-231). */
export const MAX_CODEBASE_BINARY_BYTES = 100_000_000;

/** Rule 4: bytes inspected to determine whether a file is binary. */
export const BINARY_PROBE_BYTES = 8 * 1024;

/** Rule 6: max bytes read into memory for text content secret scanning (2 MB). */
export const MAX_SECRET_SCAN_BYTES = 2 * 1024 * 1024;

const CODEBASE_KEY_RE = /^Projects\/[^/]+\/Codebase\/(.+)$/;

export function isCodebaseStorageKey(key: string): boolean {
  const normalized = key.replace(/\\/g, "/").replace(/^\/+/, "");
  return CODEBASE_KEY_RE.test(normalized);
}

/** Rule 1: excluded directory names at any depth. */
export const EXCLUDED_CODEBASE_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  "coverage",
  "target",
  ".cache",
  "Pods",
  "DerivedData",
]);

/** Rule 3: dotfile exceptions kept under Codebase. */
export const ALLOWED_CODEBASE_DOTFILES: ReadonlySet<string> = new Set([
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".editorconfig",
  ".env.example",
  ".dockerignore",
  ".prettierignore",
  ".prettierrc",
  ".eslintignore",
  ".eslintrc",
  ".eslintrc.json",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".stylelintrc",
  ".nvmrc",
  ".node-version",
  ".tool-versions",
  ".htaccess",
]);

/** Rule 3: hidden directory exceptions kept under Codebase. */
export const ALLOWED_CODEBASE_HIDDEN_DIRS: ReadonlySet<string> = new Set([
  ".github",
]);

/** Rule 5: directories whose entire contents are skipped as secrets (case-insensitive). */
export const SECRET_CODEBASE_DIRS: ReadonlySet<string> = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  "secrets",
  ".secrets",
]);

/** Rule 5: source-code extensions exempted from broad secret.* / credentials.* filename rules (still content-scanned). */
const SOURCE_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "php",
  "cs",
  "cpp",
  "cc",
  "c",
  "h",
  "hpp",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "htm",
  "md",
  "txt",
  "svg",
  "vue",
  "svelte",
  "astro",
  "sh",
  "bash",
  "zsh",
]);

/** Rule 9: the 19 checksum-mismatch paths from OS-231 held until Remon decides. */
export const HELD_CODEBASE_CHECKSUM_MISMATCH_PATHS: ReadonlySet<string> =
  new Set([
    "Projects/BOM/Codebase/README.md",
    "Projects/KF/Codebase/docs/hetzner-kifungo.md",
    "Projects/KF/Codebase/wp-content/plugins/admin-dashboard/AGENTS.md",
    "Projects/KO/Codebase/AGENTS.md",
    "Projects/KO/Codebase/README.md",
    "Projects/LDP/Codebase/AGENTS.md",
    "Projects/LDP/Codebase/docs/status-probes.md",
    "Projects/LDP/Codebase/monitoring/README.md",
    "Projects/PAM/Codebase/README.md",
    "Projects/PAM/Codebase/wp-content/plugins/admin-dashboard/AGENTS.md",
    "Projects/PAM/Codebase/wp-content/plugins/amazon-s3-and-cloudfront-pro/vendor/Aws3/CHANGELOG.md",
    "Projects/PAM/Codebase/wp-content/plugins/amazon-s3-and-cloudfront-pro/vendor/Gcp/brick/math/CHANGELOG.md",
    "Projects/PAM/Codebase/wp-content/plugins/amazon-s3-and-cloudfront-pro/vendor/Gcp/firebase/php-jwt/CHANGELOG.md",
    "Projects/PAM/Codebase/wp-content/plugins/amazon-s3-and-cloudfront-pro/vendor/Gcp/google/gax/CHANGELOG.md",
    "Projects/PAM/Codebase/wp-content/plugins/amazon-s3-and-cloudfront-pro/vendor/Gcp/guzzlehttp/guzzle/CHANGELOG.md",
    "Projects/PAM/Codebase/wp-content/plugins/amazon-s3-and-cloudfront-pro/vendor/Gcp/guzzlehttp/guzzle/UPGRADING.md",
    "Projects/PAM/Codebase/wp-content/plugins/amazon-s3-and-cloudfront-pro/vendor/Gcp/guzzlehttp/promises/CHANGELOG.md",
    "Projects/PAM/Codebase/wp-content/plugins/amazon-s3-and-cloudfront-pro/vendor/Gcp/guzzlehttp/psr7/CHANGELOG.md",
    "Projects/PAM/Codebase/wp-content/plugins/amazon-s3-and-cloudfront-pro/vendor/Gcp/monolog/monolog/CHANGELOG.md",
  ]);

export type PathExclusionResult =
  | { allowed: true }
  | { allowed: false; rule: string; reason: string };

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return "";
  return filename.slice(dot + 1).toLowerCase();
}

/** Rule 5: check if a file path matches secret filename or secret directory rules. */
export function matchSecretFilenameRule(
  codebaseRelativePath: string,
): string | null {
  const segments = codebaseRelativePath.split("/");
  const base = segments[segments.length - 1] ?? "";
  const lower = base.toLowerCase();
  const dirSegments = segments.slice(0, -1);

  for (let i = 0; i < dirSegments.length; i++) {
    const segLower = dirSegments[i]!.toLowerCase();
    if (SECRET_CODEBASE_DIRS.has(segLower)) {
      return "secret_dir:" + dirSegments[i];
    }
    if (
      segLower === ".kamal" &&
      i === dirSegments.length - 1 &&
      lower.startsWith("secrets")
    ) {
      return "kamal_secrets";
    }
  }

  // Also catch .kamal/secrets* at deeper nesting
  for (let i = 0; i < segments.length - 1; i++) {
    if (
      segments[i]!.toLowerCase() === ".kamal" &&
      segments[i + 1]!.toLowerCase().startsWith("secrets")
    ) {
      return "kamal_secrets";
    }
  }

  // .env and .env.* (except .env.example), *.env, *.env.local, *.env.production
  if (lower === ".env") return "dotenv";
  if (lower.startsWith(".env.") && lower !== ".env.example") return "dotenv";
  if (
    lower.endsWith(".env") ||
    lower.endsWith(".env.local") ||
    lower.endsWith(".env.production")
  ) {
    return "dotenv_suffix";
  }
  if (
    lower === ".dev.vars" ||
    lower.startsWith(".dev.vars.") ||
    lower.startsWith(".wrangler-secrets")
  ) {
    return "wrangler_secrets";
  }

  // Keys, certs, keystores, terraform state/vars, kubeconfig
  const secretSuffixes = [
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".keystore",
    ".kdbx",
    ".ppk",
    ".tfstate",
    ".tfvars",
    ".mobileprovision",
    ".kubeconfig",
    ".secret",
    ".secrets",
  ];
  for (const suffix of secretSuffixes) {
    if (lower.endsWith(suffix)) return "secret_ext:" + suffix;
  }
  if (lower.includes(".tfstate.")) return "tfstate";

  // SSH keys & exact secret filenames
  if (
    lower.startsWith("id_rsa") ||
    lower.startsWith("id_ed25519") ||
    lower.startsWith("id_ecdsa") ||
    lower.startsWith("id_dsa")
  ) {
    return "ssh_private_key";
  }

  const exactSecretFiles = new Set([
    "master.key",
    "secrets.json",
    "secret.json",
    "secrets.yaml",
    "secrets.yml",
    "secrets.toml",
    "secrets.env",
    ".netrc",
    "_netrc",
    ".npmrc",
    ".pypirc",
    ".pgpass",
    ".git-credentials",
    "token.json",
    "tokens.json",
    "auth.json",
    "kubeconfig",
    "wp-config.php",
    "wp-config-local.php",
    "wp-config-production.php",
  ]);
  if (exactSecretFiles.has(lower)) return "secret_file:" + lower;

  // JSON credential / service-account / client-secret files
  if (lower.endsWith(".json")) {
    if (
      lower.startsWith("credentials") ||
      lower.startsWith("service-account") ||
      lower.startsWith("service_account") ||
      lower.includes("service-account") ||
      lower.includes("serviceaccount") ||
      lower.startsWith("client_secret") ||
      lower.startsWith("client-secret")
    ) {
      return "secret_json:" + lower;
    }
  }

  // Broad secret.* and credentials / credentials.* (allow ordinary source-code & SVG)
  if (
    lower === "credentials" ||
    lower.startsWith("credentials.") ||
    lower.startsWith("secret.")
  ) {
    const ext = extensionOf(lower);
    if (!ext || !SOURCE_CODE_EXTENSIONS.has(ext)) {
      return "secret_broad:" + lower;
    }
  }

  return null;
}

/**
 * Evaluate path-based Rules 1, 3, 5, 7, 8, and 9 against a vault-relative path
 * (Projects/<KEY>/Codebase/...) or a codebase-relative path.
 */
export function checkCodebasePathRules(
  vaultRelativePath: string,
): PathExclusionResult {
  // Rule 8: ambiguous paths (backslashes, NUL bytes, invalid traversal)
  if (
    !vaultRelativePath ||
    vaultRelativePath.includes("\\") ||
    vaultRelativePath.includes("\0")
  ) {
    return { allowed: false, rule: "rule8_ambiguous", reason: "backslash or NUL byte in path" };
  }
  if (vaultRelativePath.startsWith("/")) {
    return { allowed: false, rule: "rule8_ambiguous", reason: "leading slash" };
  }

  // Rule 9: held checksum-mismatch paths from OS-231
  if (HELD_CODEBASE_CHECKSUM_MISMATCH_PATHS.has(vaultRelativePath)) {
    return { allowed: false, rule: "rule9_held_mismatch", reason: "held OS-231 checksum mismatch" };
  }

  const m = CODEBASE_KEY_RE.exec(vaultRelativePath);
  const subPath = m ? m[1]! : vaultRelativePath;
  const segments = subPath.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return { allowed: false, rule: "rule8_ambiguous", reason: "empty or traversal segment" };
  }

  const base = segments[segments.length - 1]!;
  const lowerBase = base.toLowerCase();
  const dirSegments = segments.slice(0, -1);

  // Rule 1: excluded directories + consecutive vendor/bundle
  for (let i = 0; i < dirSegments.length; i++) {
    const seg = dirSegments[i]!;
    if (EXCLUDED_CODEBASE_DIRS.has(seg)) {
      return { allowed: false, rule: "rule1_excluded_dir", reason: "excluded dir " + seg };
    }
    if (
      seg === "vendor" &&
      i + 1 < dirSegments.length &&
      dirSegments[i + 1] === "bundle"
    ) {
      return { allowed: false, rule: "rule1_vendor_bundle", reason: "vendor/bundle" };
    }
  }

  // Rule 7: tmp-import/ directories and compressed SQL / SQLite / .dump files
  for (const seg of dirSegments) {
    if (seg.toLowerCase() === "tmp-import") {
      return { allowed: false, rule: "rule7_tmp_import", reason: "tmp-import directory" };
    }
  }
  const dumpSuffixes = [
    ".sql.gz",
    ".sql.bz2",
    ".sql.xz",
    ".sql.zst",
    ".sql.zip",
    ".sqlite",
    ".sqlite3",
    ".db",
    ".db-wal",
    ".db-shm",
    ".dump",
  ];
  for (const suffix of dumpSuffixes) {
    if (lowerBase.endsWith(suffix)) {
      return { allowed: false, rule: "rule7_db_dump", reason: "database dump " + suffix };
    }
  }

  // Rule 5: secrets by filename / directory (run before Rule 3 so secret dotfiles
  // like .env or .kamal/secrets are classified as secrets)
  const secretReason = matchSecretFilenameRule(subPath);
  if (secretReason) {
    return { allowed: false, rule: "rule5_secret_name", reason: secretReason };
  }

  // Rule 3: hidden paths & macOS junk
  if (base === ".DS_Store" || base.startsWith("._")) {
    return { allowed: false, rule: "rule3_macos_junk", reason: base };
  }
  for (const seg of dirSegments) {
    if (seg.startsWith(".") && !ALLOWED_CODEBASE_HIDDEN_DIRS.has(seg)) {
      return { allowed: false, rule: "rule3_hidden_dir", reason: "hidden dir " + seg };
    }
  }
  if (base.startsWith(".") && !ALLOWED_CODEBASE_DOTFILES.has(base)) {
    return { allowed: false, rule: "rule3_hidden_file", reason: "hidden file " + base };
  }

  return { allowed: true };
}

/** Rule 4: detect binary content from first 8 KB (NUL byte or invalid UTF-8). */
export function isBinaryBuffer(buf: Uint8Array): boolean {
  const probe =
    buf.byteLength > BINARY_PROBE_BYTES
      ? buf.subarray(0, BINARY_PROBE_BYTES)
      : buf;
  for (let i = 0; i < probe.byteLength; i++) {
    if (probe[i] === 0) return true;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(probe);
    return false;
  } catch {
    return true;
  }
}

export async function isBinaryFile(absolutePath: string): Promise<boolean> {
  const fh = await open(absolutePath, "r");
  try {
    const buf = Buffer.allocUnsafe(BINARY_PROBE_BYTES);
    const { bytesRead } = await fh.read(buf, 0, BINARY_PROBE_BYTES, 0);
    return isBinaryBuffer(buf.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

const PLACEHOLDER_RE =
  /(?:example|placeholder|changeme|change[_-]?me|your[_-]|dummy|sample|fake|test[_-]?key|xxxx|123456|abcdef|${[^}]+}|<[^>]+>|replace[_-]?me)/i;

function hasMixedLettersAndDigits(value: string): boolean {
  return /[A-Za-z]/.test(value) && /[0-9]/.test(value);
}

export type ContentSecretScanResult =
  | { hasSecret: false }
  | { hasSecret: true; reason: string };

/**
 * Rule 6: lightweight content secret scan for text buffers (run only on files
 * being pushed). Returns reason only, never secret contents.
 */
export function scanContentForSecrets(
  buf: Uint8Array,
): ContentSecretScanResult {
  if (buf.byteLength === 0) return { hasSecret: false };
  const sample =
    buf.byteLength > MAX_SECRET_SCAN_BYTES
      ? buf.subarray(0, MAX_SECRET_SCAN_BYTES)
      : buf;
  if (isBinaryBuffer(sample)) return { hasSecret: false };
  const text = Buffer.from(
    sample.buffer,
    sample.byteOffset,
    sample.byteLength,
  ).toString("utf8");

  // 1. Private key headers
  if (
    /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/.test(
      text,
    )
  ) {
    return { hasSecret: true, reason: "private_key_header" };
  }

  // 2. Recognizable access tokens / API keys
  const tokenPatterns: Array<[string, RegExp]> = [
    ["aws_access_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
    ["github_token", /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/],
    ["stripe_live_key", /\b[sr]k_live_[A-Za-z0-9]{20,}\b/],
    ["slack_token", /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/],
    ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
    ["openai_key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/],
    ["google_api_key", /\bAIza[0-9A-Za-z_-]{35}\b/],
    ["npm_token", /\bnpm_[A-Za-z0-9]{36}\b/],
    ["cursor_key", /\bcrsr_[A-Za-z0-9_-]{20,}\b/],
    ["live_secret_key", /\bsk_live_[A-Za-z0-9_-]{20,}\b/],
  ];
  for (const [name, re] of tokenPatterns) {
    const m = re.exec(text);
    if (m && !PLACEHOLDER_RE.test(m[0])) {
      return { hasSecret: true, reason: "token:" + name };
    }
  }

  // 3. JWTs
  const jwtMatch =
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/.exec(
      text,
    );
  if (jwtMatch && !PLACEHOLDER_RE.test(jwtMatch[0])) {
    return { hasSecret: true, reason: "jwt" };
  }

  // 4. URLs containing embedded passwords
  const urlRe =
    /(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?|ftp):\/\/([^/\s:@]+):([^/\s@]{6,})@([^\s/"']+)/gi;
  let um: RegExpExecArray | null;
  while ((um = urlRe.exec(text)) !== null) {
    const user = um[1] ?? "";
    const pass = um[2] ?? "";
    const host = um[3] ?? "";
    if (
      !PLACEHOLDER_RE.test(user) &&
      !PLACEHOLDER_RE.test(pass) &&
      !PLACEHOLDER_RE.test(host) &&
      pass.toLowerCase() !== "password" &&
      pass.toLowerCase() !== "secret" &&
      pass.toLowerCase() !== "pass"
    ) {
      return { hasSecret: true, reason: "url_with_password" };
    }
  }

  // 5. Quoted credential assignments with mixed letters and digits
  const assignRe =
    /(?:api[_-]?key|api[_-]?secret|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|password|passwd|db[_-]?pass(?:word)?)\s*[:=]\s*["']([^"'\r\n]{12,})["']/gi;
  let am: RegExpExecArray | null;
  while ((am = assignRe.exec(text)) !== null) {
    const val = am[1] ?? "";
    if (hasMixedLettersAndDigits(val) && !PLACEHOLDER_RE.test(val)) {
      return { hasSecret: true, reason: "credential_assignment" };
    }
  }

  return { hasSecret: false };
}

/** Rule 6: inspect ZIP/TAR archives; skip if uninspectable or contains secret filenames. */
export async function scanFileForSecrets(
  absolutePath: string,
  relativePath: string,
): Promise<ContentSecretScanResult> {
  const lower = relativePath.toLowerCase();
  if (
    lower.endsWith(".zip") ||
    lower.endsWith(".tar") ||
    lower.endsWith(".tar.gz") ||
    lower.endsWith(".tgz")
  ) {
    try {
      let stdout = "";
      if (lower.endsWith(".zip")) {
        const res = await execFileAsync("unzip", ["-Z1", absolutePath], {
          timeout: 10_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        stdout = res.stdout;
      } else {
        const args = lower.endsWith(".tar")
          ? ["-tf", absolutePath]
          : ["-tzf", absolutePath];
        const res = await execFileAsync("tar", args, {
          timeout: 10_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        stdout = res.stdout;
      }
      for (const entry of stdout.split(/\r?\n/)) {
        const cleaned = entry.trim().replace(/^\.\//, "");
        if (!cleaned || cleaned.endsWith("/")) continue;
        const secretName = matchSecretFilenameRule(cleaned);
        if (secretName) {
          return { hasSecret: true, reason: "archive_secret_entry:" + secretName };
        }
      }
      return { hasSecret: false };
    } catch {
      return { hasSecret: true, reason: "archive_uninspectable" };
    }
  }

  const fh = await open(absolutePath, "r");
  try {
    const info = await fh.stat();
    const toRead = Math.min(info.size, MAX_SECRET_SCAN_BYTES);
    if (toRead <= 0) return { hasSecret: false };
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, 0);
    return scanContentForSecrets(buf.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

// ---------------------------------------------------------------------------
// Rule 2: Git listing cache (HEAD + index mtime) + nested repos + .gitignore
// ---------------------------------------------------------------------------

type GitRepoCacheEntry = {
  cacheKey: string;
  files: string[];
  failed: boolean;
};

const gitRepoListingCache = new Map<string, GitRepoCacheEntry>();

export function clearGitRepoListingCacheForTests(): void {
  gitRepoListingCache.clear();
}

async function resolveGitDir(repoRoot: string): Promise<string | null> {
  const dotGit = path.join(repoRoot, ".git");
  const st = await lstat(dotGit).catch(() => null);
  if (!st) return null;
  if (st.isDirectory()) return dotGit;
  if (st.isFile()) {
    const raw = await readFile(dotGit, "utf8").catch(() => "");
    const m = /^gitdir:\s*(.+)$/m.exec(raw);
    if (!m) return null;
    return path.resolve(repoRoot, m[1]!.trim());
  }
  return null;
}

async function buildRepoCacheKey(repoRoot: string): Promise<string> {
  const gitDir = await resolveGitDir(repoRoot);
  if (!gitDir) return "no-git";
  const [headText, headStat, indexStat, gitignoreStat] = await Promise.all([
    readFile(path.join(gitDir, "HEAD"), "utf8").catch(() => ""),
    stat(path.join(gitDir, "HEAD")).catch(() => null),
    stat(path.join(gitDir, "index")).catch(() => null),
    stat(path.join(repoRoot, ".gitignore")).catch(() => null),
  ]);
  return [
    headText.trim(),
    headStat ? Math.trunc(headStat.mtimeMs) : 0,
    indexStat ? Math.trunc(indexStat.mtimeMs) : 0,
    gitignoreStat ? Math.trunc(gitignoreStat.mtimeMs) : 0,
  ].join("|");
}

/**
 * List files in a single Git repository using
 * `git ls-files --cached --others --exclude-standard -z`, cached by HEAD and
 * index mtime. Returns null if Git listing fails (Rule 2 fail-closed).
 */
export async function listGitRepoFilesCached(
  repoRoot: string,
): Promise<string[] | null> {
  const cacheKey = await buildRepoCacheKey(repoRoot);
  const cached = gitRepoListingCache.get(repoRoot);
  if (cached && cached.cacheKey === cacheKey) {
    return cached.failed ? null : cached.files;
  }
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", repoRoot, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
    );
    const files = stdout
      .split("\0")
      .filter((s) => s.length > 0);
    gitRepoListingCache.set(repoRoot, { cacheKey, files, failed: false });
    return files;
  } catch {
    gitRepoListingCache.set(repoRoot, { cacheKey, files: [], failed: true });
    return null;
  }
}

/** Compile a single .gitignore pattern to a RegExp for non-Git folders. */
function compileGitignoreLine(
  rawLine: string,
): { negated: boolean; dirOnly: boolean; re: RegExp } | null {
  let line = rawLine.replace(/\r$/, "");
  if (!line || line.startsWith("#")) return null;
  let negated = false;
  if (line.startsWith("!")) {
    negated = true;
    line = line.slice(1);
  }
  if (!line) return null;
  const dirOnly = line.endsWith("/");
  if (dirOnly) line = line.slice(0, -1);
  const anchored = line.startsWith("/") || line.includes("/");
  if (line.startsWith("/")) line = line.slice(1);

  const escaped = line
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");

  const re = anchored
    ? new RegExp("^" + escaped + "(?:/.*)?$")
    : new RegExp("(?:^|/)" + escaped + "(?:/.*)?$");
  return { negated, dirOnly, re };
}

function isIgnoredByRules(
  relPosix: string,
  isDir: boolean,
  rules: ReadonlyArray<{ negated: boolean; dirOnly: boolean; re: RegExp }>,
): boolean {
  let ignored = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.re.test(relPosix)) {
      ignored = !r.negated;
    }
  }
  return ignored;
}

/** Discover all Git repo roots under a Codebase directory (including nested repos). */
async function findGitReposUnder(
  dir: string,
  out: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const hasGit = entries.some((e) => e.name === ".git");
  if (hasGit) {
    out.push(dir);
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    if (EXCLUDED_CODEBASE_DIRS.has(e.name)) continue;
    if (SECRET_CODEBASE_DIRS.has(e.name.toLowerCase())) continue;
    if (e.name.toLowerCase() === "tmp-import") continue;
    if (e.name.startsWith(".") && !ALLOWED_CODEBASE_HIDDEN_DIRS.has(e.name)) continue;
    await findGitReposUnder(path.join(dir, e.name), out);
  }
}

export type EligibleCodebaseFile = {
  /** Vault-relative POSIX key, e.g. Projects/OS/Codebase/src/index.ts */
  relativePath: string;
  absolutePath: string;
  size: number;
  mtimeMs: number;
};

/**
 * Enumerate all path-eligible regular files under a single project's Codebase
 * folder (`Projects/<KEY>/Codebase`), applying Rules 1, 2, 3, 5, 7, 8, and 9.
 * Rule 4 (binary size > 100 MB) and Rule 6 (content secret scan) are applied
 * lazily only to files that are actually new or changed before pushing to R2.
 */
export async function listEligibleCodebaseFiles(
  vaultRoot: string,
  projectKey: string,
): Promise<EligibleCodebaseFile[]> {
  const codebaseAbs = path.join(
    path.resolve(vaultRoot),
    "Projects",
    projectKey,
    "Codebase",
  );
  const rootStat = await lstat(codebaseAbs).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return [];
  }

  const prefix = `Projects/${projectKey}/Codebase/`;
  const repos: string[] = [];
  await findGitReposUnder(codebaseAbs, repos);
  const repoSet = new Set(repos);

  const byRel = new Map<string, EligibleCodebaseFile>();

  const considerFile = async (absPath: string, relFromCodebase: string) => {
    if (relFromCodebase.includes("\\") || relFromCodebase.includes("\0")) return;
    const vaultRel = prefix + relFromCodebase;
    const check = checkCodebasePathRules(vaultRel);
    if (!check.allowed) return;
    const st = await lstat(absPath).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) return;
    byRel.set(vaultRel, {
      relativePath: vaultRel,
      absolutePath: absPath,
      size: st.size,
      mtimeMs: Math.trunc(st.mtimeMs),
    });
  };

  // 1. Evaluate every Git repo (including nested repos) via its own git ls-files.
  for (const repoRoot of repos) {
    const listed = await listGitRepoFilesCached(repoRoot);
    if (!listed) continue; // Rule 2 fail-closed
    const repoRelPrefix = path.relative(codebaseAbs, repoRoot).replace(/\\/g, "/");
    for (const relInRepo of listed) {
      const absPath = path.join(repoRoot, relInRepo);
      const relFromCodebase = repoRelPrefix
        ? `${repoRelPrefix}/${relInRepo}`
        : relInRepo;
      await considerFile(absPath, relFromCodebase);
    }
  }

  // 2. If codebaseAbs itself is NOT a git repo, walk non-Git directories applying .gitignore.
  if (!repoSet.has(codebaseAbs)) {
    const walkNonGit = async (
      dirAbs: string,
      relDir: string,
      inheritedRules: ReadonlyArray<{ negated: boolean; dirOnly: boolean; re: RegExp }>,
    ): Promise<void> => {
      if (repoSet.has(dirAbs)) return; // Handled by git ls-files above
      let rules = [...inheritedRules];
      const giText = await readFile(path.join(dirAbs, ".gitignore"), "utf8").catch(
        () => null,
      );
      if (giText) {
        for (const line of giText.split(/\r?\n/)) {
          const compiled = compileGitignoreLine(line);
          if (compiled) rules.push(compiled);
        }
      }
      let entries;
      try {
        entries = await readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const childRel = relDir ? `${relDir}/${e.name}` : e.name;
        const childAbs = path.join(dirAbs, e.name);
        if (e.isDirectory()) {
          if (EXCLUDED_CODEBASE_DIRS.has(e.name)) continue;
          if (SECRET_CODEBASE_DIRS.has(e.name.toLowerCase())) continue;
          if (e.name.toLowerCase() === "tmp-import") continue;
          if (e.name.startsWith(".") && !ALLOWED_CODEBASE_HIDDEN_DIRS.has(e.name)) continue;
          if (isIgnoredByRules(childRel, true, rules)) continue;
          await walkNonGit(childAbs, childRel, rules);
        } else if (e.isFile()) {
          if (isIgnoredByRules(childRel, false, rules)) continue;
          await considerFile(childAbs, childRel);
        }
      }
    };
    await walkNonGit(codebaseAbs, "", []);
  }

  return Array.from(byRel.values()).sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath),
  );
}
