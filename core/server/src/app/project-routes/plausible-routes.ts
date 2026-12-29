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
  getProjectPlausibleSettings,
  getProjectPlausibleStats,
  ProjectPlausibleError,
  testProjectPlausibleConnection,
  updateProjectPlausibleSettings,
  type ProjectPlausiblePatch,
} from "../../services/project-plausible.js";
import { parseStatsWindow } from "../../lib/stats-window.js";

async function loadProject(workspaceId: string, rawId: string | undefined) {
  const projectId = await routeProjectId(workspaceId, rawId ?? "");
  if (!projectId) return null;
  return taskProjectService.getProjectById(workspaceId, projectId);
}

function plausibleError(error: unknown) {
  if (error instanceof ProjectPlausibleError) {
    return { body: { error: error.message, code: error.code }, status: error.status };
  }
  throw error;
}

/** Codebase Plausible connection and visitor stats. The API key is never returned. */
export function registerProjectPlausibleRoutes(app: Hono) {
  app.get("/api/v1/projects/:id/plausible", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:read")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    try {
      c.header("Cache-Control", "no-store");
      return c.json(await getProjectPlausibleSettings(auth.workspaceId, project));
    } catch (error) {
      const mapped = plausibleError(error);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.patch("/api/v1/projects/:id/plausible", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:write")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    const body = (await c.req.json().catch(() => null)) as ProjectPlausiblePatch | null;
    if (!body || typeof body !== "object") {
      return c.json({ error: "Invalid Plausible settings", code: "bad_request" }, 400);
    }
    try {
      c.header("Cache-Control", "no-store");
      return c.json(
        await updateProjectPlausibleSettings(auth.workspaceId, project, {
          apiKey: body.apiKey,
          apiUrl: body.apiUrl,
          siteId: body.siteId,
        }),
      );
    } catch (error) {
      const mapped = plausibleError(error);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post("/api/v1/projects/:id/plausible/test", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:write")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    try {
      return c.json(await testProjectPlausibleConnection(auth.workspaceId, project));
    } catch (error) {
      const mapped = plausibleError(error);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.get("/api/v1/projects/:id/plausible/stats", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:read")(auth)) {
      return c.json(forbidden(), 403);
    }
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    const parsed = parseStatsWindow({
      range: c.req.query("range"),
      from: c.req.query("from"),
      to: c.req.query("to"),
    });
    if (!parsed.ok) {
      return c.json({ error: parsed.error, code: "bad_request" }, 400);
    }
    const channel = c.req.query("channel");
    if (channel && channel !== "search") {
      return c.json({ error: "channel must be search", code: "bad_request" }, 400);
    }
    try {
      c.header("Cache-Control", "no-store");
      return c.json(
        await getProjectPlausibleStats(auth.workspaceId, project, parsed.window, {
          organicSearch: channel === "search",
        }),
      );
    } catch (error) {
      const mapped = plausibleError(error);
      return c.json(mapped.body, mapped.status);
    }
  });
}
