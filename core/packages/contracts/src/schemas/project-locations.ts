import { z } from "zod";

/** Where Development work happens: this Mac, or a remote server. */
export const PROJECT_DEVELOPMENT_KINDS = ["local", "server"] as const;
export const projectDevelopmentKindSchema = z.enum(PROJECT_DEVELOPMENT_KINDS);
export type ProjectDevelopmentKind = z.infer<typeof projectDevelopmentKindSchema>;

/**
 * Codebase Development location.
 * - `local`: Mac/agent cwd path (mirrors `localWorkingDirectory`).
 * - `server`: remote host + path agents use for development execution.
 */
export const projectDevelopmentSchema = z.object({
  kind: projectDevelopmentKindSchema,
  /** Absolute path (local folder or remote checkout). */
  path: z.string().trim().min(1).max(4096),
  /** Host / server name when `kind = server` (e.g. `development`). */
  host: z.string().trim().max(255).nullable().optional(),
});
export type ProjectDevelopment = z.infer<typeof projectDevelopmentSchema>;

/**
 * Codebase Production deploy target (agents read this to know where/how to deploy).
 * At least one field must be set when non-null.
 */
export const projectProductionSchema = z
  .object({
    /** Server / environment name (e.g. `lemodesign/production`). */
    server: z.string().trim().max(255).nullable().optional(),
    /** Public or deploy URL. */
    url: z.string().trim().max(2048).nullable().optional(),
    /** Deploy method (e.g. Kamal, Forge, script). */
    deployMethod: z.string().trim().max(128).nullable().optional(),
    /** Git branch to deploy. */
    branch: z.string().trim().max(255).nullable().optional(),
    /** Absolute path on the production host (agent execution cwd). */
    path: z.string().trim().max(4096).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const hasAny = [
      value.server,
      value.url,
      value.deployMethod,
      value.branch,
      value.path,
    ].some((entry) => typeof entry === "string" && entry.trim().length > 0);
    if (!hasAny) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Production location needs at least one field",
      });
    }
  });
export type ProjectProduction = z.infer<typeof projectProductionSchema>;

export const nullableProjectDevelopmentSchema =
  projectDevelopmentSchema.nullable();
export const nullableProjectProductionSchema =
  projectProductionSchema.nullable();

/** Normalize empty optional strings to null; drop empty production → null. */
export function normalizeProjectDevelopment(
  value: ProjectDevelopment | null | undefined,
): ProjectDevelopment | null {
  if (value == null) return null;
  const path = value.path.trim();
  if (!path) return null;
  const host =
    value.kind === "server"
      ? value.host?.trim()
        ? value.host.trim()
        : null
      : null;
  return {
    kind: value.kind,
    path,
    ...(host != null ? { host } : value.kind === "server" ? { host: null } : {}),
  };
}

export function normalizeProjectProduction(
  value: ProjectProduction | null | undefined,
): ProjectProduction | null {
  if (value == null) return null;
  const next: ProjectProduction = {
    server: value.server?.trim() || null,
    url: value.url?.trim() || null,
    deployMethod: value.deployMethod?.trim() || null,
    branch: value.branch?.trim() || null,
    path: value.path?.trim() || null,
  };
  const hasAny = [
    next.server,
    next.url,
    next.deployMethod,
    next.branch,
    next.path,
  ].some((entry) => entry != null && entry.length > 0);
  return hasAny ? next : null;
}

function trimPath(value: string | null | undefined): string | null {
  const trimmed = value?.trim() || null;
  return trimmed || null;
}

export type ResolvedProjectLocationPaths = {
  /** Canonical on-machine path. */
  localPath: string | null;
  /** Canonical remote/dev path (null when same as local / unset). */
  developmentPath: string | null;
  /** Canonical production host path. */
  productionPath: string | null;
  /** @deprecated Compat mirror of {@link localPath}. */
  localWorkingDirectory: string | null;
  /**
   * @deprecated Compat mirror: developmentPath when set, else localPath.
   */
  developmentLocation: string | null;
  /** @deprecated Compat mirror of {@link productionPath}. */
  productionLocation: string | null;
};

/**
 * Derive canonical path columns (+ legacy mirrors) from structured locations.
 * Prefer explicit previous local path when Development is remote.
 */
