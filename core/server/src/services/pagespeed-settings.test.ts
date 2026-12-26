import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  describePagespeedError,
  pagespeedApiKeyFromEnv,
  previewPagespeedApiKey,
} from "./pagespeed-env.js";

afterEach(() => {
  delete process.env.PAGESPEED_API_KEY;
});

test("pagespeedApiKeyFromEnv reads trimmed key", () => {
  process.env.PAGESPEED_API_KEY = "  AIza_value  ";
  assert.equal(pagespeedApiKeyFromEnv(), "AIza_value");
});

test("pagespeedApiKeyFromEnv is null when unset", () => {
  assert.equal(pagespeedApiKeyFromEnv(), null);
});

test("previewPagespeedApiKey masks the key", () => {
  const preview = previewPagespeedApiKey("AIzaSyABCDEFGHIJKLMNOPQRSTUVwxyz");
  assert.equal(preview.endsWith("wxyz"), true);
  assert.equal(preview.includes("ABCDEFGHIJ"), false);
});

test("describePagespeedError explains common Google failures", () => {
  assert.match(
    describePagespeedError(400, {
      error: { message: "API key not valid. Please pass a valid API key." },
    }),
    /rejected this API key/,
  );
  assert.match(
    describePagespeedError(429, { error: { errors: [{ reason: "rateLimitExceeded" }] } }),
    /daily limit/,
  );
  assert.match(describePagespeedError(403, null), /Enable the PageSpeed Insights API/);
  assert.equal(describePagespeedError(500, null), "PageSpeed request failed (500).");
});
