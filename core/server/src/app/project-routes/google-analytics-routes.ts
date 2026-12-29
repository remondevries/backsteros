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
  getProjectGoogleAnalyticsSettings,
  getProjectGoogleAnalyticsStats,
  ProjectGoogleAnalyticsError,
  testProjectGoogleAnalyticsConnection,
  updateProjectGoogleAnalyticsSettings,
  type ProjectGoogleAnalyticsPatch,
} from "../../services/project-google-analytics.js";

const RANGE_DAYS = new Set([7, 28, 90]);

async function loadProject(workspaceId: string, rawId: string | undefined) {
  const projectId = await routeProjectId(workspaceId, rawId ?? "");
  if (!projectId) return null;
  return taskProjectService.getProjectById(workspaceId, projectId);
}

function analyticsError(error: unknown) {
  if (error instanceof ProjectGoogleAnalyticsError) {
    return { body: { error: error.message, code: error.code }, status: error.status };
  }
  throw error;
}

/** Codebase Google Analytics property. Workspace tokens stay on the server. */
export function registerProjectGoogleAnalyticsRoutes(app: Hono) {
  app.get("/api/v1/projects/:id/google-analytics", async (c) => {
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
        await getProjectGoogleAnalyticsSettings(auth.workspaceId, project, {
          includeProperties: c.req.query("properties") === "1",
        }),
      );
    } catch (error) {
      const mapped = analyticsError(error);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.patch("/api/v1/projects/:id/google-analytics", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:write")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    const body = (await c.req.json().catch(() => null)) as
      | ProjectGoogleAnalyticsPatch
      | null;
    if (!body || typeof body !== "object") {
      return c.json(
        { error: "Invalid Google Analytics settings", code: "bad_request" },
        400,
      );
    }
    try {
      c.header("Cache-Control", "no-store");
      return c.json(
        await updateProjectGoogleAnalyticsSettings(auth.workspaceId, project, {
          property: body.property,
        }),
      );
    } catch (error) {
      const mapped = analyticsError(error);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.get("/api/v1/projects/:id/google-analytics/stats", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:read")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    const rangeRaw = Number(c.req.query("range") ?? "28");
    const rangeDays = RANGE_DAYS.has(rangeRaw) ? (rangeRaw as 7 | 28 | 90) : null;
    if (!rangeDays) {
      return c.json({ error: "range must be 7, 28, or 90", code: "bad_request" }, 400);
    }
    try {
      c.header("Cache-Control", "no-store");
      return c.json(
        await getProjectGoogleAnalyticsStats(auth.workspaceId, project, rangeDays),
      );
    } catch (error) {
      const mapped = analyticsError(error);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post("/api/v1/projects/:id/google-analytics/test", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:write")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    try {
      return c.json(
        await testProjectGoogleAnalyticsConnection(auth.workspaceId, project),
      );
    } catch (error) {
      const mapped = analyticsError(error);
      return c.json(mapped.body, mapped.status);
    }
  });
}
