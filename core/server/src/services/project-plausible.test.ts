import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  normalizePlausibleApiUrl,
  normalizePlausibleSiteId,
  ProjectPlausibleError,
} from "./project-plausible.js";

describe("project Plausible settings", () => {
  it("accepts a domain site id and strips a pasted URL", () => {
    assert.equal(normalizePlausibleSiteId("no-besitas.com"), "no-besitas.com");
    assert.equal(
      normalizePlausibleSiteId("https://no-besitas.com/programmas"),
      "no-besitas.com",
    );
  });

  it("rejects a site id that is not a hostname", () => {
    assert.throws(
      () => normalizePlausibleSiteId("not a site"),
      (error: unknown) =>
        error instanceof ProjectPlausibleError && error.code === "invalid_site_id",
    );
  });

  it("accepts an https origin and rejects http or a path", () => {
    assert.equal(
      normalizePlausibleApiUrl("https://analytics.lemo-design.com/"),
      "https://analytics.lemo-design.com",
    );
    assert.throws(() => normalizePlausibleApiUrl("http://analytics.lemo-design.com"));
    assert.throws(() =>
      normalizePlausibleApiUrl("https://analytics.lemo-design.com/api"),
    );
  });
});
