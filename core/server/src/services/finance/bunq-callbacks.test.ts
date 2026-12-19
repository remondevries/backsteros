import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  extractNotificationFilterUrls,
  mergeNotificationFilterUrls,
} from "../../lib/bunq-client.js";
import {
  bunqCallbackUrl,
  ensureBunqMutationCallbacks,
  isAuthorizedBunqCallback,
} from "./bunq-callbacks.js";

const TOKEN = "t".repeat(40);

describe("bunq callback auth", () => {
  it("accepts only the exact configured path token", () => {
    const env = { BUNQ_CALLBACK_TOKEN: TOKEN };
    assert.equal(isAuthorizedBunqCallback(TOKEN, env), true);
    assert.equal(isAuthorizedBunqCallback(`${TOKEN}x`, env), false);
    assert.equal(isAuthorizedBunqCallback("t".repeat(39) + "u", env), false);
    assert.equal(isAuthorizedBunqCallback(undefined, env), false);
  });

  it("is off when the token is unset or too short", () => {
    assert.equal(isAuthorizedBunqCallback(TOKEN, {}), false);
    assert.equal(isAuthorizedBunqCallback("short", { BUNQ_CALLBACK_TOKEN: "short" }), false);
    assert.equal(bunqCallbackUrl({}), null);
  });

  it("builds the public callback URL on the agent door", () => {
    assert.equal(
      bunqCallbackUrl({ BUNQ_CALLBACK_TOKEN: TOKEN }),
      `https://agent.backsteros.com/api/v1/webhooks/bunq/${TOKEN}`,
    );
    assert.equal(
      bunqCallbackUrl({
        BUNQ_CALLBACK_TOKEN: TOKEN,
        BUNQ_CALLBACK_BASE_URL: "https://example.test/",
      }),
      `https://example.test/api/v1/webhooks/bunq/${TOKEN}`,
    );
  });

  it("never registers off cloud or without a token", async () => {
    assert.deepEqual(
      await ensureBunqMutationCallbacks({ BUNQ_CALLBACK_TOKEN: TOKEN, CORE_REPLICATION_ROLE: "local" }),
      { registered: 0, alreadyRegistered: 0 },
    );
    assert.deepEqual(await ensureBunqMutationCallbacks({ CORE_REPLICATION_ROLE: "cloud" }), {
      registered: 0,
      alreadyRegistered: 0,
    });
  });
});

describe("bunq notification filter parsing", () => {
  it("reads filters whether bunq wraps them or not", () => {
    const payload = {
      Response: [
        {
          NotificationFilterUrl: {
            notification_filters: [
              { category: "MUTATION", notification_target: "https://a.test/x" },
              { NotificationFilterUrl: { category: "PAYMENT", notification_target: "https://b.test/y" } },
            ],
          },
        },
        { notification_filters: [{ category: "CARD_TRANSACTION_SUCCESSFUL", notification_target: "https://c.test" }] },
        { notification_filters: [{ category: "MUTATION" }] },
      ],
    };
    assert.deepEqual(extractNotificationFilterUrls(payload), [
      { category: "MUTATION", notificationTarget: "https://a.test/x" },
      { category: "PAYMENT", notificationTarget: "https://b.test/y" },
      { category: "CARD_TRANSACTION_SUCCESSFUL", notificationTarget: "https://c.test" },
    ]);
    assert.deepEqual(extractNotificationFilterUrls({}), []);
  });
});

describe("bunq notification filter merge", () => {
  const ours = { category: "MUTATION", notificationTarget: "https://agent.test/cb" };
  const theirs = [
    { category: "MUTATION", notificationTarget: "https://other-app.test/hook" },
    { category: "PAYMENT", notificationTarget: "https://agent.test/cb" },
  ];

  it("keeps every existing filter, in order, and appends ours", () => {
    assert.deepEqual(mergeNotificationFilterUrls(theirs, [ours]), [...theirs, ours]);
  });

  it("returns null when already registered (no POST)", () => {
    assert.equal(mergeNotificationFilterUrls([...theirs, ours], [ours]), null);
  });

  it("does not add duplicates from the request itself", () => {
    assert.deepEqual(mergeNotificationFilterUrls([], [ours, ours]), [ours]);
  });
});
