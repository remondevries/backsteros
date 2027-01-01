import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { db, sqlClient } from "../db/index.js";
import { emailThreads, workspaceIntegrationSecrets } from "../db/schema.js";
import { getEmailThreadPreview } from "../services/agentmail-settings/messages.js";
import { isLiveBacksterosDatabaseUrl } from "../services/document-search-live-url.js";
import { createTestWorkspace } from "./test-workspace.js";

if (isLiveBacksterosDatabaseUrl(process.env.DATABASE_URL ?? "")) {
  throw new Error(
    "Refusing to run against live database `backsteros`. Use backsteros_test via pnpm test:integration.",
  );
}

test("email previews show the newest received message", async (context) => {
  const ws = await createTestWorkspace("email-preview");
  context.after(async () => {
    await ws.cleanup();
    await sqlClient.end();
  });
  const workspaceId = ws.workspaceId;
  await db.insert(workspaceIntegrationSecrets).values({ workspaceId, agentmailApiKey: "test" });
  const add = (number: number, threadKey: string) =>
    db.insert(emailThreads).values({ id: randomUUID(), workspaceId, inboxId: "me@x.test", threadKey, number });
  await add(1, "t-1");
  await add(2, "t-sent");
  await add(3, "draft:d-1");
  await add(4, "t-gone");

  const message = (id: string, day: number, from: string, text: string, labels: string[] = []) => ({
    message_id: id,
    subject: "Offer",
    from,
    to: ["ann@y.test"],
    text,
    timestamp: `2026-12-0${day}T10:00:00.000Z`,
    labels,
  });
  const answers: Record<string, unknown> = {
    "/threads/t-1": {
      messages: [
        message("m1", 1, "Ann <ann@y.test>", "First"),
        message("m2", 2, "Ann <ann@y.test>", `Hello\n\n  there ${"x".repeat(400)}`),
        message("m3", 3, "Me <me@x.test>", "My reply", ["sent"]),
      ],
    },
    "/threads/t-sent": { messages: [message("m4", 1, "Me <me@x.test>", "Hi Ann", ["sent"])] },
    "/drafts/d-1": {
      draft_id: "d-1",
      subject: "Plan",
      text: "Draft text",
      to: ["ann@y.test"],
      updated_at: "2026-12-04T10:00:00.000Z",
    },
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = decodeURIComponent(new URL(String(input)).pathname).split("me@x.test")[1] ?? "";
    return answers[path]
      ? new Response(JSON.stringify(answers[path]))
      : new Response("{}", { status: 404 });
  }) as typeof fetch;
  const preview = (id: string, workspace = workspaceId) =>
    getEmailThreadPreview(workspace, id, fetchImpl);

  const received = await preview("E-1");
  assert.equal(received?.from, "Ann <ann@y.test>");
  assert.equal(received?.timestamp, "2026-12-02T10:00:00.000Z");
  assert.equal(received?.outbound, false);
  assert.ok(received?.preview.startsWith("Hello there x"));
  assert.equal(received?.preview.length, 300);

  const sent = await preview("e-2");
  assert.equal(sent?.outbound, true);
  assert.deepEqual(sent?.to, ["ann@y.test"]);

  const draft = await preview("E-3");
  assert.equal(draft?.subject, "Plan");
  assert.equal(draft?.preview, "Draft text");

  assert.equal(await preview("E-4"), null, "deleted in the mailbox");
  assert.equal(await preview("E-99"), null);
  assert.equal(await preview("E-1", "another-workspace"), null);
});
