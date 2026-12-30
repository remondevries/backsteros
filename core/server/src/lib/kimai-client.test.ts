import assert from "node:assert/strict";
import { test } from "node:test";

import {
  KimaiApiError,
  KimaiClient,
  normalizeKimaiBaseUrl,
} from "./kimai-client.js";

const credentials = {
  baseUrl: "https://time.example.com",
  apiToken: "token-value",
};

function clientAnswering(answer: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const client = new KimaiClient(credentials, async (input, init) => {
    calls.push({ url: String(input), init });
    return answer();
  });
  return { client, calls };
}

test("normalizeKimaiBaseUrl keeps only the https origin", () => {
  for (const value of [
    "https://time.example.com",
    " https://time.example.com/ ",
    "https://time.example.com/api",
    "https://time.example.com/en/timesheet/?page=2",
    "time.example.com",
  ]) {
    assert.equal(normalizeKimaiBaseUrl(value), "https://time.example.com");
  }
  assert.equal(
    normalizeKimaiBaseUrl("https://time.example.com:8443/en"),
    "https://time.example.com:8443",
  );
});

test("normalizeKimaiBaseUrl refuses http, credentials, and nonsense", () => {
  for (const value of [
    "http://time.example.com",
    "https://user:pass@time.example.com",
    "ftp://time.example.com",
    "not a url",
    "",
  ]) {
    assert.equal(normalizeKimaiBaseUrl(value), null);
  }
});

test("getCurrentUser sends the Bearer token and reads the user", async () => {
  const { client, calls } = clientAnswering(() =>
    Response.json({ id: 7, username: "remon", alias: " Remon ", extra: true }),
  );
  assert.deepEqual(await client.getCurrentUser(), {
    id: 7,
    username: "remon",
    alias: "Remon",
  });
  assert.equal(calls[0]?.url, "https://time.example.com/api/users/me");
  assert.equal(
    new Headers(calls[0]?.init?.headers).get("authorization"),
    "Bearer token-value",
  );
  assert.equal(calls[0]?.init?.redirect, "manual");
});

test("getCurrentUser explains failed requests", async () => {
  for (const [status, message] of [
    [401, /rejected this API token/],
    [403, /may not use the API/],
    [404, /No Kimai API found/],
    [302, /redirected/],
    [500, /failed \(500\)/],
  ] as const) {
    const { client } = clientAnswering(() => new Response(null, { status }));
    await assert.rejects(client.getCurrentUser(), (error: unknown) => {
      assert.ok(error instanceof KimaiApiError);
      assert.equal(error.status, status);
      assert.match(error.message, message);
      return true;
    });
  }
});

test("getCurrentUser refuses a page that is not Kimai", async () => {
  const { client } = clientAnswering(
    () => new Response("<html></html>", { status: 200 }),
  );
  await assert.rejects(client.getCurrentUser(), /did not answer like a Kimai/);
});

test("getCurrentUser explains an unreachable server", async () => {
  const { client } = clientAnswering(() => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(client.getCurrentUser(), /Could not reach the server/);
});
