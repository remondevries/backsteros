/**
 * Document property types: the owner's full Access key (Firm) creates, edits,
 * scopes to a project and deletes types directly; an agent key only proposes.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { eq, inArray } from "drizzle-orm";

import { AGENT_API_KEY_SCOPES } from "@backsteros/contracts";

import { createApp } from "../app.js";
import { db, sqlClient } from "../db/index.js";
import { apiKeyAuditLogs, apiKeys, contacts, documentPropertyTypes, projects } from "../db/schema.js";
import { apiKeyLookupPrefix, hashApiKey } from "../lib/crypto.js";
import { resolveLocalShellOwner } from "../services/local-shell-auth.js";

const id = (prefix: string) => `${prefix}-${randomUUID()}`;
const newSecret = (kind: string) => `sk_${kind}_${randomUUID().replaceAll("-", "")}`;
const suffix = () => randomUUID().replaceAll("-", "").slice(0, 8);

after(async () => {
  await sqlClient.end();
});

test("property types: owner Access key manages them; agent key only proposes", async (context) => {
  const app = createApp();
  const owner = await resolveLocalShellOwner();
  const contactId = id("pt-agent-contact");
  const projectId = id("pt-project");
  const access = { id: id("pt-access"), secret: newSecret("access") };
  const agent = { id: id("pt-agent"), secret: newSecret("agent") };
  const created: string[] = [];

  context.after(async () => {
    if (created.length) await db.delete(documentPropertyTypes).where(inArray(documentPropertyTypes.id, created));
    for (const key of [access, agent]) {
      await db.delete(apiKeyAuditLogs).where(eq(apiKeyAuditLogs.apiKeyId, key.id));
      await db.delete(apiKeys).where(eq(apiKeys.id, key.id));
    }
    await db.delete(projects).where(eq(projects.id, projectId));
    await db.delete(contacts).where(eq(contacts.id, contactId));
  });

  await db.insert(contacts).values({ id: contactId, workspaceId: owner.workspaceId, key: `PT${randomUUID().slice(0, 6)}`, name: "Prop agent", firstName: "Prop", lastName: "Agent" });
  await db.insert(projects).values({ id: projectId, workspaceId: owner.workspaceId, key: `P${suffix().toUpperCase().slice(0, 5)}`, name: "Prop project" });
  const base = (key: { id: string; secret: string }, name: string) => ({
    id: key.id,
    workspaceId: owner.workspaceId,
    userId: owner.userId,
    name,
    prefix: apiKeyLookupPrefix(key.secret),
    keyHash: hashApiKey(key.secret),
    scopes: [...AGENT_API_KEY_SCOPES],
  });
  await db.insert(apiKeys).values([base(access, "Prop access"), { ...base(agent, "Prop agent"), contactId }]);

  const call = (secret: string, path: string, method = "GET", body?: unknown) =>
    app.request(`/api/v1/document-property-types${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  // Owner Access key: created active, scoped to a project.
  const key = `ptAccess${suffix()}`;
  const create = await call(access.secret, "", "POST", {
    key,
    label: "Access prop",
    kind: "select",
    options: [{ value: "a", label: "A" }],
    projectId,
  });
  assert.equal(create.status, 201, "owner Access key creates directly");
  const type = (await create.json()) as { id: string; status: string; projectId: string | null };
  created.push(type.id);
  assert.equal(type.status, "active");
  assert.equal(type.projectId, projectId);

  const patch = await call(access.secret, `/${type.id}`, "PATCH", { label: "Renamed", projectId: null });
  assert.equal(patch.status, 200, "owner Access key edits");
  const patched = (await patch.json()) as { label: string; projectId: string | null };
  assert.equal(patched.label, "Renamed");
  assert.equal(patched.projectId, null);

  // Agent key: only proposes, cannot edit or approve.
  const proposal = await call(agent.secret, "", "POST", { key: `ptAgent${suffix()}`, label: "Agent prop", kind: "text" });
  assert.equal(proposal.status, 202, "agent proposes");
  const proposed = (await proposal.json()) as { id: string; status: string };
  created.push(proposed.id);
  assert.equal(proposed.status, "proposed");
  assert.equal((await call(agent.secret, `/${type.id}`, "PATCH", { label: "Nope" })).status, 403, "agent cannot edit");
  assert.equal((await call(agent.secret, `/${proposed.id}/approve`, "POST")).status, 403, "agent cannot approve");

  // Owner Access key decides on the proposal and deletes its own type.
  const approve = await call(access.secret, `/${proposed.id}/approve`, "POST");
  assert.equal(approve.status, 200, "owner Access key approves");
  assert.equal(((await approve.json()) as { status: string }).status, "active");
  assert.equal((await call(access.secret, `/${type.id}`, "DELETE")).status, 204, "owner Access key deletes");
});
