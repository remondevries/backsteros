import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  matchSearchConsoleSite,
  searchConsoleProjectDomain,
} from "./search-console-match.js";

describe("Search Console property match", () => {
  it("prefers the health-check domain and strips www", () => {
    assert.equal(
      searchConsoleProjectDomain("https://www.no-besitas.com/path", "Other"),
      "no-besitas.com",
    );
    assert.equal(searchConsoleProjectDomain(null, "quarrymill.com"), "quarrymill.com");
  });

  it("prefers a domain property over a URL prefix", () => {
    const matched = matchSearchConsoleSite(
      [
        { siteUrl: "https://no-besitas.com/" },
        { siteUrl: "sc-domain:no-besitas.com" },
        { siteUrl: "https://www.no-besitas.com/" },
      ],
      "no-besitas.com",
    );
    assert.equal(matched?.siteUrl, "sc-domain:no-besitas.com");
  });
});
