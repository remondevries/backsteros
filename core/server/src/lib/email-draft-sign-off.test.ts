import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { AgentMailClient } from "./agentmail-client.js";
import type { AgentMailDraftDetail } from "./agentmail-client.js";
import {
  assembleComposeEmail,
  assembleEmailHtml,
  EMAIL_SIGN_OFF_AVATAR_CID,
  resolveEmailReplyTemplates,
} from "./email-reply-assembler.js";
import type { EmailReplyTemplateSettings } from "./email-reply-assembler.js";
import {
  agentMailDraftLifecycleDeps,
  getAgentMailDraft,
  updateAgentMailDraft,
  upsertEmailComposeDraft,
} from "../services/agentmail-settings.js";
import { normalizeSignOffIdInput } from "../services/agentmail-settings/sign-offs.js";

/**
 * Selectable email footers: shared inboxes (hello@) default to their owner
 * (Eva) but a draft may sign as another team member, or carry no footer.
 */

const OWNER = { id: "c_eva", name: "Eva" };
const PEOPLE: Record<string, string> = { c_eva: "Eva", c_sander: "Sander", c_remon: "Remon" };
const BASE_TEMPLATES = resolveEmailReplyTemplates({
  greetingTemplateNl: "Beste {firstName},",
  signOffTemplateNl: "Met vriendelijke groet,\n{name}\nLemo-Design",
  greetingTemplateEn: "Hi {firstName},",
  signOffTemplateEn: "Best,\n{name}\nLemo-Design",
});

/** Mirrors getEmailReplyTemplatesForInbox: owner unless override (contact / "none"). */
function templatesFor(override?: string | null): EmailReplyTemplateSettings {
  if (override === "none") {
    return { ...BASE_TEMPLATES, signOffName: OWNER.name, noSignOff: true, signOffId: "none" };
  }
  if (override && PEOPLE[override]) {
    return { ...BASE_TEMPLATES, signOffName: PEOPLE[override]!, signOffId: override };
  }
  return { ...BASE_TEMPLATES, signOffName: OWNER.name, signOffId: OWNER.id };
}

/** Avatar bytes name whose face it is, so payloads show who signed. */
function avatarFor(override?: string | null) {
  if (override === "none") return null;
  const contactId = override || OWNER.id;
  return {
    filename: "signoff-avatar.png",
    content_type: "image/png",
    content_disposition: "inline" as const,
    content_id: EMAIL_SIGN_OFF_AVATAR_CID,
    content: Buffer.from(`avatar:${contactId}`).toString("base64"),
  };
}

function avatarOwner(attachment: { content: string } | undefined): string | null {
  return attachment ? Buffer.from(attachment.content, "base64").toString() : null;
}

const draftSignOffs = new Map<string, string>();
const BODY = "De offerte staat klaar, we plannen de kick-off volgende week.";

function draftFromPayload(
  draftId: string,
  payload: Record<string, unknown>,
  previous?: AgentMailDraftDetail,
): AgentMailDraftDetail {
  const attachments = (payload.attachments ?? payload.add_attachments) as
    | Array<{ content_id: string }>
    | undefined;
  return {
    inboxId: "hello@lemo-design.com",
    draftId,
    subject: (payload.subject as string) ?? previous?.subject ?? "Offerte",
    preview: null,
    text: (payload.text as string) ?? previous?.text ?? null,
    html: (payload.html as string) || null,
    inReplyTo: null,
    clientId: "bsh-compose-test",
    to: (payload.to as string[]) ?? previous?.to ?? ["ada@example.com"],
    cc: [],
    bcc: [],
    attachments: attachments?.map((attachment, index) => ({
      attachmentId: `att_${index}`,
      contentId: attachment.content_id,
      filename: "signoff-avatar.png",
    })) ?? [],
    updatedAt: "2026-12-24T08:00:00.000Z",
    createdAt: "2026-12-24T08:00:00.000Z",
  };
}

