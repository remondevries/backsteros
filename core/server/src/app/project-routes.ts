/**
 * project-routes routes (OS-73 split from routes.ts).
 */
import type { Hono } from "./route-deps.js";

import { registerProjectCoreRoutes } from "./project-routes/projects-core-routes.js";
import { registerProjectUpdateRoutes } from "./project-routes/project-updates-routes.js";
import { registerProjectGithubRoutes } from "./project-routes/github-routes.js";
import { registerProjectInfraRoutes } from "./project-routes/infra-routes.js";
import { registerProjectFsRoutes } from "./project-routes/fs-routes.js";
import { registerProjectStorageRoutes } from "./project-routes/storage-routes.js";
import { registerProjectPlausibleRoutes } from "./project-routes/plausible-routes.js";
import { registerProjectGoogleAnalyticsRoutes } from "./project-routes/google-analytics-routes.js";
import { registerProjectSearchConsoleRoutes } from "./project-routes/search-console-routes.js";
import { registerProjectTimeSyncRoutes } from "./project-routes/time-sync-routes.js";
import { registerProjectPagespeedRoutes } from "./project-routes/pagespeed-routes.js";

export function registerProjectRoutes(app: Hono) {
  registerProjectCoreRoutes(app);
  registerProjectUpdateRoutes(app);
  registerProjectGithubRoutes(app);
  registerProjectInfraRoutes(app);
  registerProjectFsRoutes(app);
  registerProjectStorageRoutes(app);
  registerProjectPlausibleRoutes(app);
  registerProjectGoogleAnalyticsRoutes(app);
  registerProjectSearchConsoleRoutes(app);
  registerProjectPagespeedRoutes(app);
  registerProjectTimeSyncRoutes(app);
}
