import type {
  PagespeedSettings,
  PagespeedTestConnectionResult,
} from "@backsteros/contracts";

import {
  describePagespeedError,
  PAGESPEED_ENDPOINT,
  pagespeedApiKeyFromEnv,
  previewPagespeedApiKey,
  type GoogleErrorBody,
} from "./pagespeed-env.js";
import { createIntegrationSecretSettingsService } from "./integration-secret-settings.js";
import { workspaceIntegrationSecretStore } from "./integration-secret-store.js";

export { pagespeedApiKeyFromEnv, previewPagespeedApiKey };

const pagespeedSettings = createIntegrationSecretSettingsService({
  store: workspaceIntegrationSecretStore("pagespeedApiKey"),
  patchKey: "apiKey",
  preview: previewPagespeedApiKey,
  envFallback: pagespeedApiKeyFromEnv,
  toSettings: (state): PagespeedSettings => ({
    apiKeyConfigured: state.configured,
    apiKeyPreview: state.preview,
    connected: state.connected,
    envKeyConfigured: state.envConfigured,
  }),
  test: testPagespeedApiKey,
});

/** Workspace key, then `PAGESPEED_API_KEY` env fallback. */
export const getPagespeedApiKey = pagespeedSettings.getSecret;

export const getPagespeedSettings = pagespeedSettings.getSettings;

export const updatePagespeedSettings = pagespeedSettings.updateSettings;

export const testPagespeedConnection = pagespeedSettings.testConnection;

/** One light run (SEO category only) on a stable page. */
async function testPagespeedApiKey(
  apiKey: string | null,
): Promise<PagespeedTestConnectionResult> {
  if (!apiKey) {
    return {
      ok: false,
      error:
        "PageSpeed API key is not configured. Paste a key in Settings → Google PageSpeed.",
    };
  }

  const params = new URLSearchParams({
    url: "https://example.com/",
    strategy: "desktop",
    category: "seo",
    key: apiKey,
  });
  try {
    const res = await fetch(`${PAGESPEED_ENDPOINT}?${params}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(60_000),
    });
    if (res.ok) return { ok: true, error: null };
    const body = (await res.json().catch(() => null)) as GoogleErrorBody | null;
    return { ok: false, error: describePagespeedError(res.status, body) };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return {
      ok: false,
      error: timedOut
        ? "Google PageSpeed did not answer within 60 seconds. Try again."
        : error instanceof Error
          ? error.message
          : "PageSpeed connection test failed.",
    };
  }
}
