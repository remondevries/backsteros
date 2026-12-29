import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  normalizeSearchConsoleSiteUrl,
  ProjectSearchConsoleSettingsError,
} from "./project-search-console.js";

describe("project Search Console settings", () => {
  it("keeps a Search Console property URL", () => {
    assert.equal(
      normalizeSearchConsoleSiteUrl(" sc-domain:no-besitas.com "),
      "sc-domain:no-besitas.com",
    );
  });

  it("rejects an empty property", () => {
    assert.throws(
      () => normalizeSearchConsoleSiteUrl("  "),
      (error: unknown) =>
        error instanceof ProjectSearchConsoleSettingsError &&
        error.code === "invalid_site",
    );
  });
});
