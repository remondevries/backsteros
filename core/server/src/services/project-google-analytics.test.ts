import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  normalizeGoogleAnalyticsProperty,
  ProjectGoogleAnalyticsError,
} from "./project-google-analytics.js";

describe("project Google Analytics settings", () => {
  it("stores a numeric property id as a resource name", () => {
    assert.equal(
      normalizeGoogleAnalyticsProperty("123456789"),
      "properties/123456789",
    );
    assert.equal(
      normalizeGoogleAnalyticsProperty("properties/123456789"),
      "properties/123456789",
    );
  });

  it("rejects a property that is not a numeric id", () => {
    assert.throws(
      () => normalizeGoogleAnalyticsProperty("no-besitas.com"),
      (error: unknown) =>
        error instanceof ProjectGoogleAnalyticsError &&
        error.code === "invalid_property",
    );
  });
});
