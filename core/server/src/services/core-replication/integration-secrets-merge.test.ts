import assert from "node:assert/strict";
import { test } from "node:test";

import {
  mergeIntegrationSecretsRow,
  type SecretsRow,
} from "./integration-secrets-merge.js";

const at = (second: number) => new Date(Date.UTC(2026, 11, 30, 12, 0, second)).toISOString();
const row = (values: SecretsRow, stamps: Record<string, number>, second: number) => ({
  workspace_id: "w1",
  token_a: null,
  token_b: null,
  ...values,
  column_changed_at: stamps,
  updated_at: at(second),
});

test("a token refresh on an older copy does not erase a new connection", () => {
  const cloud = row({ token_a: "old", token_b: "saved" }, { token_b: 10 }, 10);
  const mac = row({ token_a: "fresh" }, { token_a: 20 }, 20);

  const onCloud = { ...cloud, ...mergeIntegrationSecretsRow(cloud, mac) };
  assert.equal(onCloud.token_a, "fresh");
  assert.equal(onCloud.token_b, "saved");

  // The merged row is newer than the Mac's, so it travels back and settles.
  assert.ok(String(onCloud.updated_at) > String(mac.updated_at));
  const onMac = { ...mac, ...mergeIntegrationSecretsRow(mac, onCloud) };
  assert.deepEqual(onMac, onCloud);
  assert.equal(mergeIntegrationSecretsRow(onCloud, onMac), null);
});

test("disconnecting still reaches the other core", () => {
  const cloud = row({ token_b: "saved" }, { token_b: 10 }, 10);
  const mac = row({}, { token_b: 20 }, 20);
  assert.equal(mergeIntegrationSecretsRow(cloud, mac)?.token_b, null);
});

test("a change is kept when its row looks older overall", () => {
  const cloud = row({ token_a: "fresh" }, { token_a: 30 }, 30);
  const mac = row({ token_b: "saved" }, { token_b: 20 }, 20);
  const merged = mergeIntegrationSecretsRow(cloud, mac);
  assert.equal(merged?.token_b, "saved");
  assert.equal(merged && "token_a" in merged, false);
});

test("rows without stamps fall back to the newest row", () => {
  const older = row({ token_a: "old" }, {}, 10);
  const newer = row({ token_a: "new" }, {}, 20);
  assert.equal(mergeIntegrationSecretsRow(older, newer)?.token_a, "new");
  assert.equal(mergeIntegrationSecretsRow(newer, older), null);
});
