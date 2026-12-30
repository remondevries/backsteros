import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { logger } from "hono/logger";
import { secureHeaders } from "hono/secure-headers";
import { generateOpenApi } from "@ts-rest/open-api";

import { fullApiContract } from "@backsteros/contracts";

import { registerApiRoutes } from "./app/routes.js";
import { registerCardDavRoutes } from "./app/carddav-routes.js";
import { registerFileTaskCallbackRoutes } from "./app/file-task-callback-routes.js";
import { registerEmailAgentCallbackRoutes } from "./app/email-agent-callback-routes.js";
import { registerPublicSchedulingRoutes } from "./app/public-scheduling-routes.js";
import { registerSpacesPublishRoutes } from "./app/spaces-publish-routes.js";
import { registerSpacesRoutes } from "./app/spaces-routes.js";
import { registerOpsRoutes } from "./app/ops-routes.js";
import { registerDynamicIslandRoutes } from "./app/dynamic-island-routes.js";
import { registerTvTodayCountsRoutes } from "./app/tv-today-counts-routes.js";
import { registerSyncRoutes } from "./app/sync-routes.js";
import { registerCoreReplicationRoutes } from "./services/core-replication/routes.js";
import { getPeerVersionState } from "./services/core-replication/peer-version.js";
import { resolveBuildVersion } from "./lib/build-version.js";
import { installOpsLogConsoleCapture } from "./lib/ops-log-buffer.js";
import { isSpacesConfigured } from "./lib/storage.js";
import {
  isDesktopShellOrigin,
  isDesignDevenvOrigin,
  isDevGatewayOrigin,
} from "./lib/powersync-auth.js";
import { MAX_UPLOAD_BYTES } from "./lib/upload-limits.js";
import { MAX_DOCUMENT_FILE_BYTES } from "./lib/project-document-files.js";

installOpsLogConsoleCapture();

function healthPayload() {
  const peer = getPeerVersionState();
  return {
    ok: true as const,
    service: "backsteros-server",
    version: resolveBuildVersion(),
    spacesConfigured: isSpacesConfigured(),
    versionMismatch: peer.mismatch,
    peerVersion: peer.peerVersion,
  };
}

export function createApp() {
  const app = new Hono();

  const corsOrigins = (process.env.CORS_ORIGINS ?? "http://localhost:5173")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.use("*", logger());
  // cross-origin: Next.js avatar/PDF proxies fetch this API from another origin.
  app.use(
    "*",
    secureHeaders({
      crossOriginResourcePolicy: "cross-origin",
    }),
  );
  /*
   * CardDAV OPTIONS must advertise DAV/Allow. hono/cors short-circuits OPTIONS
   * and drops those headers — macOS account verify then fails even when
   * PROPFIND auth succeeds. Answer CardDAV OPTIONS before cors runs.
   */
  app.use("*", async (c, next) => {
    if (c.req.method !== "OPTIONS") {
      await next();
      return;
    }
    const path = new URL(c.req.url).pathname;
    const isCardDav =
      path === "/.well-known/carddav" ||
      path.startsWith("/dav") ||
      path.startsWith("/principals");
    if (!isCardDav) {
      await next();
      return;
    }
    return c.body(null, 204, {
      Allow: "OPTIONS, GET, PUT, DELETE, PROPFIND, REPORT",
      DAV: "1, 3, addressbook, sync-collection",
    });
  });
  app.use(
    "*",
    cors({
      origin: (origin) => {
        if (
          corsOrigins.includes(origin) ||
          isDevGatewayOrigin(origin) ||
          isDesktopShellOrigin(origin) ||
          isDesignDevenvOrigin(origin)
        ) {
          return origin;
        }
        return undefined;
      },
      allowHeaders: [
        "Authorization",
        "Content-Type",
        "X-Filename",
        "X-Space-Site-Key",
        "Depth",
        "Prefer",
        "If-Match",
        "If-None-Match",
      ],
      allowMethods: [
        "GET",
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
        "OPTIONS",
        "PROPFIND",
        "REPORT",
      ],
    }),
  );
  const defaultBodyLimit = bodyLimit({
    maxSize: MAX_UPLOAD_BYTES,
    onError: (c) =>
      c.json(
        {
          error: "Request body too large",
          code: "payload_too_large" as const,
        },
        413,
      ),
  });
  app.use("*", async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    const streamedDocument =
      c.req.method === "PUT" &&
      (/^\/api\/v1\/documents\/[^/]+\/content\/raw\/?$/.test(pathname) ||
        pathname === "/internal/core-replication/vault/stream");
    if (!streamedDocument) return defaultBodyLimit(c, next);
    const length = c.req.header("content-length");
    if (length && Number(length) > MAX_DOCUMENT_FILE_BYTES) {
      return c.json(
        {
          error: "File exceeds 500 MB limit",
          code: "payload_too_large" as const,
        },
        413,
      );
    }
    // These handlers count bytes while spooling to disk, including chunked bodies.
    return next();
  });

  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      return error.getResponse();
    }
    console.error(error);
    return c.json(
      { error: "Internal server error", code: "internal_error" as const },
      500,
    );
  });

  // Public (no auth). `/api/v1/health` is registered here so `withAuth` on
  // `/api/v1/*` does not require a bearer for liveness/version probes.
  app.get("/health", (c) => c.json(healthPayload()));
  app.get("/api/v1/health", (c) => c.json(healthPayload()));

  app.get("/api/v1/openapi.json", (c) => {
    const document = generateOpenApi(fullApiContract, {
      info: {
        title: "BacksterOS API",
        version: "0.1.0",
        description:
          "REST API for BacksterOS agents and integrations. Human apps also use PowerSync (Phase 3).",
      },
      servers: [
        {
          url: process.env.PUBLIC_API_URL ?? "http://localhost:8788",
          description: "API base URL",
        },
      ],
    });

    return c.json(document);
  });

  const api = new Hono();
  registerApiRoutes(api);
  registerFileTaskCallbackRoutes(api);
  registerEmailAgentCallbackRoutes(api);
  registerPublicSchedulingRoutes(api);
  registerSpacesRoutes(api);
  registerSpacesPublishRoutes(api);
  registerSyncRoutes(api);
  registerOpsRoutes(api);
  registerDynamicIslandRoutes(api);
  registerTvTodayCountsRoutes(api);
  registerCoreReplicationRoutes(api);
  // CardDAV lives outside /api/v1 (iOS Contacts / Basic auth).
  registerCardDavRoutes(api);
  app.route("/", api);

  return app;
}
