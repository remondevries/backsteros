import type { Hono } from "hono";

import { registerTaskLabelRoutes } from "./task-label-routes.js";
import { registerDocumentPropertyTypeRoutes } from "./document-property-type-routes.js";
import { registerSearchRoutes } from "./search-routes.js";
import { registerProjectRoutes } from "./project-routes.js";
import { registerTaskDocumentRoutes } from "./task-document-routes.js";
import { registerCrmRoutes } from "./crm-routes.js";
import { registerLetterRoutes } from "./letter-routes.js";
import { registerSettingsRoutes } from "./settings-routes.js";
import { registerEmailRoutes } from "./email-routes.js";
import { registerChatPublicRoutes } from "./chat-public-routes.js";
import { registerChatRoutes } from "./chat-routes.js";
import { registerSocialRoutes } from "./social-routes.js";
import { withAuth } from "./route-shared.js";
import { apiKeyRateLimit } from "../middleware/api-key-rate-limit.js";
import { registerFinanceRoutes } from "./finance-routes.js";
import { registerTimeEntryRoutes } from "./time-entry-routes.js";
import { registerAgentAiRoutes } from "./agent-ai-routes.js";
import { registerApiKeyRoutes } from "./api-key-routes.js";
import { registerHealthRoutes } from "./health-routes.js";
import { registerAgentMessageWebhookRoutes } from "./agent-message-webhook-routes.js";
import { registerAgentRoutes } from "./agent-routes.js";
import { registerAgentChatRoutes } from "./agent-chat-routes.js";
import { registerDevicePushRoutes } from "./device-push-routes.js";
import { forbidden, getAuth, isAgentPersonaAuth } from "./route-helpers.js";

export function registerApiRoutes(app: Hono) {
  // OS-195 / OS-194 follow-up: auth-code reveal must never be cached, including
  // the 401 that withAuth returns before the route handler runs.
  app.use("/api/v1/transip/domains/:domainName/auth-code", async (c, next) => {
    c.header("Cache-Control", "no-store, private");
    c.header("Pragma", "no-cache");
    await next();
  });
  app.use("/api/v1/*", withAuth);
  // Per-API-key RPM (local_shell / PowerSync exempt). Env: API_KEY_RATE_LIMIT_*.
  app.use("/api/v1/*", apiKeyRateLimit);
  // OS-146: agent persona keys never read/write integration settings.
  app.use("/api/v1/settings/*", async (c, next) => {
    if (isAgentPersonaAuth(getAuth(c))) {
      return c.json(forbidden(), 403);
    }
    await next();
  });
  registerTaskLabelRoutes(app);
  registerDocumentPropertyTypeRoutes(app);
  registerSearchRoutes(app);
  registerProjectRoutes(app);
  registerTaskDocumentRoutes(app);
  registerCrmRoutes(app);
  registerLetterRoutes(app);
  registerSettingsRoutes(app);
  registerEmailRoutes(app);
  registerChatRoutes(app);
  registerChatPublicRoutes(app);
  registerAgentMessageWebhookRoutes(app);
  registerAgentRoutes(app);
  registerAgentChatRoutes(app);
  registerDevicePushRoutes(app);
  registerSocialRoutes(app);
  registerFinanceRoutes(app);
  registerTimeEntryRoutes(app);
  registerAgentAiRoutes(app);
  registerApiKeyRoutes(app);
  registerHealthRoutes(app);
}