export function mirrorProjectLocationCompat(input: {
  development: ProjectDevelopment | null;
  production: ProjectProduction | null;
  previousLocalWorkingDirectory?: string | null;
  previousLocalPath?: string | null;
}): ResolvedProjectLocationPaths {
  const previousLocal =
    trimPath(input.previousLocalPath) ??
    trimPath(input.previousLocalWorkingDirectory);
  const localPath =
    input.development?.kind === "local"
      ? trimPath(input.development.path)
      : previousLocal;
  const developmentPath =
    input.development?.kind === "server"
      ? trimPath(input.development.path)
      : null;
  const productionPath = trimPath(input.production?.path);
  return {
    localPath,
    developmentPath,
    productionPath,
    localWorkingDirectory: localPath,
    developmentLocation: developmentPath ?? localPath,
    productionLocation: productionPath,
  };
}

/**
 * Build Development from path columns / legacy aliases.
 * Prefer structured `development` when present.
 */
export function developmentFromLegacyLocations(input: {
  development?: ProjectDevelopment | null;
  localPath?: string | null;
  developmentPath?: string | null;
  localWorkingDirectory?: string | null;
  developmentLocation?: string | null;
}): ProjectDevelopment | null {
  if (input.development !== undefined) {
    return normalizeProjectDevelopment(input.development);
  }
  const local =
    trimPath(input.localPath) ?? trimPath(input.localWorkingDirectory);
  const remote =
    trimPath(input.developmentPath) ?? trimPath(input.developmentLocation);
  if (local && remote && local !== remote) {
    // Ambiguous legacy pair: keep Mac as local; callers with an explicit
    // distinct developmentPath resolve server Development themselves.
    return { kind: "local", path: local };
  }
  if (local) return { kind: "local", path: local };
  if (remote) return { kind: "server", path: remote, host: null };
  return null;
}

export function productionFromLegacyLocations(input: {
  production?: ProjectProduction | null;
  productionPath?: string | null;
  productionLocation?: string | null;
}): ProjectProduction | null {
  if (input.production !== undefined) {
    const normalized = normalizeProjectProduction(input.production);
    const path =
      trimPath(input.productionPath) ??
      trimPath(input.productionLocation) ??
      trimPath(normalized?.path);
    if (!normalized && !path) return null;
    if (!normalized) {
      return {
        path,
        server: null,
        url: null,
        deployMethod: null,
        branch: null,
      };
    }
    return { ...normalized, path };
  }
  const path =
    trimPath(input.productionPath) ?? trimPath(input.productionLocation);
  return path
    ? { path, server: null, url: null, deployMethod: null, branch: null }
    : null;
}

export type ResolvedProjectLocations = ResolvedProjectLocationPaths & {
  development: ProjectDevelopment | null;
  production: ProjectProduction | null;
};

/**
 * Resolve canonical path columns first, then sync structured objects' `.path`.
 * Accepts legacy write aliases (`localWorkingDirectory`, …) mapped into paths.
 */