function stubDeps() {
  draftSignOffs.clear();
  mock.method(agentMailDraftLifecycleDeps, "getCredentials", async () => ({
    apiKey: "am_test_fake_key",
    inboxId: "hello@lemo-design.com",
    inboxIds: ["hello@lemo-design.com"],
  }));
  mock.method(
    agentMailDraftLifecycleDeps,
    "getTemplates",
    async (_ws: string, _inbox: string, override?: string | null) => templatesFor(override),
  );
  mock.method(
    agentMailDraftLifecycleDeps,
    "resolveSignOffAvatar",
    async (_ws: string, _inbox: string, override?: string | null) => avatarFor(override),
  );
  mock.method(agentMailDraftLifecycleDeps, "resolveContactByEmail", async () => ({
    firstName: "Ada",
    name: "Ada Lovelace",
    email: "ada@example.com",
  }));
  mock.method(agentMailDraftLifecycleDeps, "assertSelectableSignOff", async (
    _ws: string,
    id: string | null,
  ) => {
    if (id !== null && id !== "none" && !PEOPLE[id]) {
      throw new Error(`Unknown signOffId "${id}"`);
    }
  });
  mock.method(
    agentMailDraftLifecycleDeps,
    "loadDraftSignOff",
    async (_ws: string, draftId: string) => draftSignOffs.get(draftId) ?? null,
  );
  mock.method(
    agentMailDraftLifecycleDeps,
    "saveDraftSignOff",
    async (_ws: string, _inbox: string, draftId: string, value: string | null) => {
      if (value === null) draftSignOffs.delete(draftId);
      else draftSignOffs.set(draftId, value);
    },
  );
  mock.method(agentMailDraftLifecycleDeps, "getOrCreateThread", async () => ({
    id: "meta",
    inboxId: "hello@lemo-design.com",
    threadKey: "draft:x",
    number: 1,
    displayId: "E-1",
    status: "concept",
    priority: 0,
    dueDate: null,
    organizationId: null,
    contactId: null,
    assigneeId: null,
    projectId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }));
  mock.method(agentMailDraftLifecycleDeps, "patchThread", async () => null);
  mock.method(AgentMailClient.prototype, "listInboxes", async () => [
    { inboxId: "hello@lemo-design.com", email: "hello@lemo-design.com", displayName: null },
  ]);
  mock.method(AgentMailClient.prototype, "listDrafts", async () => []);
}

/** Compose once through the service and return the AgentMail create payload. */
async function composeDraft(signOffId?: string | null) {
  let created: Record<string, unknown> | null = null;
  mock.method(
    AgentMailClient.prototype,
    "createDraft",
    async (_inbox: string, payload: Record<string, unknown>) => {
      created = payload;
      return draftFromPayload("draft_1", payload);
    },
  );
  const response = await upsertEmailComposeDraft("ws_1", "hello@lemo-design.com", {
    to: "Ada Lovelace <ada@example.com>",
    subject: "Offerte",
    body: BODY,
    composeSessionId: "session-1",
    ...(signOffId !== undefined ? { signOffId } : {}),
  });
  assert.ok(created, "createDraft was called");
  return { response, payload: created as Record<string, unknown> };
}

beforeEach(stubDeps);
afterEach(() => {
  mock.restoreAll();
});

