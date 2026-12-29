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
  checkProjectPagespeed,
  getProjectPagespeed,
  ProjectPagespeedError,
  updateProjectPagespeed,
} from "../../services/project-pagespeed.js";

async function loadProject(workspaceId: string, rawId: string | undefined) {
  const projectId = await routeProjectId(workspaceId, rawId ?? "");
  if (!projectId) return null;
  return taskProjectService.getProjectById(workspaceId, projectId);
}

/** Google PageSpeed scores of a codebase website. The API key stays on the server. */
export function registerProjectPagespeedRoutes(app: Hono) {
  app.get("/api/v1/projects/:id/pagespeed", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:read")(auth)) return c.json(forbidden(), 403);
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    c.header("Cache-Control", "no-store");
    return c.json(await getProjectPagespeed(auth.workspaceId, project));
  });

  /** Chooses the page to check; `{ "url": null }` goes back to the home page. */
  app.patch("/api/v1/projects/:id/pagespeed", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:write")(auth)) return c.json(forbidden(), 403);
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    const body = (await c.req.json().catch(() => null)) as { url?: unknown } | null;
    const url = body?.url;
    if (url !== null && typeof url !== "string") {
      return c.json({ error: "url must be a page address or null", code: "bad_request" }, 400);
    }
    try {
      c.header("Cache-Control", "no-store");
      return c.json(await updateProjectPagespeed(auth.workspaceId, project, url));
    } catch (error) {
      if (error instanceof ProjectPagespeedError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      throw error;
    }
  });

  /** Runs a new check (up to 75 seconds) and returns the saved scores. */
  app.post("/api/v1/projects/:id/pagespeed/check", async (c) => {
    const auth = getAuth(c);
    if (!auth) return c.json(unauthorized(), 401);
    if (!requireScope("projects:write")(auth)) return c.json(forbidden(), 403);
    const project = await loadProject(auth.workspaceId, c.req.param("id"));
    if (!project) return c.json(notFound("Project"), 404);
    try {
      c.header("Cache-Control", "no-store");
      return c.json(await checkProjectPagespeed(auth.workspaceId, project));
    } catch (error) {
      if (error instanceof ProjectPagespeedError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      throw error;
    }
  });
}
