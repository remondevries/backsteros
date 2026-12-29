import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import * as github from "./github.js";
import * as projectFs from "./project-fs.js";

export const PROJECT_README_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const MAX_README_CHARS = 1_000_000;
export const MAX_README_ASSET_BYTES = 8 * 1024 * 1024;

/** Branches that often carry the current work while the default branch lags. */
const WORKING_BRANCHES = ["development", "develop", "production"];

export type ProjectReadmeBranchSource =
  | "override"
  | "working"
  | "project"
  | "default";

export type ProjectReadme = {
  status: "found" | "missing";
  reason: "no_repository" | "no_readme" | "github_unavailable" | null;
  source: "github" | "local" | null;
  repository: string | null;
  private: boolean;
  branch: string | null;
  defaultBranch: string | null;
  branchSource: ProjectReadmeBranchSource | null;
  branches: string[];
  path: string | null;
  htmlUrl: string | null;
  content: string | null;
  fetchedAt: string;
};

export type ProjectReadmeInput = {
  workspaceId: string;
  githubRepository: string | null | undefined;
  /** The project's configured deploy branch, when set. */
  projectBranch?: string | null;
  localDirectory?: string | null;
  overrideBranch?: string | null;
  refresh?: boolean;
  resolveToken: () => Promise<string>;
};

const cache = new Map<string, { expiresAt: number; value: ProjectReadme }>();
const inflight = new Map<string, Promise<ProjectReadme>>();

export function clearProjectReadmeCache(): void {
  cache.clear();
  inflight.clear();
}

export function normalizeReadmeBranch(value: string | null | undefined): string | null {
  const branch = value?.trim();
  if (!branch) return null;
  if (
    branch.length > 255 ||
    branch.includes("..") ||
    branch.startsWith("/") ||
    /[\s\u0000-\u001f~^:?*[\\\]]/.test(branch)
  ) {
    throw new github.GithubServiceError("Invalid branch name", "invalid_branch", 400);
  }
  return branch;
}

/**
 * Pick the branch whose README to show:
 * 1. an explicit override,
 * 2. a working branch (development, develop, production) that is strictly
 *    ahead of the default branch,
 * 3. the project's configured deploy branch,
 * 4. the repository's default branch.
 */
export async function chooseReadmeBranch(input: {
  defaultBranch: string;
  branches: Array<{ name: string; commitSha?: string | null }>;
  overrideBranch?: string | null;
  projectBranch?: string | null;
  compare: (base: string, head: string) => Promise<github.GithubComparison | null>;
}): Promise<{ branch: string; source: ProjectReadmeBranchSource }> {
  const { defaultBranch, branches } = input;
  if (input.overrideBranch) {
    return { branch: input.overrideBranch, source: "override" };
  }
  const byName = new Map(branches.map((branch) => [branch.name, branch]));
  const defaultSha = byName.get(defaultBranch)?.commitSha ?? null;
  for (const name of WORKING_BRANCHES) {
    const candidate = byName.get(name);
    if (!candidate || name === defaultBranch) continue;
    if (defaultSha && candidate.commitSha === defaultSha) continue;
    const comparison = await input.compare(defaultBranch, name);
    if (comparison && comparison.aheadBy > 0 && comparison.behindBy === 0) {
      return { branch: name, source: "working" };
    }
  }
  const projectBranch = input.projectBranch?.trim();
  if (projectBranch && projectBranch !== defaultBranch && byName.has(projectBranch)) {
    return { branch: projectBranch, source: "project" };
  }
  return { branch: defaultBranch, source: "default" };
}

function missing(
  reason: NonNullable<ProjectReadme["reason"]>,
  extra: Partial<ProjectReadme> = {},
): ProjectReadme {
  return {
    status: "missing",
    reason,
    source: null,
    repository: null,
    private: false,
    branch: null,
    defaultBranch: null,
    branchSource: null,
    branches: [],
    path: null,
    htmlUrl: null,
    content: null,
    fetchedAt: new Date().toISOString(),
    ...extra,
  };
}

async function readLocalReadme(directory: string | null | undefined): Promise<ProjectReadme | null> {
  if (!directory?.trim()) return null;
  try {
    const { entries } = await projectFs.listEntries(directory, "");
    const entry = entries.find(
      (row) => row.kind === "file" && /^readme(\.(md|markdown|mdx))?$/i.test(row.name),
    );
    if (!entry) return null;
    const file = await projectFs.readTextFile(directory, entry.path);
    if (file.binary || !file.content?.trim()) return null;
    return {
      ...missing("no_readme"),
      status: "found",
      reason: null,
      source: "local",
      path: file.path,
      content: file.content.slice(0, MAX_README_CHARS),
    };
  } catch {
    return null;
  }
}

