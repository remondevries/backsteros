import {
  forbidden,
  getAuth,
  notFound,
  requireScope,
  routeProjectId,
  unauthorized,
} from "../route-deps.js";
import type { Hono } from "../route-deps.js";
import { getProjectTimeSyncStatus } from "../../services/time-sync.js";

/** How many of a project's time entries reached its time tracker. */
export function registerProjectTimeSyncRoutes(app: Hono) {
  app.get("/api/v1/projects/:id/time-sync", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:read")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }
    const projectId = await routeProjectId(auth.workspaceId, c.req.param("id"));
    if (!projectId) return c.json(notFound("Project"), 404);
    return c.json(await getProjectTimeSyncStatus(auth.workspaceId, projectId));
  });
}
