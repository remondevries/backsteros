import {
  forbidden,
  getAuth,
  notFound,
  requireScope,
  routeProjectId,
  taskProjectService,
  unauthorized,
} from "../route-deps.js";
import type { Hono } from "../route-deps.js";
import {
  getProjectSearchConsolePerformance,
  ProjectSearchConsoleError,
  type SearchConsoleRangeDays,
} from "../../services/project-search-console-performance.js";
import {
  getProjectSearchConsoleSettings,
  ProjectSearchConsoleSettingsError,
  updateProjectSearchConsoleSettings,
  type ProjectSearchConsolePatch,
} from "../../services/project-search-console.js";

const RANGE_DAYS = new Set([7, 28, 90]);

async function loadProject(workspaceId: string, rawId: string | undefined) {
  const projectId = await routeProjectId(workspaceId, rawId ?? "");
  if (!projectId) return null;
  return taskProjectService.getProjectById(workspaceId, projectId);
}

function settingsError(error: unknown) {
  if (error instanceof ProjectSearchConsoleSettingsError) {
    return { body: { error: error.message, code: error.code }, status: error.status };
  }
  throw error;
}

/** Codebase Search Console property and performance. Tokens stay on the server. */
export function registerProjectSearchConsoleRoutes(app: Hono) {
  app.get("/api/v1/projects/:id/search-console", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:read")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    try {
      c.header("Cache-Control", "no-store");
      return c.json(
        await getProjectSearchConsoleSettings(auth.workspaceId, project, {
          includeSites: c.req.query("sites") === "1",
        }),
      );
    } catch (error) {
      const mapped = settingsError(error);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.patch("/api/v1/projects/:id/search-console", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:write")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    const body = (await c.req.json().catch(() => null)) as
      | ProjectSearchConsolePatch
      | null;
    if (!body || typeof body !== "object") {
      return c.json(
        { error: "Invalid Search Console settings", code: "bad_request" },
        400,
      );
    }
    try {
      c.header("Cache-Control", "no-store");
      return c.json(
        await updateProjectSearchConsoleSettings(auth.workspaceId, project, {
          siteUrl: body.siteUrl,
        }),
      );
    } catch (error) {
      const mapped = settingsError(error);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.get("/api/v1/projects/:id/search-console/performance", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:read")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    const rangeRaw = Number(c.req.query("range") ?? "28");
    const rangeDays = RANGE_DAYS.has(rangeRaw)
      ? (rangeRaw as SearchConsoleRangeDays)
      : null;
    if (!rangeDays) {
      return c.json(
        { error: "range must be 7, 28, or 90", code: "bad_request" },
        400,
      );
    }
    try {
      c.header("Cache-Control", "no-store");
      return c.json(
        await getProjectSearchConsolePerformance(
          auth.workspaceId,
          project,
          rangeDays,
        ),
      );
    } catch (error) {
      if (error instanceof ProjectSearchConsoleError) {
        return c.json(
          { error: error.message, code: error.code },
          error.status,
        );
      }
      throw error;
    }
  });
}