export function resolveCanonicalProjectLocations(input: {
  type: string;
  leavingCodebase?: boolean;
  development?: ProjectDevelopment | null;
  production?: ProjectProduction | null;
  localPath?: string | null;
  developmentPath?: string | null;
  productionPath?: string | null;
  localWorkingDirectory?: string | null;
  developmentLocation?: string | null;
  productionLocation?: string | null;
  previousLocalPath?: string | null;
  previousDevelopmentPath?: string | null;
  previousProductionPath?: string | null;
  previousLocalWorkingDirectory?: string | null;
  previousDevelopment?: ProjectDevelopment | null;
  previousProduction?: ProjectProduction | null;
}): ResolvedProjectLocations {
  const previousLocal =
    trimPath(input.previousLocalPath) ??
    trimPath(input.previousLocalWorkingDirectory);
  const previousDevelopmentPath = trimPath(input.previousDevelopmentPath);
  const previousProductionPath = trimPath(input.previousProductionPath);
  const previousDevelopment = input.previousDevelopment ?? null;
  const previousProduction = input.previousProduction ?? null;

  if (input.leavingCodebase || input.type !== "codebase") {
    const localPath =
      input.localPath !== undefined || input.localWorkingDirectory !== undefined
        ? (trimPath(input.localPath) ?? trimPath(input.localWorkingDirectory))
        : previousLocal;
    return {
      localPath,
      developmentPath: null,
      productionPath: null,
      localWorkingDirectory: localPath,
      developmentLocation: null,
      productionLocation: null,
      development: null,
      production: null,
    };
  }

  const localPathExplicit =
    input.localPath !== undefined || input.localWorkingDirectory !== undefined;
  const developmentPathExplicit =
    input.developmentPath !== undefined ||
    input.developmentLocation !== undefined;
  const productionPathExplicit =
    input.productionPath !== undefined ||
    input.productionLocation !== undefined;

  let localPath = localPathExplicit
    ? (trimPath(input.localPath) ?? trimPath(input.localWorkingDirectory))
    : previousLocal;
  let developmentPath = developmentPathExplicit
    ? (trimPath(input.developmentPath) ?? trimPath(input.developmentLocation))
    : previousDevelopmentPath;
  let productionPath = productionPathExplicit
    ? (trimPath(input.productionPath) ?? trimPath(input.productionLocation))
    : previousProductionPath;

  // Structured object write: paths from object when path columns omitted.
  let development: ProjectDevelopment | null;
  if (input.development !== undefined) {
    development = normalizeProjectDevelopment(input.development);
    if (!localPathExplicit && development?.kind === "local") {
      localPath = trimPath(development.path);
    }
    if (!developmentPathExplicit && development?.kind === "server") {
      developmentPath = trimPath(development.path);
    }
    if (
      !localPathExplicit &&
      development?.kind === "server" &&
      localPath == null
    ) {
      localPath = previousLocal;
    }
  } else if (
    localPathExplicit &&
    !developmentPathExplicit &&
    previousDevelopment?.kind === "server"
  ) {
    // Mac cwd-only patch: keep remote Development.
    development = previousDevelopment;
    developmentPath = trimPath(previousDevelopment.path) ?? developmentPath;
  } else if (localPathExplicit || developmentPathExplicit) {
    if (
      developmentPath &&
      localPath &&
      developmentPath !== localPath
    ) {
      development = {
        kind: "server",
        path: developmentPath,
        host: previousDevelopment?.kind === "server"
          ? previousDevelopment.host ?? null
          : null,
      };
    } else {
      development = developmentFromLegacyLocations({
        localPath,
        developmentPath,
      });
    }
  } else {
    development = previousDevelopment;
    if (!localPath && development?.kind === "local") {
      localPath = trimPath(development.path);
    }
    if (!developmentPath && development?.kind === "server") {
      developmentPath = trimPath(development.path);
    }
  }

  let production: ProjectProduction | null;
  if (input.production !== undefined) {
    production = productionFromLegacyLocations({
      production: input.production,
      productionPath: productionPathExplicit ? productionPath : undefined,
    });
    if (!productionPathExplicit) {
      productionPath = trimPath(production?.path);
    }
  } else if (productionPathExplicit) {
    production = productionFromLegacyLocations({
      production: previousProduction ?? undefined,
      productionPath,
    });
  } else {
    production = previousProduction;
    if (!productionPath) {
      productionPath = trimPath(production?.path);
    }
  }

  // Path columns win: force object `.path` to match.
  if (developmentPath) {
    development = normalizeProjectDevelopment({
      kind: "server",
      path: developmentPath,
      host:
        development?.kind === "server"
          ? development.host ?? null
          : previousDevelopment?.kind === "server"
            ? previousDevelopment.host ?? null
            : null,
    });
  } else if (localPath) {
    development = normalizeProjectDevelopment({
      kind: "local",
      path: localPath,
    });
  } else if (development && !trimPath(development.path)) {
    development = null;
  }

  if (productionPath) {
    production = normalizeProjectProduction({
      server: production?.server ?? null,
      url: production?.url ?? null,
      deployMethod: production?.deployMethod ?? null,
      branch: production?.branch ?? null,
      path: productionPath,
    });
  } else if (production) {
    production = normalizeProjectProduction({
      ...production,
      path: null,
    });
  }

  // developmentPath should stay null when Development is local-only.
  if (development?.kind === "local") {
    developmentPath = null;
  }

  return {
    localPath,
    developmentPath,
    productionPath,
    localWorkingDirectory: localPath,
    developmentLocation: developmentPath ?? localPath,
    productionLocation: productionPath,
    development,
    production,
  };
}
