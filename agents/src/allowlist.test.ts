import assert from "node:assert/strict";
import test from "node:test";

import { isRouteAllowed } from "./allowlist.js";

test("allows product writes including task create", () => {
  assert.equal(isRouteAllowed("GET", "/api/v1/tasks"), true);
  assert.equal(isRouteAllowed("POST", "/api/v1/tasks"), true);
  assert.equal(isRouteAllowed("PATCH", "/api/v1/tasks/task_1"), true);
  assert.equal(isRouteAllowed("POST", "/api/v1/tasks/task_1/comments"), true);
  assert.equal(isRouteAllowed("GET", "/api/v1/documents/doc_1/content"), true);
  assert.equal(isRouteAllowed("PATCH", "/api/v1/documents/doc_1/content"), true);
  assert.equal(isRouteAllowed("POST", "/api/v1/letters"), true);
  assert.equal(isRouteAllowed("PATCH", "/api/v1/projects/proj_1"), true);
  assert.equal(
    isRouteAllowed("POST", "/api/v1/projects/proj_1/restore"),
    true,
  );
  assert.equal(isRouteAllowed("GET", "/api/v1/search"), true);
});

test("blocks sync, PTY, ops, and API key admin", () => {
  assert.equal(isRouteAllowed("POST", "/api/v1/sync/bootstrap"), false);
  assert.equal(isRouteAllowed("GET", "/api/v1/powersync/token"), false);
  assert.equal(isRouteAllowed("GET", "/api/v1/ops/logs"), false);
  assert.equal(isRouteAllowed("GET", "/api/v1/agent-pty/connection"), false);
  assert.equal(isRouteAllowed("GET", "/api/v1/api-keys"), false);
  assert.equal(isRouteAllowed("POST", "/api/v1/api-keys"), false);
  assert.equal(isRouteAllowed("GET", "/api/v1/settings"), false);
  assert.equal(isRouteAllowed("GET", "/api/v1/settings/agentmail"), false);
  assert.equal(isRouteAllowed("PATCH", "/api/v1/settings/agentmail"), false);
});

test("blocks bunq payment approve, reject, and ack on the public door", () => {
  const id = "prop_1";
  assert.equal(
    isRouteAllowed("POST", `/api/v1/finance/bunq/payment-proposals/${id}/approve`),
    false,
  );
  assert.equal(
    isRouteAllowed("POST", `/api/v1/finance/bunq/payment-proposals/${id}/reject`),
    false,
  );
  assert.equal(
    isRouteAllowed(
      "POST",
      `/api/v1/finance/bunq/payment-proposals/${id}/acknowledge-unknown-outcome`,
    ),
    false,
  );
  // Create / list still go through the door (Ralph proposes); core scopes apply.
  assert.equal(
    isRouteAllowed("POST", "/api/v1/finance/bunq/payment-proposals"),
    true,
  );
  assert.equal(
    isRouteAllowed("GET", `/api/v1/finance/bunq/payment-proposals/${id}`),
    true,
  );
});

test("allows file-task mailbox on the public door", () => {
  assert.equal(isRouteAllowed("POST", "/api/v1/file-task-callbacks"), true);
  assert.equal(
    isRouteAllowed("GET", "/api/v1/file-task-callbacks/req-1"),
    true,
  );
  assert.equal(
    isRouteAllowed("POST", "/api/v1/public/file-task-callbacks/req-1"),
    true,
  );
});

test("allows Google Calendar and Chatwoot inbound webhooks on the public door", () => {
  assert.equal(
    isRouteAllowed("POST", "/api/v1/webhooks/google-calendar"),
    true,
  );
  assert.equal(isRouteAllowed("POST", "/api/v1/webhooks/chatwoot"), true);
  assert.equal(isRouteAllowed("POST", "/api/v1/webhooks/agentmail"), true);
});

test("does not proxy non-v1 paths", () => {
  assert.equal(isRouteAllowed("GET", "/health"), false);
  assert.equal(isRouteAllowed("GET", "/openapi.json"), false);
});
