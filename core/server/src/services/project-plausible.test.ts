import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildPlausibleBreakdownDays,
  isDirectPlausibleSource,
  isGooglePlausibleSource,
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

describe("project Plausible breakdown", () => {
  it("treats Plausible direct and Google sources the same way as the overview", () => {
    assert.equal(isDirectPlausibleSource("Direct / None"), true);
    assert.equal(isDirectPlausibleSource("(direct)"), true);
    assert.equal(isDirectPlausibleSource(""), true);
    assert.equal(isGooglePlausibleSource("Google"), true);
    assert.equal(isGooglePlausibleSource("www.google.com"), true);
    assert.equal(isGooglePlausibleSource("google.nl"), true);
    assert.equal(isGooglePlausibleSource("notgoogle.com"), false);
  });

  it("rolls laptop visits into desktop and keeps direct and Google on each day", () => {
    assert.deepEqual(
      buildPlausibleBreakdownDays(
        [{ date: "2026-12-28", visitors: 12 }],
        [
          { date: "2026-12-28", name: "Direct / None", visitors: 4 },
          { date: "2026-12-28", name: "Google", visitors: 5 },
          { date: "2026-12-28", name: "newsletter", visitors: 3 },
        ],
        [
          { date: "2026-12-28", name: "Desktop", visitors: 6 },
          { date: "2026-12-28", name: "Laptop", visitors: 2 },
          { date: "2026-12-28", name: "Mobile", visitors: 3 },
          { date: "2026-12-28", name: "Tablet", visitors: 1 },
        ],
      ),
      [
        {
          date: "2026-12-28",
          visitors: 12,
          direct: 4,
          google: 5,
          desktop: 8,
          mobile: 3,
          tablet: 1,
          otherDevice: 0,
        },
      ],
    );
  });
});
