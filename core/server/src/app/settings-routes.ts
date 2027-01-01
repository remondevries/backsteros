/**
 * settings-routes routes (OS-73 split from routes.ts).
 */
import { KimaiApiError } from "../lib/kimai-client.js";
import {
  AgentMailApiError,
  BunqApiError,
  BunqLiveApiRefusedError,
  GoogleCalendarApiError,
  GoogleDriveApiError,
  MapboxApiError,
  MoneybirdApiError,
  CursorAiError,
  IntegrationSettingsInputError,
  agentmailSettingsService,
  apiKeyService,
  autoReviewWebhookService,
  binarycocoaSettingsService,
  brandfetchSettingsService,
  pagespeedSettingsService,
  bunqSettingsService,
  buildWorkspaceSettingRestPayload,
  can,
  canManageApiKeys,
  circleService,
  cloudflareSettingsService,
  commitRestEntityWrite,
  cursorSettingsService,
  forbidden,
  getAuth,
  getCursorUsageForWorkspace,
  githubSettingsService,
  googleCalendarSettingsService,
  googleDriveSettingsService,
  googleSearchConsoleSettingsService,
  googleAnalyticsSettingsService,
  isRestLeaderFirstWrite,
  listCursorModels,
  ensureMeetingForExternalCalendarEventSchema,
  listExternalCalendarEventsQuerySchema,
  createExternalCalendarEventSchema,
  updateExternalCalendarEventSchema,
  mapboxGeocodeQuerySchema,
  mapboxSettingsService,
  mapboxStaticMapQuerySchema,
  meetingExternalCalendarHttpError,
  meetingService,
  moneybirdSettingsService,
  stripeSettingsService,
  bunqSandboxFundSchema,
  notFound,
  provisionBunqSandboxUserSchema,
  setBunqPaymentsPausedInputSchema,
  publishMeetingLive,
  recordMeetingDerivedCrmActivityRestSyncEvents,
  recordMeetingRestSyncEvent,
  recordWorkspaceSettingRestSyncEvent,
  isForeignKeyViolation,
  buildMeetingRestPayload,
  sanitizeWorkspaceSettings,
  testCursorConnection,
  transipSettingsService,
  unauthorized,
  updateAgentMailSettingsSchema,
  updateAutoReviewWebhookSettingsSchema,
  updateBinarycocoaSettingsSchema,
  updateBrandfetchSettingsSchema,
  updatePagespeedSettingsSchema,
  updateBunqSettingsSchema,
  updateCloudflareSettingsSchema,
  updateCursorSettingsSchema,
  updateGithubSettingsSchema,
  updateStripeSettingsSchema,
  updateGoogleCalendarSettingsSchema,
  updateGoogleDriveSettingsSchema,
  updateGoogleSearchConsoleSettingsSchema,
  updateGoogleAnalyticsSettingsSchema,
  updateMapboxSettingsSchema,
  updateMoneybirdSettingsSchema,
  updateTransipSettingsSchema,
  updateVaultStorageSettingsSchema,
  vaultSettingsService,
  z,
  zValidator,
} from "./route-deps.js";
import type {
  Hono,
} from "./route-deps.js";

type IntegrationSettingsRoute = {
  slug: string;
  label: string;
  get(workspaceId: string): Promise<unknown>;
  /** Resolves `null` when the body fails the update schema. */
  update(workspaceId: string, body: unknown): Promise<unknown>;
  test(workspaceId: string): Promise<unknown>;
};

/** GET / PATCH / GET test for one `/api/v1/settings/{slug}` integration. */
function integrationSettingsRoute<TPatch>(route: {
  slug: string;
  label: string;
  schema: z.ZodType<TPatch>;
  get(workspaceId: string): Promise<unknown>;
  update(workspaceId: string, patch: TPatch): Promise<unknown>;
  test(workspaceId: string): Promise<unknown>;
}): IntegrationSettingsRoute {
  return {
    slug: route.slug,
    label: route.label,
    get: route.get,
    async update(workspaceId, body) {
      const parsed = route.schema.safeParse(body);
      return parsed.success ? route.update(workspaceId, parsed.data) : null;
    },
    test: route.test,
  };
}

function registerIntegrationSecretSettingsRoutes(
  app: Hono,
  routes: IntegrationSettingsRoute[],
) {
  for (const route of routes) {
    const path = `/api/v1/settings/${route.slug}`;
    app.get(path, async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
      return c.json(await route.get(auth.workspaceId));
    });
    app.patch(path, async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
      let updated: unknown;
      try {
        updated = await route.update(auth.workspaceId, await c.req.json());
      } catch (error) {
        if (!(error instanceof IntegrationSettingsInputError)) throw error;
        return c.json({ error: error.message, code: "bad_request" }, 400);
      }
      if (updated === null) {
        return c.json(
          { error: `Invalid ${route.label} settings`, code: "bad_request" },
          400,
        );
      }
      return c.json(updated);
    });
    app.get(`${path}/test`, async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
      return c.json(await route.test(auth.workspaceId));
    });
  }
}