async function loadGithubReadme(input: ProjectReadmeInput, repository: string): Promise<ProjectReadme> {
  const token = await input.resolveToken();
  const { owner, repo } = github.parseGithubRepositoryFullName(repository);
  const [info, branches] = await Promise.all([
    github.getRepository(token, owner, repo),
    github.listRepositoryBranches(token, owner, repo),
  ]);
  let choice = await chooseReadmeBranch({
    defaultBranch: info.defaultBranch,
    branches,
    overrideBranch: input.overrideBranch,
    projectBranch: input.projectBranch,
    compare: (base, head) => github.compareRepositoryBranches(token, owner, repo, base, head),
  });
  let readme = await github.getRepositoryReadme(token, owner, repo, choice.branch);
  if (!readme && choice.source !== "override" && choice.branch !== info.defaultBranch) {
    readme = await github.getRepositoryReadme(token, owner, repo, info.defaultBranch);
    if (readme) choice = { branch: info.defaultBranch, source: "default" };
  }
  const base = {
    repository,
    private: info.private,
    branch: choice.branch,
    defaultBranch: info.defaultBranch,
    branchSource: choice.source,
    branches: branches.map((branch) => branch.name),
  };
  if (!readme || !readme.content.trim()) return missing("no_readme", base);
  return {
    ...base,
    status: "found",
    reason: null,
    source: "github",
    path: readme.path,
    htmlUrl: readme.htmlUrl,
    content: readme.content.slice(0, MAX_README_CHARS),
    fetchedAt: new Date().toISOString(),
  };
}

async function loadProjectReadme(input: ProjectReadmeInput): Promise<ProjectReadme> {
  const repository = input.githubRepository?.trim();
  if (!repository) {
    return (await readLocalReadme(input.localDirectory)) ?? missing("no_repository");
  }
  try {
    return await loadGithubReadme(input, repository);
  } catch (error) {
    if (input.overrideBranch) throw error;
    const local = await readLocalReadme(input.localDirectory);
    return local
      ? { ...local, repository }
      : missing("github_unavailable", { repository });
  }
}

/** Cached README for a codebase project. GitHub first, the local folder as fallback. */
export async function getProjectReadme(input: ProjectReadmeInput): Promise<ProjectReadme> {
  const key = JSON.stringify([
    input.workspaceId,
    input.githubRepository ?? null,
    input.projectBranch ?? null,
    input.localDirectory ?? null,
    input.overrideBranch ?? null,
  ]);
  const hit = cache.get(key);
  if (!input.refresh && hit && hit.expiresAt > Date.now()) return hit.value;
  const pending = inflight.get(key);
  if (pending) return pending;
  const load = loadProjectReadme(input)
    .then((value) => {
      if (value.reason !== "github_unavailable" && !(value.source === "local" && value.repository)) {
        if (cache.size >= MAX_CACHE_ENTRIES) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.delete(key);
        cache.set(key, { expiresAt: Date.now() + PROJECT_README_TTL_MS, value });
      }
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, load);
  return load;
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
};

export function normalizeReadmeAssetPath(value: string | null | undefined): {
  path: string;
  contentType: string;
} {
  const raw = (value ?? "").trim().replace(/\\/g, "/");
  const segments = raw.split("/").filter((segment) => segment && segment !== ".");
  if (
    !segments.length ||
    raw.length > 1024 ||
    raw.includes("\0") ||
    segments.some((segment) => segment === ".." || segment === ".git")
  ) {
    throw new github.GithubServiceError("Invalid image path", "invalid_asset_path", 400);
  }
  const clean = segments.join("/");
  const contentType = IMAGE_TYPES[path.posix.extname(clean).toLowerCase()];
  if (!contentType) {
    throw new github.GithubServiceError("Only images can be loaded", "invalid_asset_type", 400);
  }
  return { path: clean, contentType };
}

export async function readLocalReadmeAsset(directory: string, relative: string): Promise<Buffer> {
  const root = await realpath(directory).catch(() => null);
  const target = root ? await realpath(path.join(root, relative)).catch(() => null) : null;
  if (!root || !target || !target.startsWith(root + path.sep)) {
    throw new github.GithubServiceError("Image not found", "asset_not_found", 404);
  }
  const info = await stat(target);
  if (!info.isFile() || info.size > MAX_README_ASSET_BYTES) {
    throw new github.GithubServiceError("Image not found", "asset_not_found", 404);
  }
  return readFile(target);
}
