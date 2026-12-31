import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

describe("peer replay accepts stored legacy project locations", () => {
  it("passes allowStoredCodebaseLocations on peer replay", () => {
    const apply = readFileSync(
      join(here, "../sync/apply-sync-change.ts"),
      "utf8",
    );
    assert.ok(apply.includes("allowStoredCodebaseLocations: true"));
  });

  it("skips the codebase-location edit check only for that replay option", () => {
    const projects = readFileSync(
      join(here, "../tasks-projects/projects.ts"),
      "utf8",
    );
    const guards = projects.split(
      "if (!options?.allowStoredCodebaseLocations)",
    ).length - 1;
    assert.equal(guards, 2);
    assert.ok(projects.includes("LOCATION_REQUIRES_CODEBASE"));
  });
});
