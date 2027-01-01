import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readModuleSource } from "./read-module-source.js";

describe("local core Postgres publish", () => {
  it("binds host port 5433 to loopback and does not hardcode the default password", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const compose = readModuleSource(
      join(here, "../../../../docker-compose.yml"),
      "utf8",
    );
    assert.match(compose, /"127\.0\.0\.1:5433:5432"/);
    assert.doesNotMatch(
      compose,
      /^\s+POSTGRES_PASSWORD:\s+backsteros\s*$/m,
    );
    assert.match(compose, /POSTGRES_PASSWORD: \$\{POSTGRES_PASSWORD:-backsteros\}/);
  });

  it("starts local PowerSync and Mongo only when opted in", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const result = spawnSync(
      "bash",
      [join(here, "../../../../scripts/local-core/test-powersync-opt-in.sh")],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  });
});