export function registerSettingsRoutes(app: Hono) {
  app.get("/api/v1/settings", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    const settings = sanitizeWorkspaceSettings(
      (await circleService.getSettings(auth.workspaceId)) as Record<
        string,
        unknown
      >,
    );
    return c.json({ settings });
  });
  app.get("/api/v1/settings/storage", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    await vaultSettingsService.warmVaultPathCache(auth.workspaceId);
    return c.json(
      await vaultSettingsService.getVaultStorageSettings(auth.workspaceId),
    );
  });
  app.patch("/api/v1/settings/storage", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateVaultStorageSettingsSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid vault settings", code: "bad_request" }, 400);
    }
    try {
      return c.json(
        await vaultSettingsService.updateVaultStorageSettings(
          auth.workspaceId,
          parsed.data.vaultPath,
        ),
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Could not set vault path";
      if (message === "VAULT_PATH_REQUIRED") {
        return c.json({ error: "Vault path is required", code: "bad_request" }, 400);
      }
      if (message === "VAULT_PATH_CLOUD_FORBIDDEN") {
        return c.json(
          {
            error: "vaultPath is machine-local and cannot be set on cloud-core",
            code: "vault_path_cloud_forbidden",
          },
          400,
        );
      }
      return c.json(
        {
          error: `Vault path is not usable: ${message}`,
          code: "bad_request",
        },
        400,
      );
    }
  });
  app.get("/api/v1/settings/cursor", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(await cursorSettingsService.getCursorSettings(auth.workspaceId));
  });
  app.patch("/api/v1/settings/cursor", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateCursorSettingsSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid Cursor settings", code: "bad_request" }, 400);
    }
    const patch = parsed.data;
    const touchesWorkspaceSettings =
      patch.researchEnabled !== undefined ||
      patch.researchModel !== undefined ||
      patch.researchInstructions !== undefined;

    if (isRestLeaderFirstWrite()) {
      if (patch.apiKey !== undefined) {
        await cursorSettingsService.updateCursorApiKey(
          auth.workspaceId,
          patch.apiKey,
        );
      }
      if (touchesWorkspaceSettings) {
        const current = (await circleService.getSettings(
          auth.workspaceId,
        )) as Record<string, unknown>;
        const settingsPatch =
          cursorSettingsService.buildCursorWorkspaceSettingsPatch(
            current,
            patch,
          );
        if (settingsPatch) {
          await commitRestEntityWrite({
            workspaceId: auth.workspaceId,
            entity: "workspace_setting",
            entityId: auth.workspaceId,
            operation: "upsert",
            payload: buildWorkspaceSettingRestPayload(
              auth.workspaceId,
              settingsPatch,
            ),
          });
        }
      }
      return c.json(
        await cursorSettingsService.getCursorSettings(auth.workspaceId),
      );
    }

    const result = await cursorSettingsService.updateCursorSettings(
      auth.workspaceId,
      patch,
    );
    if (touchesWorkspaceSettings) {
      const settings = sanitizeWorkspaceSettings(
        (await circleService.getSettings(auth.workspaceId)) as Record<
          string,
          unknown
        >,
      );
      await recordWorkspaceSettingRestSyncEvent(auth.workspaceId, settings);
    }
    return c.json(result);
  });
  app.get("/api/v1/settings/cursor/models", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      const models = await listCursorModels(auth.workspaceId);
      return c.json({ models });
    } catch (error) {
      if (error instanceof CursorAiError && error.code === "missing_key") {
        return c.json({ error: error.message, code: "bad_request" }, 400);
      }
      return c.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Could not list Cursor models",
          code: "bad_request",
        },
        400,
      );
    }
  });
  app.get("/api/v1/settings/cursor/test", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(await testCursorConnection(auth.workspaceId));
  });
  app.get("/api/v1/settings/cursor/usage", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(await getCursorUsageForWorkspace(auth.workspaceId));
  });
  registerIntegrationSecretSettingsRoutes(app, [
    integrationSettingsRoute({
      slug: "moneybird",
      label: "Moneybird",
      schema: updateMoneybirdSettingsSchema,
      get: moneybirdSettingsService.getMoneybirdSettings,
      update: moneybirdSettingsService.updateMoneybirdSettings,
      test: moneybirdSettingsService.testMoneybirdConnection,
    }),
    integrationSettingsRoute({
      slug: "bunq",
      label: "bunq",
      schema: updateBunqSettingsSchema,
      get: bunqSettingsService.getBunqSettings,
      update: bunqSettingsService.updateBunqSettings,
      test: bunqSettingsService.testBunqConnection,
    }),
    integrationSettingsRoute({
      slug: "mapbox",
      label: "Mapbox",
      schema: updateMapboxSettingsSchema,
      get: mapboxSettingsService.getMapboxSettings,
      update: mapboxSettingsService.updateMapboxSettings,
      test: mapboxSettingsService.testMapboxConnection,
    }),
    integrationSettingsRoute({
      slug: "brandfetch",
      label: "Brandfetch",
      schema: updateBrandfetchSettingsSchema,
      get: brandfetchSettingsService.getBrandfetchSettings,
      update: brandfetchSettingsService.updateBrandfetchSettings,
      test: brandfetchSettingsService.testBrandfetchConnection,
    }),
    integrationSettingsRoute({
      slug: "pagespeed",
      label: "Google PageSpeed",
      schema: updatePagespeedSettingsSchema,
      get: pagespeedSettingsService.getPagespeedSettings,
      update: pagespeedSettingsService.updatePagespeedSettings,
      test: pagespeedSettingsService.testPagespeedConnection,
    }),
    integrationSettingsRoute({
      slug: "binarycocoa",
      label: "BinaryCocoa",
      schema: updateBinarycocoaSettingsSchema,
      get: binarycocoaSettingsService.getBinarycocoaSettings,
      update: binarycocoaSettingsService.updateBinarycocoaSettings,
      test: binarycocoaSettingsService.testBinarycocoaConnection,
    }),
    integrationSettingsRoute({
      slug: "github",
      label: "GitHub",
      schema: updateGithubSettingsSchema,
      get: githubSettingsService.getGithubSettings,
      update: githubSettingsService.updateGithubSettings,
      test: githubSettingsService.testGithubConnection,
    }),
    integrationSettingsRoute({
      slug: "stripe",
      label: "Stripe",
      schema: updateStripeSettingsSchema,
      get: stripeSettingsService.getStripeSettings,
      update: stripeSettingsService.updateStripeSettings,
      test: stripeSettingsService.testStripeConnection,
    }),
    integrationSettingsRoute({
      slug: "cloudflare",
      label: "Cloudflare",
      schema: updateCloudflareSettingsSchema,
      get: cloudflareSettingsService.getCloudflareSettings,
      update: cloudflareSettingsService.updateCloudflareSettings,
      test: cloudflareSettingsService.testCloudflareConnection,
    }),
  ]);
  app.get("/api/v1/settings/binarycocoa/time-sync-options", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(
        await binarycocoaSettingsService.listBinarycocoaTimeSyncOptions(
          auth.workspaceId,
        ),
      );
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof KimaiApiError
              ? error.message
              : "Could not load BinaryCocoa projects.",
          code: "bad_request",
        },
        400,
      );
    }
  });
  app.get("/api/v1/settings/moneybird/administrations", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      const administrations =
        await moneybirdSettingsService.listMoneybirdAdministrations(
          auth.workspaceId,
        );
      return c.json({ administrations });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not list Moneybird administrations";
      const status =
        error instanceof MoneybirdApiError && error.status === 401 ? 400 : 400;
      return c.json({ error: message, code: "bad_request" }, status);
    }
  });
  app.post("/api/v1/settings/bunq/connect", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    try {
      return c.json(
        await bunqSettingsService.connectBunq(auth.workspaceId),
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not connect bunq";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });
  app.post(
    "/api/v1/settings/bunq/payments-paused",
    zValidator("json", setBunqPaymentsPausedInputSchema),
    async (c) => {
      const auth = getAuth(c);
      const { paused } = c.req.valid("json");
      try {
        await bunqSettingsService.toggleBunqPaymentsPaused(
          auth,
          paused,
        );
        return c.json(await bunqSettingsService.getBunqSettings(auth.workspaceId));
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 403) return c.json(forbidden(), 403);
        const message =
          error instanceof Error ? error.message : "Could not update pause flag";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.post("/api/v1/settings/bunq/ensure-bank-account", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write") && !can(auth, "finance:write")) {
      return c.json(forbidden(), 403);
    }
    try {
      const { ensureBunqPersonalBankAccount } = await import(
        "../services/bunq-personal-bank-account.js"
      );
      const account = await ensureBunqPersonalBankAccount(auth.workspaceId);
      return c.json(account);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not ensure Bunq Personal bank account";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });
  app.post("/api/v1/settings/stripe/ensure-bank-account", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write") && !can(auth, "finance:write")) {
      return c.json(forbidden(), 403);
    }
    try {
      const { ensureStripeBankAccount } = await import(
        "../services/stripe-bank-account.js"
      );
      const account = await ensureStripeBankAccount(auth.workspaceId);
      return c.json(account);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not ensure Stripe bank account";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });
  app.post(
    "/api/v1/settings/bunq/sandbox-user",
    zValidator("json", provisionBunqSandboxUserSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
      const body = c.req.valid("json");
      try {
        return c.json(
          await bunqSettingsService.provisionBunqSandboxUser(
            auth.workspaceId,
            body.permittedIps,
          ),
        );
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Could not provision bunq sandbox user";
        const refused = error instanceof BunqLiveApiRefusedError;
        const apiError = error instanceof BunqApiError;
        return c.json(
          { error: message, code: "bad_request" },
          refused || apiError ? 400 : 400,
        );
      }
    },
  );
  app.post(
    "/api/v1/settings/bunq/sandbox-fund",
    zValidator("json", bunqSandboxFundSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "settings:write") && !can(auth, "finance:write")) {
        return c.json(forbidden(), 403);
      }
      const body = c.req.valid("json");
      try {
        return c.json(
          await bunqSettingsService.fundBunqSandboxFromSugarDaddy(
            auth.workspaceId,
            body.amountValue,
          ),
        );
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Could not fund bunq sandbox via Sugar Daddy";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  /**
   * Moneybird → Lemo Design portal email triggers.
   * - sales_invoice_send_manually → invoice email (+ marks invoice eligible for reminders)
   * - sales_invoice_state_changed_to_late → reminder ladder only if Manual/portal-sent
   * - sales_invoice_state_changed_to_paid → cancel pending reminders
   * Public URL: https://agent.backsteros.com/api/v1/webhooks/moneybird
   * Moneybird webhook `enabled_events` must include all three (see
   * MONEYBIRD_REMINDER_WEBHOOK_EVENTS). Missing late/paid means the ladder
   * never starts and paid never cancels until the tick reconcile GETs state.
   */
  app.post("/api/v1/webhooks/moneybird", async (c) => {
    const {
      isMoneybirdWebhookAuthConfigured,
      matchMoneybirdWebhook,
    } = await import("../lib/moneybird-webhook-auth.js");
    const { handleMoneybirdManualSendWebhook } = await import(
      "../lib/moneybird-manual-send.js"
    );
    const {
      handleMoneybirdLateReminderWebhook,
      handleMoneybirdPaidCancelReminders,
    } = await import("../lib/moneybird-invoice-reminders.js");

    const rawBody = await c.req.text();
    let payload: {
      action?: string;
      entity_id?: string | number;
      webhook_token?: string;
      entity?: Record<string, unknown> | null;
    };
    try {
      payload = JSON.parse(rawBody) as typeof payload;
    } catch {
      return c.json({ error: "Invalid JSON body", code: "bad_request" }, 400);
    }

    // Moneybird probes the URL with HTTP 200 on create (before tokens exist).
    // Always ACK; only process when auth is configured and verifies.
    if (!isMoneybirdWebhookAuthConfigured()) {
      return c.json({
        received: true,
        skipped: "auth_not_configured",
      });
    }

    const webhook = matchMoneybirdWebhook({
      rawBody,
      signatureHeader: c.req.header("moneybird-signature"),
      payloadToken:
        typeof payload.webhook_token === "string" ? payload.webhook_token : null,
    });
    if (!webhook) {
      return c.json({ received: true, skipped: "unauthorized" });
    }

    try {
      const { handleMoneybirdFinancialStatementWebhook } = await import(
        "../services/finance/moneybird-statement-webhook.js"
      );
      const statement = await handleMoneybirdFinancialStatementWebhook(payload);
      if (statement.handled) {
        return c.json({ received: true, ...statement });
      }
      // The finance webhook only ever starts a read-only ledger sync.
      if (webhook === "finance") {
        return c.json({ received: true, handled: false, skipped: statement.skipped });
      }

      const manual = await handleMoneybirdManualSendWebhook(payload);
      if (manual.handled) {
        return c.json({ received: true, ...manual });
      }

      const late = await handleMoneybirdLateReminderWebhook(payload);
      if (late.handled) {
        return c.json({ received: true, ...late });
      }

      const paid = await handleMoneybirdPaidCancelReminders(payload);
      if (paid.handled) {
        return c.json({ received: true, ...paid });
      }

      return c.json({
        received: true,
        handled: false,
        skipped: manual.skipped || late.skipped || paid.skipped,
      });
    } catch (error) {
      const status =
        error &&
        typeof error === "object" &&
        "status" in error &&
        typeof (error as { status: unknown }).status === "number"
          ? (error as { status: number }).status
          : 500;
      const message =
        error instanceof Error ? error.message : "Webhook handler failed";
      return c.json(
        {
          error: message,
          code: status === 500 ? "internal_error" : "bad_request",
        },
        status as 400 | 422 | 500 | 502 | 503,
      );
    }
  });
  app.get("/api/v1/settings/google-calendar", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    const origin = new URL(c.req.url).origin;
    return c.json(
      await googleCalendarSettingsService.getGoogleCalendarSettings(
        auth.workspaceId,
        origin,
      ),
    );
  });
  app.patch("/api/v1/settings/google-calendar", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateGoogleCalendarSettingsSchema.safeParse(
      await c.req.json(),
    );
    if (!parsed.success) {
      return c.json(
        { error: "Invalid Google Calendar settings", code: "bad_request" },
        400,
      );
    }
    const origin = new URL(c.req.url).origin;
    try {
      return c.json(
        await googleCalendarSettingsService.updateGoogleCalendarSettings(
          auth.workspaceId,
          parsed.data,
          origin,
        ),
      );
    } catch (error) {
      if (error instanceof Error && error.message === "TASK_LABEL_NOT_FOUND") {
        return c.json({ error: "Label not found", code: "bad_request" }, 400);
      }
      throw error;
    }
  });
  app.get("/api/v1/settings/google-calendar/test", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(
      await googleCalendarSettingsService.testGoogleCalendarConnection(
        auth.workspaceId,
      ),
    );
  });
  app.post("/api/v1/settings/google-calendar/oauth/start", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    try {
      const origin = new URL(c.req.url).origin;
      return c.json(
        await googleCalendarSettingsService.startGoogleCalendarOAuth(
          auth.workspaceId,
          origin,
        ),
      );
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Could not start Google Calendar OAuth",
          code: "bad_request",
        },
        400,
      );
    }
  });
  app.get("/api/v1/settings/google-calendar/oauth/callback", async (c) => {
    const result =
      await googleCalendarSettingsService.completeGoogleCalendarOAuth({
        code: c.req.query("code") ?? null,
        state: c.req.query("state") ?? null,
        error: c.req.query("error") ?? null,
      });
    const title = result.ok ? "Google Calendar connected" : "Connection failed";
    const color = result.ok ? "#166534" : "#991b1b";
    return c.html(
      `<!doctype html><html><head><meta charset="utf-8"/><title>${title}</title></head><body style="font-family:system-ui,sans-serif;padding:2rem;max-width:36rem;line-height:1.5"><h1 style="color:${color}">${title}</h1><p>${result.message.replace(/</g, "&lt;")}</p><p>You can close this tab and return to BacksterOS Settings → Integrations → Google Calendar.</p></body></html>`,
      result.ok ? 200 : 400,
    );
  });
  app.get("/api/v1/settings/google-calendar/calendars", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      const calendars =
        await googleCalendarSettingsService.listGoogleCalendars(
          auth.workspaceId,
        );
      return c.json({ calendars });
    } catch (error) {
      const message =
        error instanceof GoogleCalendarApiError || error instanceof Error
          ? error.message
          : "Could not list Google calendars";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });
  app.post("/api/v1/settings/google-calendar/sync", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    return c.json(
      await googleCalendarSettingsService.syncGoogleCalendar(auth.workspaceId),
    );
  });
  /**
   * bunq MUTATION callback → instant read-only transaction sync.
   * Public URL: https://agent.backsteros.com/api/v1/webhooks/bunq/<BUNQ_CALLBACK_TOKEN>
   * The path token is the auth; the body is ignored (sync re-reads the API).
   * Always 200 so bunq never retries a callback we chose to skip.
   */
  app.post("/api/v1/webhooks/bunq/:token", async (c) => {
    const { handleBunqCallback, isAuthorizedBunqCallback } = await import(
      "../services/finance/bunq-callbacks.js"
    );
    if (!isAuthorizedBunqCallback(c.req.param("token"))) {
      return c.json({ received: true, skipped: "unauthorized" });
    }
    try {
      return c.json({ received: true, ...(await handleBunqCallback()) });
    } catch (error) {
      console.warn(
        "[bunq-callback] failed:",
        error instanceof Error ? error.message : error,
      );
      return c.json({ received: true, handled: false, skipped: "error" });
    }
  });

  app.post("/api/v1/webhooks/google-calendar", async (c) => {
    const result =
      await googleCalendarSettingsService.handleGoogleCalendarWebhook({
        channelId: c.req.header("X-Goog-Channel-ID") ?? null,
        channelToken: c.req.header("X-Goog-Channel-Token") ?? null,
        resourceState: c.req.header("X-Goog-Resource-State") ?? null,
      });
    return c.body(null, result.status);
  });
  app.get("/api/v1/settings/google-drive", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    const origin = new URL(c.req.url).origin;
    return c.json(
      await googleDriveSettingsService.getGoogleDriveSettings(
        auth.workspaceId,
        origin,
      ),
    );
  });
  app.patch("/api/v1/settings/google-drive", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateGoogleDriveSettingsSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: "Invalid Google Drive settings", code: "bad_request" },
        400,
      );
    }
    const origin = new URL(c.req.url).origin;
    return c.json(
      await googleDriveSettingsService.updateGoogleDriveSettings(
        auth.workspaceId,
        parsed.data,
        origin,
      ),
    );
  });
  app.get("/api/v1/settings/google-drive/test", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(
      await googleDriveSettingsService.testGoogleDriveConnection(
        auth.workspaceId,
      ),
    );
  });
  app.post("/api/v1/settings/google-drive/oauth/start", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    try {
      const origin = new URL(c.req.url).origin;
      return c.json(
        await googleDriveSettingsService.startGoogleDriveOAuth(
          auth.workspaceId,
          origin,
        ),
      );
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Could not start Google Drive OAuth",
          code: "bad_request",
        },
        400,
      );
    }
  });
  app.get("/api/v1/settings/google-drive/oauth/callback", async (c) => {
    const result = await googleDriveSettingsService.completeGoogleDriveOAuth({
      code: c.req.query("code") ?? null,
      state: c.req.query("state") ?? null,
      error: c.req.query("error") ?? null,
    });
    const title = result.ok ? "Google Drive connected" : "Connection failed";
    const color = result.ok ? "#166534" : "#991b1b";
    return c.html(
      `<!doctype html><html><head><meta charset="utf-8"/><title>${title}</title></head><body style="font-family:system-ui,sans-serif;padding:2rem;max-width:36rem;line-height:1.5"><h1 style="color:${color}">${title}</h1><p>${result.message.replace(/</g, "&lt;")}</p><p>You can close this tab and return to BacksterOS Settings → Integrations → Google Drive.</p></body></html>`,
      result.ok ? 200 : 400,
    );
  });
  app.get("/api/v1/settings/google-search-console", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    const origin = new URL(c.req.url).origin;
    return c.json(
      await googleSearchConsoleSettingsService.getGoogleSearchConsoleSettings(
        auth.workspaceId,
        origin,
      ),
    );
  });
  app.patch("/api/v1/settings/google-search-console", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateGoogleSearchConsoleSettingsSchema.safeParse(
      await c.req.json(),
    );
    if (!parsed.success) {
      return c.json(
        {
          error: "Invalid Google Search Console settings",
          code: "bad_request",
        },
        400,
      );
    }
    const origin = new URL(c.req.url).origin;
    return c.json(
      await googleSearchConsoleSettingsService.updateGoogleSearchConsoleSettings(
        auth.workspaceId,
        parsed.data,
        origin,
      ),
    );
  });
  app.get("/api/v1/settings/google-search-console/test", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(
      await googleSearchConsoleSettingsService.testGoogleSearchConsoleConnection(
        auth.workspaceId,
      ),
    );
  });
  app.post("/api/v1/settings/google-search-console/oauth/start", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    try {
      const origin = new URL(c.req.url).origin;
      return c.json(
        await googleSearchConsoleSettingsService.startGoogleSearchConsoleOAuth(
          auth.workspaceId,
          origin,
        ),
      );
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Could not start Google Search Console OAuth",
          code: "bad_request",
        },
        400,
      );
    }
  });
  app.get("/api/v1/settings/google-search-console/oauth/callback", async (c) => {
    const result =
      await googleSearchConsoleSettingsService.completeGoogleSearchConsoleOAuth({
        code: c.req.query("code") ?? null,
        state: c.req.query("state") ?? null,
        error: c.req.query("error") ?? null,
      });
    const title = result.ok
      ? "Google Search Console connected"
      : "Connection failed";
    const color = result.ok ? "#166534" : "#991b1b";
    return c.html(
      `<!doctype html><html><head><meta charset="utf-8"/><title>${title}</title></head><body style="font-family:system-ui,sans-serif;padding:2rem;max-width:36rem;line-height:1.5"><h1 style="color:${color}">${title}</h1><p>${result.message.replace(/</g, "&lt;")}</p><p>You can close this tab and return to Firm Settings → Extensions → Google Search Console.</p></body></html>`,
      result.ok ? 200 : 400,
    );
  });
  app.get("/api/v1/settings/google-analytics", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    const origin = new URL(c.req.url).origin;
    return c.json(
      await googleAnalyticsSettingsService.getGoogleAnalyticsSettings(
        auth.workspaceId,
        origin,
      ),
    );
  });
  app.patch("/api/v1/settings/google-analytics", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateGoogleAnalyticsSettingsSchema.safeParse(
      await c.req.json(),
    );
    if (!parsed.success) {
      return c.json(
        {
          error: "Invalid Google Analytics settings",
          code: "bad_request",
        },
        400,
      );
    }
    const origin = new URL(c.req.url).origin;
    return c.json(
      await googleAnalyticsSettingsService.updateGoogleAnalyticsSettings(
        auth.workspaceId,
        parsed.data,
        origin,
      ),
    );
  });
  app.get("/api/v1/settings/google-analytics/test", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(
      await googleAnalyticsSettingsService.testGoogleAnalyticsConnection(
        auth.workspaceId,
      ),
    );
  });
  app.post("/api/v1/settings/google-analytics/oauth/start", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    try {
      const origin = new URL(c.req.url).origin;
      return c.json(
        await googleAnalyticsSettingsService.startGoogleAnalyticsOAuth(
          auth.workspaceId,
          origin,
        ),
      );
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Could not start Google Analytics OAuth",
          code: "bad_request",
        },
        400,
      );
    }
  });
  app.get("/api/v1/settings/google-analytics/oauth/callback", async (c) => {
    const result =
      await googleAnalyticsSettingsService.completeGoogleAnalyticsOAuth({
        code: c.req.query("code") ?? null,
        state: c.req.query("state") ?? null,
        error: c.req.query("error") ?? null,
      });
    const title = result.ok
      ? "Google Analytics connected"
      : "Connection failed";
    const color = result.ok ? "#166534" : "#991b1b";
    return c.html(
      `<!doctype html><html><head><meta charset="utf-8"/><title>${title}</title></head><body style="font-family:system-ui,sans-serif;padding:2rem;max-width:36rem;line-height:1.5"><h1 style="color:${color}">${title}</h1><p>${result.message.replace(/</g, "&lt;")}</p><p>You can close this tab and return to Firm Settings → Extensions → Google Analytics.</p></body></html>`,
      result.ok ? 200 : 400,
    );
  });
  app.get("/api/v1/settings/google-drive/picker", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(
        await googleDriveSettingsService.getGoogleDrivePickerSession(
          auth.workspaceId,
        ),
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not start Google Drive picker";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });
  app.get("/api/v1/settings/google-drive/files", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(
        await googleDriveSettingsService.listGoogleDriveFiles(auth.workspaceId, {
          q: c.req.query("q") ?? undefined,
          pageToken: c.req.query("pageToken") ?? undefined,
        }),
      );
    } catch (error) {
      const message =
        error instanceof GoogleDriveApiError || error instanceof Error
          ? error.message
          : "Could not list Google Drive files";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });
  app.get("/api/v1/settings/google-drive/files/:id", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(
        await googleDriveSettingsService.getGoogleDriveFile(
          auth.workspaceId,
          c.req.param("id"),
        ),
      );
    } catch (error) {
      const message =
        error instanceof GoogleDriveApiError || error instanceof Error
          ? error.message
          : "Could not load Google Drive file";
      const status =
        error instanceof GoogleDriveApiError && error.status === 404
          ? 404
          : 400;
      return c.json(
        { error: message, code: status === 404 ? "not_found" : "bad_request" },
        status,
      );
    }
  });
  app.get("/api/v1/settings/google-drive/files/:id/content", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      const upstream =
        await googleDriveSettingsService.streamGoogleDriveFileContent(
          auth.workspaceId,
          c.req.param("id"),
          { range: c.req.header("Range") },
        );
      const headers = new Headers();
      const passThrough = [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
        "cache-control",
      ] as const;
      for (const key of passThrough) {
        const value = upstream.headers.get(key);
        if (value) headers.set(key, value);
      }
      if (!headers.has("accept-ranges")) {
        headers.set("accept-ranges", "bytes");
      }
      headers.set("cache-control", "private, no-store");
      return new Response(upstream.body, {
        status: upstream.status,
        headers,
      });
    } catch (error) {
      const message =
        error instanceof GoogleDriveApiError || error instanceof Error
          ? error.message
          : "Could not stream Google Drive file";
      const status =
        error instanceof GoogleDriveApiError && error.status === 404
          ? 404
          : 400;
      return c.json(
        { error: message, code: status === 404 ? "not_found" : "bad_request" },
        status,
      );
    }
  });
  app.get("/api/v1/settings/google-drive/files/:id/thumbnail", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      const upstream =
        await googleDriveSettingsService.streamGoogleDriveThumbnail(
          auth.workspaceId,
          c.req.param("id"),
        );
      const headers = new Headers();
      const contentType = upstream.headers.get("content-type");
      if (contentType) headers.set("content-type", contentType);
      const contentLength = upstream.headers.get("content-length");
      if (contentLength) headers.set("content-length", contentLength);
      headers.set("cache-control", "private, max-age=300");
      return new Response(upstream.body, {
        status: upstream.status,
        headers,
      });
    } catch (error) {
      const message =
        error instanceof GoogleDriveApiError || error instanceof Error
          ? error.message
          : "Could not load Drive thumbnail";
      const status =
        error instanceof GoogleDriveApiError && error.status === 404
          ? 404
          : 400;
      return c.json(
        { error: message, code: status === 404 ? "not_found" : "bad_request" },
        status,
      );
    }
  });
  app.get("/api/v1/external-calendar-events", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:read") && !can(auth, "settings:read")) {
      return c.json(forbidden(), 403);
    }
    const parsed = listExternalCalendarEventsQuerySchema.safeParse({
      from: c.req.query("from") || undefined,
      to: c.req.query("to") || undefined,
      provider: c.req.query("provider") || undefined,
      icalUid: c.req.query("icalUid") || undefined,
    });
    if (!parsed.success) {
      return c.json(
        { error: "Invalid external calendar query", code: "bad_request" },
        400,
      );
    }
    return c.json({
      events: await googleCalendarSettingsService.listExternalCalendarEvents(
        auth.workspaceId,
        parsed.data,
      ),
    });
  });
  app.post(
    "/api/v1/external-calendar-events",
    zValidator("json", createExternalCalendarEventSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "tasks:write") && !can(auth, "settings:write")) {
        return c.json(forbidden(), 403);
      }
      try {
        const event =
          await googleCalendarSettingsService.createExternalCalendarEvent(
            auth.workspaceId,
            c.req.valid("json"),
          );
        return c.json(event);
      } catch (error) {
        const message =
          error instanceof GoogleCalendarApiError || error instanceof Error
            ? error.message
            : "Could not create external calendar event";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.get("/api/v1/external-calendar-events/:id", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:read") && !can(auth, "settings:read")) {
      return c.json(forbidden(), 403);
    }
    const event = await googleCalendarSettingsService.getExternalCalendarEvent(
      auth.workspaceId,
      c.req.param("id"),
    );
    if (!event) return c.json(notFound("External calendar event"), 404);
    return c.json(event);
  });
  app.patch(
    "/api/v1/external-calendar-events/:id",
    zValidator("json", updateExternalCalendarEventSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "tasks:write") && !can(auth, "settings:write")) {
        return c.json(forbidden(), 403);
      }
      try {
        const event =
          await googleCalendarSettingsService.updateExternalCalendarEvent(
            auth.workspaceId,
            c.req.param("id"),
            c.req.valid("json"),
          );
        if (!event) return c.json(notFound("External calendar event"), 404);
        return c.json(event);
      } catch (error) {
        const message =
          error instanceof GoogleCalendarApiError || error instanceof Error
            ? error.message
            : "Could not update external calendar event";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.delete("/api/v1/external-calendar-events/:id", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "tasks:write") && !can(auth, "settings:write")) {
      return c.json(forbidden(), 403);
    }
    try {
      const scopeRaw = c.req.query("recurrenceDeleteScope")?.trim();
      const recurrenceDeleteScope =
        scopeRaw === "this" ||
        scopeRaw === "following" ||
        scopeRaw === "series"
          ? scopeRaw
          : undefined;
      const result =
        await googleCalendarSettingsService.deleteExternalCalendarEvent(
          auth.workspaceId,
          c.req.param("id"),
          { recurrenceDeleteScope },
        );
      if (!result) return c.json(notFound("External calendar event"), 404);
      for (const meeting of result.deletedMeetings) {
        await recordMeetingRestSyncEvent(
          auth.workspaceId,
          meeting,
          "delete",
        );
        await recordMeetingDerivedCrmActivityRestSyncEvents(
          auth.workspaceId,
          meeting.id,
        );
        publishMeetingLive(auth, meeting.id, {
          projectId: meeting.projectId ?? null,
          operation: "delete",
        });
      }
      return c.json({
        id: result.id,
        provider: result.provider,
        remoteDeleted: result.remoteDeleted,
        deletedMeetingIds: result.deletedMeetings.map((row) => row.id),
      });
    } catch (error) {
      const message =
        error instanceof GoogleCalendarApiError || error instanceof Error
          ? error.message
          : "Could not delete external calendar event";
      return c.json({ error: message, code: "bad_request" }, 400);
    }
  });
  app.post(
    "/api/v1/external-calendar-events/:id/ensure-meeting",
    zValidator("json", ensureMeetingForExternalCalendarEventSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "tasks:write") && !can(auth, "settings:write")) {
        return c.json(forbidden(), 403);
      }
      try {
        const body = c.req.valid("json");
        const result = await meetingService.ensureMeetingForExternalCalendarEvent(
          auth.workspaceId,
          c.req.param("id"),
          body,
        );
        const enriched =
          body.summary !== undefined ||
          body.notes !== undefined ||
          body.transcription !== undefined ||
          body.status !== undefined ||
          body.projectId !== undefined ||
          body.organizationId !== undefined ||
          body.attendeeContactIds !== undefined ||
          body.format !== undefined ||
          body.locationOrganizationId !== undefined ||
          body.trackedMinutes !== undefined ||
          body.trackedDurationSeconds !== undefined;
        if (result.created || enriched) {
          if (isRestLeaderFirstWrite()) {
            // Always ship the current meeting shell fields. A partial upsert
            // (attendees-only) must not wipe title/schedule owned by Google.
            await commitRestEntityWrite({
              workspaceId: auth.workspaceId,
              entity: "meeting",
              entityId: result.row.id,
              operation: "upsert",
              payload: buildMeetingRestPayload(result.row.id, {
                title: result.meeting.title,
                startAt: result.meeting.startAt,
                endAt: result.meeting.endAt,
                location: result.meeting.location,
                format: body.format ?? result.meeting.format,
                status: body.status ?? result.meeting.status,
                externalCalendarEventId:
                  result.row.externalCalendarEventId ?? undefined,
                summary:
                  body.summary !== undefined
                    ? body.summary
                    : result.meeting.summary,
                notes:
                  body.notes !== undefined ? body.notes : result.meeting.notes,
                transcription:
                  body.transcription !== undefined
                    ? body.transcription
                    : result.meeting.transcription,
                projectId:
                  body.projectId !== undefined
                    ? body.projectId
                    : result.meeting.projectId,
                organizationId:
                  body.organizationId !== undefined
                    ? body.organizationId
                    : result.meeting.organizationId,
                attendeeContactIds:
                  body.attendeeContactIds !== undefined
                    ? body.attendeeContactIds
                    : result.meeting.attendeeContactIds,
                locationOrganizationId:
                  body.locationOrganizationId !== undefined
                    ? body.locationOrganizationId
                    : result.meeting.locationOrganizationId,
                trackedMinutes:
                  body.trackedMinutes !== undefined
                    ? body.trackedMinutes
                    : result.meeting.trackedMinutes,
                trackedDurationSeconds:
                  body.trackedDurationSeconds !== undefined
                    ? body.trackedDurationSeconds
                    : result.meeting.trackedDurationSeconds,
              }),
            });
          } else {
            await recordMeetingRestSyncEvent(
              auth.workspaceId,
              result.row,
              "upsert",
            );
            await recordMeetingDerivedCrmActivityRestSyncEvents(
              auth.workspaceId,
              result.row.id,
            );
          }
          publishMeetingLive(auth, result.row.id, {
            projectId: result.row.projectId ?? null,
            operation: "upsert",
          });
        }
        return c.json({
          meeting: result.meeting,
          created: result.created,
        });
      } catch (error) {
        const linkError = meetingExternalCalendarHttpError(error);
        if (linkError) return c.json(linkError.body, linkError.status);
        if (isForeignKeyViolation(error)) {
          return c.json(
            {
              error: {
                code: "unknown_external_calendar_event",
                message:
                  "No synced Google Calendar event matches this id. Sync Google Calendar first.",
              },
            },
            422,
          );
        }
        throw error;
      }
    },
  );
  app.get("/api/v1/settings/transip", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(
      await transipSettingsService.getTransipSettings(auth.workspaceId),
    );
  });
  app.patch("/api/v1/settings/transip", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateTransipSettingsSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: "Invalid TransIP settings", code: "bad_request" },
        400,
      );
    }
    return c.json(
      await transipSettingsService.updateTransipSettings(
        auth.workspaceId,
        parsed.data,
      ),
    );
  });
  app.get("/api/v1/settings/transip/test", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(
      await transipSettingsService.testTransipConnection(auth.workspaceId),
    );
  });
  app.get(
    "/api/v1/mapbox/geocode",
    zValidator("query", mapboxGeocodeQuerySchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "settings:read") && !can(auth, "contacts:write")) {
        return c.json(forbidden(), 403);
      }
      const { q, country, limit } = c.req.valid("query");
      try {
        if (limit != null && limit > 1) {
          const results = await mapboxSettingsService.geocodeSuggest(
            auth.workspaceId,
            q,
            { country, limit },
          );
          return c.json({
            result: results[0] ?? null,
            results,
          });
        }
        const result = await mapboxSettingsService.geocodeQuery(
          auth.workspaceId,
          q,
          { country },
        );
        return c.json({ result });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Mapbox geocode failed";
        const status =
          error instanceof MapboxApiError && error.status === 401 ? 400 : 400;
        return c.json({ error: message, code: "bad_request" }, status);
      }
    },
  );
  app.get(
    "/api/v1/mapbox/static-map",
    zValidator("query", mapboxStaticMapQuerySchema),
    async (c) => {
      const auth = getAuth(c);
      if (!can(auth, "settings:read") && !can(auth, "contacts:read")) {
        return c.json(forbidden(), 403);
      }
      const query = c.req.valid("query");
      try {
        const png = await mapboxSettingsService.fetchStaticMapPng(
          auth.workspaceId,
          {
            latitude: query.lat,
            longitude: query.lng,
            zoom: query.z,
            width: query.width,
            height: query.height,
          },
        );
        return new Response(png, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "cache-control": "private, max-age=3600",
          },
        });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Mapbox static map failed";
        return c.json({ error: message, code: "bad_request" }, 400);
      }
    },
  );
  app.get("/api/v1/settings/agentmail", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      return c.json(
        await agentmailSettingsService.getAgentMailSettings(auth.workspaceId),
      );
    } catch (error) {
      console.error("AgentMail settings read failed:", error);
      return c.json(
        {
          error: agentmailSettingsService.formatAgentMailSettingsError(error),
          code: "bad_request" as const,
        },
        400,
      );
    }
  });
  /** Portal / staff transactional mail (invite, password reset) via AgentMail noreply. */
  app.post("/api/v1/mail/transactional", async (c) => {
    const auth = getAuth(c);
    if (
      !can(auth, "email:send") &&
      !can(auth, "settings:write") &&
      !can(auth, "contacts:write")
    ) {
      return c.json(forbidden(), 403);
    }
    const body = (await c.req.json().catch(() => null)) as {
      to?: string;
      subject?: string;
      html?: string;
      text?: string;
      locale?: string | null;
      /** general (hallo/hello) or invoice (financieel/financials). */
      purpose?: string | null;
      attachments?: Array<{
        filename?: string;
        contentType?: string;
        contentBase64?: string;
      }>;
    } | null;
    const to = body?.to?.trim() ?? "";
    const subject = body?.subject?.trim() ?? "";
    const html = body?.html ?? "";
    const text = body?.text ?? "";
    if (!to || !subject || (!html.trim() && !text.trim())) {
      return c.json(
        {
          error: "to, subject, and html or text are required",
          code: "bad_request",
        },
        400,
      );
    }
    const attachments = (body?.attachments ?? [])
      .map((attachment) => {
        const filename = attachment.filename?.trim() ?? "";
        const contentBase64 = attachment.contentBase64?.trim() ?? "";
        const contentType =
          attachment.contentType?.trim() || "application/octet-stream";
        if (!filename || !contentBase64) return null;
        return { filename, contentType, contentBase64 };
      })
      .filter((row): row is NonNullable<typeof row> => Boolean(row));
    try {
      const { sendTransactionalAgentMail } = await import(
        "../services/agentmail-transactional.js"
      );
      const result = await sendTransactionalAgentMail(auth.workspaceId, {
        to,
        subject,
        html: html || text,
        text: text || html,
        locale: body?.locale ?? null,
        purpose: body?.purpose ?? null,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      return c.json({ ok: true, ...result });
    } catch (error) {
      console.error("Transactional AgentMail send failed:", error);
      const message =
        error instanceof Error ? error.message : "Failed to send email";
      return c.json({ error: message, code: "mail_send_failed" }, 502);
    }
  });
  app.patch("/api/v1/settings/agentmail", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:write")) return c.json(forbidden(), 403);
    const parsed = updateAgentMailSettingsSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(
        { error: "Invalid AgentMail settings", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        await agentmailSettingsService.updateAgentMailSettings(
          auth.workspaceId,
          parsed.data,
        ),
      );
    } catch (error) {
      console.error("AgentMail settings update failed:", error);
      return c.json(
        {
          error: agentmailSettingsService.formatAgentMailSettingsError(error),
          code: "bad_request" as const,
        },
        400,
      );
    }
  });
  app.get("/api/v1/settings/agentmail/inboxes", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    try {
      const inboxes = await agentmailSettingsService.listAgentMailInboxes(
        auth.workspaceId,
      );
      return c.json({ inboxes });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not list AgentMail inboxes";
      const status =
        error instanceof AgentMailApiError && error.status === 401 ? 400 : 400;
      return c.json({ error: message, code: "bad_request" }, status);
    }
  });
  app.get("/api/v1/settings/agentmail/test", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(
      await agentmailSettingsService.testAgentMailConnection(auth.workspaceId),
    );
  });
  app.get("/api/v1/settings/auto-review-webhook", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "settings:read")) return c.json(forbidden(), 403);
    return c.json(
      await autoReviewWebhookService.getAutoReviewWebhookSettings(
        auth.workspaceId,
      ),
    );
  });
  app.patch("/api/v1/settings/auto-review-webhook", async (c) => {
    const auth = getAuth(c);
    const contactIsWorkspaceOwner =
      auth.kind === "api_key" && Boolean(auth.contactId)
        ? await apiKeyService.apiKeyContactIsWorkspaceOwner(auth)
        : false;
    if (!canManageApiKeys(auth, { contactIsWorkspaceOwner })) {
      return c.json(
        auth.kind === "api_key" ? forbidden() : unauthorized(),
        auth.kind === "api_key" ? 403 : 401,
      );
    }
    const parsed = updateAutoReviewWebhookSettingsSchema.safeParse(
      await c.req.json(),
    );
    if (!parsed.success) {
      return c.json(
        { error: "Invalid auto-review webhook settings", code: "bad_request" },
        400,
      );
    }
    try {
      return c.json(
        await autoReviewWebhookService.updateAutoReviewWebhookSettings(
          auth.workspaceId,
          parsed.data,
        ),
      );
    } catch (error) {
      if (error instanceof autoReviewWebhookService.AutoReviewWebhookSettingsError) {
        return c.json({ error: error.message, code: error.code }, 400);
      }
      throw error;
    }
  });
  app.post("/api/v1/settings/auto-review-webhook/test", async (c) => {
    const auth = getAuth(c);
    const contactIsWorkspaceOwner =
      auth.kind === "api_key" && Boolean(auth.contactId)
        ? await apiKeyService.apiKeyContactIsWorkspaceOwner(auth)
        : false;
    if (!canManageApiKeys(auth, { contactIsWorkspaceOwner })) {
      return c.json(
        auth.kind === "api_key" ? forbidden() : unauthorized(),
        auth.kind === "api_key" ? 403 : 401,
      );
    }
    return c.json(
      await autoReviewWebhookService.sendAutoReviewWebhookTest(
        auth.workspaceId,
      ),
    );
  });
}