describe("selectable email footer (sign-off override)", () => {
  it("defaults to the inbox owner when no override is chosen", async () => {
    const { response, payload } = await composeDraft();
    const text = payload.text as string;
    assert.match(text, /^Beste Ada,/);
    assert.ok(text.endsWith("Met vriendelijke groet,\nEva\nLemo-Design"), text);
    assert.match(payload.html as string, new RegExp(`cid:${EMAIL_SIGN_OFF_AVATAR_CID}`));
    const attachments = payload.attachments as Array<{ content: string }>;
    assert.equal(avatarOwner(attachments[0]), "avatar:c_eva");
    assert.equal(response.signOffId, "c_eva");
    // Default stays implicit: nothing stored, so owner changes still apply.
    assert.equal(draftSignOffs.has("draft_1"), false);
  });

  it("signs as another team member: text, HTML and avatar all switch", async () => {
    const { response, payload } = await composeDraft("c_sander");
    const text = payload.text as string;
    assert.ok(text.endsWith("Met vriendelijke groet,\nSander\nLemo-Design"), text);
    assert.doesNotMatch(text, /Eva/);
    const html = payload.html as string;
    assert.match(html, /Sander<br>/);
    assert.doesNotMatch(html, /Eva/);
    assert.match(html, new RegExp(`cid:${EMAIL_SIGN_OFF_AVATAR_CID}`));
    const attachments = payload.attachments as Array<{ content: string }>;
    assert.equal(attachments.length, 1);
    assert.equal(avatarOwner(attachments[0]), "avatar:c_sander");
    assert.equal(response.signOffId, "c_sander");
    assert.equal(draftSignOffs.get("draft_1"), "c_sander");
  });

  it('"none" drops the footer table and the inline avatar', async () => {
    const { response, payload } = await composeDraft("none");
    const text = payload.text as string;
    assert.equal(text, `Beste Ada,\n\n${BODY}`);
    const html = payload.html as string;
    assert.doesNotMatch(html, /<table/);
    assert.doesNotMatch(html, /cid:/);
    assert.doesNotMatch(html, /Met vriendelijke groet/);
    assert.match(html, /De offerte staat klaar/);
    assert.equal(payload.attachments, undefined);
    assert.equal(response.signOffId, "none");
    assert.equal(draftSignOffs.get("draft_1"), "none");
  });

  it("PATCH signOffId rebuilds the stored draft and persists the choice", async () => {
    const { payload } = await composeDraft();
    let current = draftFromPayload("draft_1", payload);
    const updates: Array<Record<string, unknown>> = [];
    mock.method(AgentMailClient.prototype, "getDraft", async () => current);
    mock.method(
      AgentMailClient.prototype,
      "updateDraft",
      async (_inbox: string, _id: string, update: Record<string, unknown>) => {
        updates.push(update);
        current = draftFromPayload("draft_1", update, current);
        return current;
      },
    );

    // Eva → Sander: body is kept, footer + avatar swap.
    const asSander = await updateAgentMailDraft("ws_1", "hello@lemo-design.com", "draft_1", {
      signOffId: "c_sander",
    });
    assert.equal(updates.length, 1);
    const toSander = updates[0]!;
    assert.ok((toSander.text as string).endsWith("Sander\nLemo-Design"));
    assert.ok((toSander.text as string).includes(BODY));
    assert.deepEqual(toSander.remove_attachments, ["att_0"]);
    assert.equal(
      avatarOwner((toSander.add_attachments as Array<{ content: string }>)[0]),
      "avatar:c_sander",
    );
    assert.equal(asSander.signOffId, "c_sander");
    assert.equal(asSander.body, BODY);
    assert.match(asSander.signOff ?? "", /Sander/);
    assert.equal(draftSignOffs.get("draft_1"), "c_sander");

    // Reload + body edit keep Sander (choice is persisted, not per request).
    const reloaded = await getAgentMailDraft("ws_1", "hello@lemo-design.com", "draft_1");
    assert.equal(reloaded.signOffId, "c_sander");
    assert.equal(reloaded.body, BODY);
    await updateAgentMailDraft("ws_1", "hello@lemo-design.com", "draft_1", {
      body: `${BODY}\n\nTot dan!`,
    });
    assert.ok((updates[1]!.text as string).endsWith("Sander\nLemo-Design"));

    // Sander → No footer: text ends after the body, avatar removed, none added.
    const bare = await updateAgentMailDraft("ws_1", "hello@lemo-design.com", "draft_1", {
      signOffId: "none",
    });
    const toNone = updates[2]!;
    assert.equal(toNone.text, `Beste Ada,\n\n${BODY}\n\nTot dan!`);
    assert.doesNotMatch(toNone.html as string, /cid:|<table/);
    assert.deepEqual(toNone.remove_attachments, ["att_0"]);
    assert.equal(toNone.add_attachments, undefined);
    assert.equal(bare.signOffId, "none");
    assert.equal(bare.body, `${BODY}\n\nTot dan!`);

    // "default" clears the override: back to the inbox owner.
    const back = await updateAgentMailDraft("ws_1", "hello@lemo-design.com", "draft_1", {
      signOffId: "default",
    });
    assert.ok((updates[3]!.text as string).endsWith("Eva\nLemo-Design"));
    assert.equal(
      avatarOwner((updates[3]!.add_attachments as Array<{ content: string }>)[0]),
      "avatar:c_eva",
    );
    assert.equal(back.signOffId, "c_eva");
    assert.equal(draftSignOffs.has("draft_1"), false);
  });

  it("PATCH with the same signOffId and no body leaves text/html alone", async () => {
    const { payload } = await composeDraft("c_sander");
    const current = draftFromPayload("draft_1", payload);
    const updates: Array<Record<string, unknown>> = [];
    mock.method(AgentMailClient.prototype, "getDraft", async () => current);
    mock.method(
      AgentMailClient.prototype,
      "updateDraft",
      async (_inbox: string, _id: string, update: Record<string, unknown>) => {
        updates.push(update);
        return current;
      },
    );
    await updateAgentMailDraft("ws_1", "hello@lemo-design.com", "draft_1", {
      signOffId: "c_sander",
    });
    assert.equal(updates.length, 0);
  });

  it("rejects an unknown signOffId", async () => {
    await assert.rejects(composeDraft("c_stranger"), /Unknown signOffId/);
  });
});

describe("sign-off helpers", () => {
  it("normalizes the API input (omit keeps, default/null clears)", () => {
    assert.equal(normalizeSignOffIdInput(undefined), undefined);
    assert.equal(normalizeSignOffIdInput(null), null);
    assert.equal(normalizeSignOffIdInput(" default "), null);
    assert.equal(normalizeSignOffIdInput(""), null);
    assert.equal(normalizeSignOffIdInput("none"), "none");
    assert.equal(normalizeSignOffIdInput(" c_sander "), "c_sander");
  });

  it("assembles greeting + body only with noSignOff", () => {
    const assembled = assembleComposeEmail({
      to: "Ada <ada@example.com>",
      subject: "Hi",
      body: "Body line.",
      templates: { ...BASE_TEMPLATES, noSignOff: true },
      languageHint: "en",
      recipientFirstName: "Ada",
    });
    assert.equal(assembled.signOff, "");
    assert.equal(assembled.text, "Hi Ada,\n\nBody line.");
    const html = assembleEmailHtml(assembled, { signOffAvatarCid: null });
    assert.doesNotMatch(html, /color:#444444/);
    assert.match(html, /Body line\./);
    assert.doesNotMatch(html, /<table|cid:/);
  });
});
