import type {
  AgentMailDraftDetail as ApiAgentMailDraftDetail,
  AgentMailMessage,
  EmailComposeDraftResponse,
  EmailConceptReplyResponse,
  EmailDeleteDraftResponse,
  UpdateEmailThreadMetadataInput,
} from "@backsteros/contracts";

import {
  getAgentMailCredentials,
  getEmailReplyTemplatesForInbox,
  getSecretRow,
  inboxContactsFromRow,
  resolveInboxEmail,
} from "./settings.js";
import { getAvatar } from "../crm-domain.js";
import { lookupContactByChannel } from "../crm-domain/organizations-contacts.js";
import {
  assembleComposeEmail,
  type AssembledComposeEmail,
  type AssembledReplyEmail,
  assembleEmailHtml,
  assembleReplyEmail,
  assertAssembledPreservesEditableBody,
  assertHasReplyableConceptRecipient,
  assertNoDraftBodyLoss,
  assertValidEmailDraftHeaders,
  correctSelfOnlyTo,
  detectEmailLanguage,
  EMAIL_SIGN_OFF_AVATAR_CID,
  type EmailReplyTemplateSettings,
  type GreetingContactNameSource,
  filterReplyableEmailAddresses,
  mergeEmailDraftHeaders,
  NO_REPLYABLE_CONCEPT_RECIPIENT_MESSAGE,
  normalizeComposeRecipients,
  parseReplyToAddress,
  parseSenderFirstName,
  replySubject,
  resolveEditableDraftBody,
  resolveGreetingFirstNamesFromRecipients,
  resolveReplyPartyFromMessage,
} from "../../lib/email-reply-assembler.js";
import { renderCircularSignOffAvatarPng } from "../../lib/email-signoff-avatar.js";
import {
  AgentMailApiError,
  AgentMailClient,
  type AgentMailDraftDetail,
  type AgentMailDraftSummary,
} from "../../lib/agentmail-client.js";
import * as emailThreadsService from "../email-threads.js";
import {
  composeClientId,
  conceptReplyClientId,
  deleteConceptReplyDraftsForMessage,
  findConceptDraftByClientIdAcrossInboxes,
  isDraftNotFoundError,
  resolveConceptDraftParentMessageId,
  resolveDraftAcrossInboxes,
  resolveDraftListThreadKey,
  shouldAssignDraftConceptStatus,
} from "../../lib/agentmail-email-list.js";
import { EMAIL_CONCEPT_STATUS } from "../../lib/email-status-labels.js";
import {
  isSignOffAvatarAttachment,
  MAX_EMAIL_DRAFT_ATTACHMENT_BYTES,
  userFacingDraftAttachments,
} from "./draft-attachments.js";

import {
  assertSelectableSignOffId,
  EMAIL_SIGN_OFF_NONE,
  loadDraftSignOff,
  normalizeSignOffIdInput,
  saveDraftSignOff,
} from "./sign-offs.js";

export {
  MAX_EMAIL_DRAFT_ATTACHMENT_BYTES,
  userFacingDraftAttachments,
} from "./draft-attachments.js";

type SignOffAvatarInlineAttachment = {
  filename: string;
  content_type: string;
  content_disposition: "inline";
  content_id: string;
  content: string;
};

type DraftFileAttachmentPayload = {
  filename: string;
  content_type: string;
  content_disposition: "attachment";
  content: string;
};

async function resolveSignOffAvatarAttachment(
  workspaceId: string,
  inboxId: string,
  /** Draft footer override: contact id, `"none"` (no avatar), or null = inbox owner. */
  signOffOverride?: string | null,
): Promise<SignOffAvatarInlineAttachment | null> {
  if (signOffOverride === EMAIL_SIGN_OFF_NONE) return null;
  const secretRow = await getSecretRow(workspaceId);
  const contactId =
    signOffOverride?.trim() || inboxContactsFromRow(secretRow)[inboxId.trim()];
  if (!contactId) return null;
  const avatar = await getAvatar(workspaceId, "contact", contactId);
  if (!avatar?.bytes?.length) return null;
  // Pre-crop to a circular PNG — CSS border-radius is ignored by Outlook/etc.
  let pngBytes: Uint8Array;
  try {
    pngBytes = await renderCircularSignOffAvatarPng(avatar.bytes);
  } catch {
    return null;
  }
  return {
    filename: "signoff-avatar.png",
    content_type: "image/png",
    content_disposition: "inline",
    content_id: EMAIL_SIGN_OFF_AVATAR_CID,
    content: Buffer.from(pngBytes).toString("base64"),
  };
}

/**
 * Body-only (`wrap:false`) drafts store text only — no HTML and no avatar.
 * Shelled HTML with empty greeting/sign-off would make send treat the draft as
 * already assembled and skip reassembly.
 */
function buildAssembledDraftBodies(
  assembled: AssembledReplyEmail | AssembledComposeEmail,
  avatar: SignOffAvatarInlineAttachment | null,
): { text: string; html: string | null; attachAvatar: boolean } {
  const hasShell = Boolean(
    assembled.greeting?.trim() || assembled.signOff?.trim(),
  );
  if (!hasShell) {
    return { text: assembled.text, html: null, attachAvatar: false };
  }
  return {
    text: assembled.text,
    html: assembleEmailHtml(assembled, {
      signOffAvatarCid: avatar?.content_id ?? null,
    }),
    attachAvatar: Boolean(avatar),
  };
}

/** AgentMail create/update fields for assembled text/html (+ optional avatar). */
function draftBodyPayload(
  bodies: { text: string; html: string | null; attachAvatar: boolean },
  avatar: SignOffAvatarInlineAttachment | null,
  existing: AgentMailDraftDetail | null = null,
): {
  text: string;
  html?: string;
  add_attachments?: SignOffAvatarInlineAttachment[];
  remove_attachments?: string[];
} {
  const avatarForUpdate = bodies.attachAvatar ? avatar : null;
  return {
    text: bodies.text,
    // Empty string clears a previously stored empty wrap:false HTML shell.
    html: bodies.html ?? "",
    ...draftUpdateAttachmentFields(existing, avatarForUpdate),
  };
}

function draftUpdateAttachmentFields(
  draft: AgentMailDraftDetail | null,
  avatar: SignOffAvatarInlineAttachment | null,
): {
  add_attachments?: SignOffAvatarInlineAttachment[];
  remove_attachments?: string[];
} {
  const remove = (draft?.attachments ?? [])
    .filter(
      (attachment) =>
        attachment.contentId === EMAIL_SIGN_OFF_AVATAR_CID ||
        attachment.contentId === `<${EMAIL_SIGN_OFF_AVATAR_CID}>`,
    )
    .map((attachment) => attachment.attachmentId);
  return {
    ...(remove.length > 0 ? { remove_attachments: remove } : {}),
    ...(avatar ? { add_attachments: [avatar] } : {}),
  };
}

/**
 * Greeting party for a draft: greet the To recipient. When `replyFrom` is the
 * same mailbox as To, prefer its display-name form (`Ada Lovelace <a@…>`).
 * When To changes to someone else, greet the new To — not the old reply party.
 *
 * Header party only — CRM first names come from
 * {@link resolveDraftRecipientFirstName} (OS-186).
 */
function resolveDraftGreetingParty(
  replyFrom: string | null | undefined,
  to: readonly string[],
): string {
  const primaryTo = to[0]?.trim() || "";
  const reply = replyFrom?.trim() || "";
  if (primaryTo && reply) {
    const toAddr = parseReplyToAddress(primaryTo).toLowerCase();
    const replyAddr = parseReplyToAddress(reply).toLowerCase();
    if (toAddr && replyAddr && toAddr === replyAddr) return reply;
    return primaryTo;
  }
  return reply || primaryTo || "there";
}

async function defaultResolveContactByEmailForGreeting(
  workspaceId: string,
  email: string,
): Promise<GreetingContactNameSource | null> {
  const row = await lookupContactByChannel(workspaceId, { email });
  if (!row) return null;
  return {
    firstName: row.firstName ?? null,
    name: row.name ?? null,
    email: row.email ?? null,
  };
}

/**
 * Recipients used for CRM/display-name greeting resolution. Prefers the
 * display-name form from `replyFrom` when it is the same mailbox as primary To.
 */
function draftGreetingRecipientForms(
  replyFrom: string | null | undefined,
  to: readonly string[],
): string[] {
  const party = resolveDraftGreetingParty(replyFrom, to);
  if (to.length === 0) return party && party !== "there" ? [party] : [];
  return to.map((entry, index) => {
    if (index !== 0) return entry;
    const entryAddr = parseReplyToAddress(entry).toLowerCase();
    const partyAddr = parseReplyToAddress(party).toLowerCase();
    if (entryAddr && partyAddr && entryAddr === partyAddr) return party;
    return entry;
  });
}

/** Contact-first greeting names for draft/reply To lists (OS-186). */
export async function resolveDraftRecipientFirstName(
  workspaceId: string,
  replyFrom: string | null | undefined,
  to: readonly string[],
): Promise<string> {
  const recipients = draftGreetingRecipientForms(replyFrom, to);
  return resolveGreetingFirstNamesFromRecipients(recipients, (email) =>
    agentMailDraftLifecycleDeps.resolveContactByEmail(workspaceId, email),
  );
}

export async function mapConceptDraftForApi(input: {
  draft: AgentMailDraftDetail;
  replyFrom: string;
  templates: EmailReplyTemplateSettings;
  subject: string;
  fromEmail: string | null;
  workspaceId: string;
  contextText?: string | null;
  recipientFirstName?: string | null;
}) {
  const rawText = input.draft.text ?? "";
  const draftTo = normalizeComposeRecipients(input.draft.to);
  const draftCc = normalizeComposeRecipients(input.draft.cc);
  const draftBcc = normalizeComposeRecipients(input.draft.bcc);
  const greetingParty = resolveDraftGreetingParty(input.replyFrom, draftTo);
  const recipientFirstName =
    input.recipientFirstName !== undefined
      ? (input.recipientFirstName ?? "")
      : await resolveDraftRecipientFirstName(
          input.workspaceId,
          input.replyFrom,
          draftTo,
        );
  const editableBody = resolveEditableDraftBody(
    rawText,
    greetingParty,
    input.templates,
    { firstName: recipientFirstName },
  );
  const isCompose = !input.draft.inReplyTo?.trim();
  const languageHint = detectEmailLanguage(editableBody, input.contextText);
  const assembled = isCompose
    ? assembleComposeEmail({
        to: draftTo.length > 0 ? draftTo : input.replyFrom,
        cc: draftCc,
        bcc: draftBcc,
        subject: input.subject,
        body: editableBody,
        templates: input.templates,
        languageHint,
        recipientFirstName,
      })
    : assembleReplyEmail({
        from: greetingParty,
        to: draftTo.length > 0 ? draftTo : input.replyFrom,
        cc: draftCc,
        subject: input.subject,
        body: editableBody,
        templates: input.templates,
        languageHint,
        contextText: input.contextText,
        preserveSubject: true,
        recipientFirstName,
      });
  const attachments = userFacingDraftAttachments(input.draft.attachments);
  return {
    draftId: input.draft.draftId,
    inboxId: input.draft.inboxId,
    subject: input.subject,
    from: input.fromEmail,
    to: input.draft.to,
    cc: input.draft.cc ?? [],
    bcc: input.draft.bcc ?? [],
    text: input.draft.text,
    body: editableBody || assembled.body,
    greeting: assembled.greeting,
    signOff: assembled.signOff,
    signOffId: input.templates.signOffId ?? null,
    preview: input.draft.preview,
    ...(attachments.length > 0 ? { attachments } : {}),
    updatedAt: input.draft.updatedAt,
  };
}

async function mapDraftDetailForApi(input: {
  draft: AgentMailDraftDetail;
  replyFrom: string;
  templates: EmailReplyTemplateSettings;
  inboxEmail: string | null;
  workspaceId: string;
  contextText?: string | null;
  recipientFirstName?: string | null;
}): Promise<ApiAgentMailDraftDetail> {
  const subject = input.draft.subject?.trim() || "Reply concept";
  const mapped = await mapConceptDraftForApi({
    draft: input.draft,
    replyFrom: input.replyFrom,
    templates: input.templates,
    subject,
    fromEmail: input.inboxEmail,
    workspaceId: input.workspaceId,
    contextText: input.contextText,
    recipientFirstName: input.recipientFirstName,
  });
  return {
    inboxId: input.draft.inboxId,
    draftId: input.draft.draftId,
    subject: mapped.subject,
    preview: mapped.preview,
    text: mapped.text,
    body: mapped.body,
    greeting: mapped.greeting,
    signOff: mapped.signOff,
    signOffId: mapped.signOffId,
    html: input.draft.html,
    inReplyTo: input.draft.inReplyTo,
    from: input.inboxEmail,
    to: input.draft.to,
    cc: input.draft.cc ?? [],
    bcc: input.draft.bcc ?? [],
    ...(mapped.attachments && mapped.attachments.length > 0
      ? { attachments: mapped.attachments }
      : {}),
    updatedAt: input.draft.updatedAt,
    createdAt: input.draft.createdAt,
  };
}

async function resolveReplyContextForDraft(
  client: AgentMailClient,
  draft: AgentMailDraftDetail,
  fallbackInboxId: string,
): Promise<{ replyFrom: string; contextText: string | null }> {
  const inReplyTo = draft.inReplyTo?.trim();
  if (!inReplyTo) {
    return { replyFrom: draft.to[0]?.trim() ?? "", contextText: null };
  }
  const inboxId = draft.inboxId || fallbackInboxId;
  try {
    const [parent, inboxEmail] = await Promise.all([
      client.getMessage(inboxId, inReplyTo),
      resolveInboxEmail(client, inboxId),
    ]);
    let threadMessages:
      | { from: string; to?: string[] | null; cc?: string[] | null }[]
      | undefined;
    const threadId = parent.threadId?.trim();
    if (threadId) {
      try {
        const thread = await client.getThread(inboxId, threadId);
        threadMessages = thread.messages.map((entry) => ({
          from: entry.from ?? "",
          to: entry.to ?? [],
          cc: entry.cc ?? [],
        }));
      } catch {
        threadMessages = undefined;
      }
    }
    const replyFrom = resolveReplyPartyFromMessage(
      {
        from: parent.from ?? "",
        to: parent.to ?? [],
        cc: parent.cc ?? [],
      },
      inboxEmail,
      threadMessages,
    );
    return {
      replyFrom,
      contextText: parent.text ?? parent.extractedText ?? null,
    };
  } catch {
    return { replyFrom: draft.to[0]?.trim() ?? "", contextText: null };
  }
}

/**
 * Injectable seams for send/delete tests (mock.method). Production uses the
 * real credential / template / email-threads helpers.
 */
export const agentMailDraftLifecycleDeps = {
  getCredentials: getAgentMailCredentials,
  getTemplates: getEmailReplyTemplatesForInbox,
  resolveSignOffAvatar: resolveSignOffAvatarAttachment,
  /** Per-draft footer override (contact id / "none"); null = inbox owner. */
  loadDraftSignOff,
  saveDraftSignOff,
  assertSelectableSignOff: assertSelectableSignOffId,
  /** CRM contact lookup for greetings — contacts win over org-shared emails. */
  resolveContactByEmail: defaultResolveContactByEmailForGreeting,
  getOrCreateThread: (
    workspaceId: string,
    inboxId: string,
    threadKey: string,
  ) =>
    emailThreadsService.getOrCreateEmailThreadMetadata(
      workspaceId,
      inboxId,
      threadKey,
    ),
  patchThread: (
    workspaceId: string,
    inboxId: string,
    threadKey: string,
    patch: UpdateEmailThreadMetadataInput,
  ) =>
    emailThreadsService.patchEmailThreadMetadataLeaderAware(
      workspaceId,
      inboxId,
      threadKey,
      patch,
    ),
  deleteThread: (
    workspaceId: string,
    inboxId: string,
    threadKey: string,
  ) =>
    emailThreadsService.deleteEmailThreadLeaderAware(
      workspaceId,
      inboxId,
      threadKey,
    ),
};

/** @internal Exported for unit tests (mock agentMailDraftLifecycleDeps). */
export async function ensureDraftEmailThreadRegistered(
  workspaceId: string,
  inboxId: string,
  draft: AgentMailDraftDetail,
  _parentThreadId?: string | null,
): Promise<void> {
  // Always draft:<id> — parent AgentMail threadId is linking-only on list rows.
  const threadKey = resolveDraftListThreadKey({ draftId: draft.draftId });
  const meta = await agentMailDraftLifecycleDeps.getOrCreateThread(
    workspaceId,
    inboxId,
    threadKey,
  );
  if (!shouldAssignDraftConceptStatus(meta.status)) return;
  await agentMailDraftLifecycleDeps.patchThread(
    workspaceId,
    inboxId,
    threadKey,
    { status: EMAIL_CONCEPT_STATUS },
  );
}

export async function removeDraftEmailThreadMetadata(
  workspaceId: string,
  inboxId: string,
  draftId: string,
): Promise<void> {
  const threadKey = resolveDraftListThreadKey({ draftId });
  try {
    await agentMailDraftLifecycleDeps.deleteThread(
      workspaceId,
      inboxId,
      threadKey,
    );
  } catch (error) {
    console.warn(
      "[agentmail] draft thread metadata cleanup failed",
      inboxId,
      draftId,
      error instanceof Error ? error.message : error,
    );
  }
}

function draftListFromLabel(draft: {
  to?: string[] | null;
  subject?: string | null;
}): string {
  const recipient = draft.to?.[0]?.trim();
  if (recipient) return recipient;
  return "Draft";
}

export function toApiDraft(draft: {
  inboxId: string;
  draftId: string;
  subject: string | null;
  preview: string | null;
  text: string | null;
  inReplyTo: string | null;
  updatedAt: string;
  to?: string[] | null;
  threadId?: string | null;
}): AgentMailMessage {
  return {
    kind: "draft",
    inboxId: draft.inboxId,
    threadId: draft.threadId ?? undefined,
    messageId: draft.draftId,
    draftId: draft.draftId,
    inReplyToMessageId: draft.inReplyTo,
    subject: draft.subject?.trim() || "Reply concept",
    from: draftListFromLabel(draft),
    to: draft.to ?? undefined,
    preview: draft.preview ?? draft.text?.slice(0, 160) ?? null,
    timestamp: draft.updatedAt,
  };
}

async function listConceptDrafts(
  client: AgentMailClient,
  inboxId: string,
): Promise<AgentMailDraftSummary[]> {
  try {
    return await client.listDrafts(inboxId, { limit: 100 });
  } catch (error) {
    if (error instanceof AgentMailApiError && error.status === 404) {
      return [];
    }
    throw error;
  }
}

async function saveConceptReplyDraft(
  client: AgentMailClient,
  workspaceId: string,
  inboxId: string,
  messageId: string,
  assembled: AssembledReplyEmail,
  inboxIds: readonly string[],
  signOffOverride: string | null = null,
): Promise<AgentMailDraftDetail> {
  const clientId = conceptReplyClientId(messageId);
  const to = assembled.to.filter((address) => address.includes("@"));
  if (to.length === 0) {
    throw new AgentMailApiError(
      400,
      "",
      "Could not resolve a reply recipient from the inbound From address",
    );
  }

  const avatar = await agentMailDraftLifecycleDeps.resolveSignOffAvatar(
    workspaceId,
    inboxId,
    signOffOverride,
  );
  const bodies = buildAssembledDraftBodies(assembled, avatar);
  const bodyFields = draftBodyPayload(bodies, avatar);

  // Always include to/subject — AgentMail reply-only creates (in_reply_to alone)
  // have been returning opaque "Draft not found" for some Message-IDs.
  const cc = assembled.cc.filter((address) => address.includes("@"));
  const createPayload = {
    to,
    ...(cc.length > 0 ? { cc } : {}),
    subject: assembled.subject,
    text: bodyFields.text,
    ...(bodyFields.html ? { html: bodyFields.html } : {}),
    client_id: clientId,
    in_reply_to: messageId,
    ...(bodies.attachAvatar && avatar ? { attachments: [avatar] } : {}),
  };

  const tryUpdate = async (
    targetInboxId: string,
    draftId: string,
  ): Promise<AgentMailDraftDetail | null> => {
    try {
      // Confirm the draft still exists before PATCH — list rows can be stale.
      const existing = await client.getDraft(targetInboxId, draftId);
      return await client.updateDraft(targetInboxId, draftId, {
        ...draftBodyPayload(bodies, avatar, existing),
        to,
        cc,
        subject: assembled.subject,
      });
    } catch (error) {
      if (isDraftNotFoundError(error)) return null;
      throw error;
    }
  };

  // Fast path: list summaries that already expose our client_id (no probe storm).
  for (const candidateInboxId of [
    inboxId,
    ...inboxIds.filter((id) => id !== inboxId),
  ]) {
    let drafts: Awaited<ReturnType<typeof listConceptDrafts>>;
    try {
      drafts = await listConceptDrafts(client, candidateInboxId);
    } catch {
      continue;
    }
    const existing = drafts.find((draft) => draft.clientId === clientId);
    if (!existing) continue;
    const updated = await tryUpdate(candidateInboxId, existing.draftId);
    if (updated) {
      return { ...updated, inboxId: candidateInboxId };
    }
  }

  try {
    return await client.createDraft(inboxId, createPayload);
  } catch (error) {
    if (!(error instanceof AgentMailApiError)) {
      throw error;
    }

    const recovered = await findConceptDraftByClientIdAcrossInboxes(
      client,
      inboxIds,
      messageId,
    );
    if (recovered) {
      const updated = await tryUpdate(recovered.inboxId, recovered.draftId);
      if (updated) return { ...updated, inboxId: recovered.inboxId };
    }

    // Retry without client_id (conflict) still threaded.
    try {
        return await client.createDraft(inboxId, {
          to,
          ...(cc.length > 0 ? { cc } : {}),
          subject: assembled.subject,
          text: bodyFields.text,
          ...(bodyFields.html ? { html: bodyFields.html } : {}),
          in_reply_to: messageId,
          ...(bodies.attachAvatar && avatar ? { attachments: [avatar] } : {}),
        });
      } catch (threadedRetryError) {
        // Last resort: standalone draft (still shown as the concept reply).
        if (
          threadedRetryError instanceof AgentMailApiError &&
          (threadedRetryError.status === 400 ||
            threadedRetryError.status === 404 ||
            isDraftNotFoundError(threadedRetryError))
        ) {
          return client.createDraft(inboxId, {
            to,
            ...(cc.length > 0 ? { cc } : {}),
            subject: assembled.subject,
            text: bodyFields.text,
            ...(bodyFields.html ? { html: bodyFields.html } : {}),
            client_id: `${clientId}-loose`,
            ...(bodies.attachAvatar && avatar ? { attachments: [avatar] } : {}),
          });
        }
      throw threadedRetryError;
    }
  }
}

async function saveComposeDraft(
  client: AgentMailClient,
  workspaceId: string,
  inboxId: string,
  sessionId: string,
  assembled: AssembledComposeEmail,
  draftId?: string | null,
  signOffOverride: string | null = null,
): Promise<AgentMailDraftDetail> {
  const clientId = composeClientId(sessionId);
  const avatar = await agentMailDraftLifecycleDeps.resolveSignOffAvatar(
    workspaceId,
    inboxId,
    signOffOverride,
  );
  const bodies = buildAssembledDraftBodies(assembled, avatar);

  const cc = assembled.cc.filter((address) => address.includes("@"));
  const bcc = (assembled.bcc ?? []).filter((address) => address.includes("@"));
  const headerAndBody = (current?: AgentMailDraftDetail) => ({
    to: assembled.to,
    cc,
    bcc,
    subject: assembled.subject,
    ...draftBodyPayload(bodies, avatar, current),
  });

  const explicitDraftId = draftId?.trim();
  if (explicitDraftId) {
    try {
      const current = await client.getDraft(inboxId, explicitDraftId);
      return client.updateDraft(
        inboxId,
        explicitDraftId,
        headerAndBody(current),
      );
    } catch (error) {
      if (!isDraftNotFoundError(error)) throw error;
      // Fall through — draft may have moved inbox or been deleted; try
      // session client_id match, then create.
    }
  }

  const drafts = await listConceptDrafts(client, inboxId);
  const existing = drafts.find((draft) => draft.clientId === clientId);
  if (existing) {
    const current = await client.getDraft(inboxId, existing.draftId);
    return client.updateDraft(
      inboxId,
      existing.draftId,
      headerAndBody(current),
    );
  }

  const bodyFields = draftBodyPayload(bodies, avatar);
  return client.createDraft(inboxId, {
    to: assembled.to,
    ...(cc.length > 0 ? { cc } : {}),
    ...(bcc.length > 0 ? { bcc } : {}),
    subject: assembled.subject,
    text: bodyFields.text,
    ...(bodyFields.html ? { html: bodyFields.html } : {}),
    client_id: clientId,
    ...(bodies.attachAvatar && avatar ? { attachments: [avatar] } : {}),
  });
}

export async function getAgentMailDraft(
  workspaceId: string,
  inboxId: string,
  draftId: string,
): Promise<ApiAgentMailDraftDetail> {
  const { apiKey, inboxIds } =
    await agentMailDraftLifecycleDeps.getCredentials(workspaceId);
  if (!apiKey) {
    throw new AgentMailApiError(400, "", "AgentMail API key is not configured");
  }
  const client = new AgentMailClient({ apiKey });
  const [draft, inboxEmail] = await Promise.all([
    resolveDraftAcrossInboxes(client, inboxIds, draftId, inboxId),
    resolveInboxEmail(client, inboxId),
  ]);
  const templates = await agentMailDraftLifecycleDeps.getTemplates(
    workspaceId,
    draft.inboxId,
    await agentMailDraftLifecycleDeps.loadDraftSignOff(workspaceId, draft.draftId),
  );
  const replyContext = await resolveReplyContextForDraft(client, draft, inboxId);
  return mapDraftDetailForApi({
    draft,
    replyFrom: replyContext.replyFrom,
    templates,
    inboxEmail,
    workspaceId,
    contextText: replyContext.contextText,
  });
}

export async function upsertEmailConceptReply(
  workspaceId: string,
  inboxId: string,
  messageId: string,
  input: string | {
    body: string;
    to?: string | string[] | null;
    cc?: string | string[] | null;
    subject?: string | null;
    /** Footer: contact id, "none", or null/"default" = inbox owner. Omit to keep. */
    signOffId?: string | null;
  },
): Promise<EmailConceptReplyResponse> {
  const payload = typeof input === "string" ? { body: input } : input;
  const { apiKey, inboxIds } =
    await agentMailDraftLifecycleDeps.getCredentials(workspaceId);
  if (!apiKey) {
    throw new AgentMailApiError(400, "", "AgentMail API key is not configured");
  }

  const client = new AgentMailClient({ apiKey });
  const requestedSignOff = normalizeSignOffIdInput(payload.signOffId);
  if (requestedSignOff !== undefined) {
    await agentMailDraftLifecycleDeps.assertSelectableSignOff(
      workspaceId,
      requestedSignOff,
    );
  }
  const message = await client.getMessage(inboxId, messageId);
  const inboxEmail = await resolveInboxEmail(client, inboxId);
  const replyParty = resolveReplyPartyFromMessage(
    { from: message.from ?? "", to: message.to ?? [], cc: message.cc ?? [] },
    inboxEmail,
  );

  // Preserve stored headers on agent rewrites that only send a new body.
  const existing = await findConceptDraftByClientIdAcrossInboxes(
    client,
    inboxIds,
    messageId,
  );
  // Agent rewrites that omit signOffId keep the footer someone picked.
  const signOffOverride =
    requestedSignOff !== undefined
      ? requestedSignOff
      : existing
        ? await agentMailDraftLifecycleDeps.loadDraftSignOff(
            workspaceId,
            existing.draftId,
          )
        : null;
  const templates = await agentMailDraftLifecycleDeps.getTemplates(
    workspaceId,
    inboxId,
    signOffOverride,
  );
  const storedTo = normalizeComposeRecipients(existing?.to);
  const storedCc = normalizeComposeRecipients(existing?.cc);
  const storedSubject = existing?.subject?.trim() || "";
  const subjectFromPayload =
    payload.subject !== undefined && Boolean((payload.subject ?? "").trim());
  const preserveSubject = subjectFromPayload || Boolean(storedSubject);

  try {
    if (payload.to !== undefined || payload.cc !== undefined || payload.subject !== undefined) {
      assertValidEmailDraftHeaders({
        to: payload.to !== undefined ? payload.to : storedTo.length > 0 ? storedTo : replyParty,
        cc: payload.cc,
        subject: payload.subject,
        requireTo: true,
      });
    }
  } catch (error) {
    throw new AgentMailApiError(
      400,
      "",
      error instanceof Error ? error.message : "Invalid draft headers",
    );
  }

  const merged = mergeEmailDraftHeaders({
    patch: {
      to: payload.to,
      cc: payload.cc,
      subject: payload.subject,
    },
    storedTo,
    storedCc,
    storedSubject: storedSubject || message.subject,
    fallbackTo: replyParty,
    inboxEmail,
  });
  const nextCc = merged.cc;
  const nextSubject = merged.subject;
  const nextTo = filterReplyableEmailAddresses(merged.to);
  try {
    assertHasReplyableConceptRecipient(nextTo);
  } catch (error) {
    throw new AgentMailApiError(
      422,
      "",
      error instanceof Error
        ? error.message
        : NO_REPLYABLE_CONCEPT_RECIPIENT_MESSAGE,
    );
  }

  const recipientFirstName = await resolveDraftRecipientFirstName(
    workspaceId,
    replyParty,
    nextTo,
  );
  const assembled = assembleReplyEmail({
    from: replyParty || nextTo[0] || "",
    to: nextTo,
    cc: nextCc,
    subject: nextSubject,
    body: payload.body,
    templates,
    contextText: message.text ?? message.extractedText ?? null,
    // Keep payload/stored subjects (e.g. "Quote"); only prefix Re: for parent fallback.
    preserveSubject,
    recipientFirstName,
  });
  const draft = await saveConceptReplyDraft(
    client,
    workspaceId,
    inboxId,
    messageId,
    assembled,
    inboxIds,
    signOffOverride,
  );
  if (requestedSignOff !== undefined || signOffOverride !== null) {
    await agentMailDraftLifecycleDeps.saveDraftSignOff(
      workspaceId,
      draft.inboxId,
      draft.draftId,
      signOffOverride,
    );
  }
  await ensureDraftEmailThreadRegistered(
    workspaceId,
    draft.inboxId,
    draft,
  );

  const { invalidateAgentMailMessageListCache } = await import(
    "../../lib/agentmail-message-list-cache.js"
  );
  invalidateAgentMailMessageListCache(workspaceId);

  return {
    draftId: draft.draftId,
    inboxId: draft.inboxId,
    inReplyToMessageId: messageId,
    body: assembled.body,
    greeting: assembled.greeting,
    signOff: assembled.signOff,
    signOffId: templates.signOffId ?? null,
    subject: assembled.subject,
    to: assembled.to,
    cc: assembled.cc,
  };
}

export async function upsertEmailComposeDraft(
  workspaceId: string,
  inboxId: string,
  input: {
    to: string | string[];
    cc?: string | string[] | null;
    bcc?: string | string[] | null;
    subject: string;
    body: string;
    composeSessionId?: string;
    /** Prefer in-place update when the caller already has a draft id. */
    draftId?: string | null;
    /** When set, never derive greeting name from the To address. */
    recipientFirstName?: string | null;
    /** When false, skip greeting + sign-off wrapping. */
    wrap?: boolean;
    /** Footer: contact id, "none", or null/"default" = inbox owner. Omit to keep. */
    signOffId?: string | null;
  },
): Promise<EmailComposeDraftResponse> {
  const { apiKey, inboxIds } =
    await agentMailDraftLifecycleDeps.getCredentials(workspaceId);
  if (!apiKey) {
    throw new AgentMailApiError(400, "", "AgentMail API key is not configured");
  }

  try {
    assertValidEmailDraftHeaders({
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      subject: input.subject,
      requireTo: true,
    });
  } catch (error) {
    throw new AgentMailApiError(
      400,
      "",
      error instanceof Error ? error.message : "Invalid draft headers",
    );
  }

  const requestedSignOff = normalizeSignOffIdInput(input.signOffId);
  if (requestedSignOff !== undefined) {
    await agentMailDraftLifecycleDeps.assertSelectableSignOff(
      workspaceId,
      requestedSignOff,
    );
  }
  const signOffOverride =
    requestedSignOff !== undefined
      ? requestedSignOff
      : input.draftId?.trim()
        ? await agentMailDraftLifecycleDeps.loadDraftSignOff(
            workspaceId,
            input.draftId.trim(),
          )
        : null;
  const client = new AgentMailClient({ apiKey });
  const templates = await agentMailDraftLifecycleDeps.getTemplates(
    workspaceId,
    inboxId,
    signOffOverride,
  );
  const composeSessionId =
    input.composeSessionId?.trim() || crypto.randomUUID();
  const toList = normalizeComposeRecipients(input.to);
  const recipientFirstName =
    input.recipientFirstName !== undefined
      ? input.recipientFirstName
      : await resolveDraftRecipientFirstName(workspaceId, null, toList);
  const assembled = assembleComposeEmail({
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    body: input.body,
    templates,
    recipientFirstName,
    wrap: input.wrap,
  });
  const draft = await saveComposeDraft(
    client,
    workspaceId,
    inboxId,
    composeSessionId,
    assembled,
    input.draftId,
    signOffOverride,
  );
  if (requestedSignOff !== undefined || signOffOverride !== null) {
    await agentMailDraftLifecycleDeps.saveDraftSignOff(
      workspaceId,
      draft.inboxId,
      draft.draftId,
      signOffOverride,
    );
  }
  await ensureDraftEmailThreadRegistered(
    workspaceId,
    draft.inboxId,
    draft,
    null,
  );

  const { invalidateAgentMailMessageListCache } = await import(
    "../../lib/agentmail-message-list-cache.js"
  );
  invalidateAgentMailMessageListCache(workspaceId);

  return {
    draftId: draft.draftId,
    inboxId: draft.inboxId,
    composeSessionId,
    signOffId: templates.signOffId ?? null,
  };
}

export async function ensureDraftRecipientForReply(
  client: AgentMailClient,
  _workspaceId: string,
  fallbackInboxId: string,
  draft: AgentMailDraftDetail,
): Promise<AgentMailDraftDetail> {
  if (!draft.inReplyTo?.trim()) return draft;
  const replyContext = await resolveReplyContextForDraft(
    client,
    draft,
    fallbackInboxId,
  );
  const replyFrom = replyContext.replyFrom?.trim();
  if (!replyFrom) return draft;
  const inboxEmail = await resolveInboxEmail(
    client,
    draft.inboxId || fallbackInboxId,
  );
  const storedTo = normalizeComposeRecipients(draft.to);
  let nextTo =
    storedTo.length > 0
      ? correctSelfOnlyTo(storedTo, inboxEmail, replyFrom)
      : filterReplyableEmailAddresses(normalizeComposeRecipients(replyFrom));
  if (nextTo.length === 0) {
    nextTo = filterReplyableEmailAddresses(
      normalizeComposeRecipients(replyFrom),
    );
  }
  if (
    nextTo.length === 0 ||
    JSON.stringify(nextTo) === JSON.stringify(storedTo)
  ) {
    return draft;
  }
  return client.updateDraft(draft.inboxId, draft.draftId, {
    to: nextTo,
  });
}

/**
 * Guarantee AgentMail stores greeting + body + sign-off (not just the editable
 * middle the UI edits). Returns the draft after any needed update.
 */
export async function ensureDraftHasAssembledShell(
  client: AgentMailClient,
  workspaceId: string,
  fallbackInboxId: string,
  draft: AgentMailDraftDetail,
): Promise<AgentMailDraftDetail> {
  const signOffOverride = await agentMailDraftLifecycleDeps.loadDraftSignOff(
    workspaceId,
    draft.draftId,
  );
  const templates = await agentMailDraftLifecycleDeps.getTemplates(
    workspaceId,
    draft.inboxId || fallbackInboxId,
    signOffOverride,
  );
  const replyContext = await resolveReplyContextForDraft(
    client,
    draft,
    fallbackInboxId,
  );
  const replyFrom = replyContext.replyFrom;
  let subject = draft.subject?.trim() || "Reply concept";
  let contextText = replyContext.contextText;
  if (!draft.subject?.trim() && draft.inReplyTo?.trim() && replyFrom) {
    try {
      const parent = await client.getMessage(
        draft.inboxId || fallbackInboxId,
        draft.inReplyTo,
      );
      subject = replySubject(parent.subject);
      contextText = parent.text ?? parent.extractedText ?? contextText;
    } catch {
      // Keep fallback subject.
    }
  }

  const inboxEmail = await resolveInboxEmail(
    client,
    draft.inboxId || fallbackInboxId,
  );
  const storedTo = normalizeComposeRecipients(draft.to);
  const storedCc = normalizeComposeRecipients(draft.cc);
  const storedBcc = normalizeComposeRecipients(draft.bcc);
  let nextTo =
    storedTo.length > 0
      ? correctSelfOnlyTo(storedTo, inboxEmail, replyFrom)
      : filterReplyableEmailAddresses(normalizeComposeRecipients(replyFrom));
  if (nextTo.length === 0) {
    nextTo = filterReplyableEmailAddresses(
      normalizeComposeRecipients(replyFrom),
    );
  }
  const greetingParty = resolveDraftGreetingParty(replyFrom, nextTo);
  const previousGreetingParty = resolveDraftGreetingParty(replyFrom, storedTo);
  const previousRecipientFirstName = await resolveDraftRecipientFirstName(
    workspaceId,
    replyFrom,
    storedTo,
  );
  const recipientFirstName = await resolveDraftRecipientFirstName(
    workspaceId,
    replyFrom,
    nextTo,
  );
  const editableBody = resolveEditableDraftBody(
    draft.text ?? "",
    // Extract using the greeting that matches stored text/To (pre-correction).
    previousGreetingParty,
    templates,
    { firstName: previousRecipientFirstName },
  );
  const isCompose = !draft.inReplyTo?.trim();
  const languageHint = detectEmailLanguage(editableBody, contextText);
  const assembled = isCompose
    ? assembleComposeEmail({
        to: nextTo.length > 0 ? nextTo : replyFrom || "",
        cc: storedCc,
        bcc: storedBcc,
        subject,
        body: editableBody,
        templates,
        languageHint,
        preserveBody: true,
        recipientFirstName,
      })
    : assembleReplyEmail({
        from: greetingParty,
        to: nextTo.length > 0 ? nextTo : replyFrom || undefined,
        cc: storedCc,
        subject,
        body: editableBody,
        templates,
        languageHint,
        contextText,
        preserveBody: true,
        preserveSubject: true,
        recipientFirstName,
      });

  const storedText = (draft.text ?? "").replace(/\r\n/g, "\n").trim();
  const desiredText = assembled.text.replace(/\r\n/g, "\n").trim();
  assertNoDraftBodyLoss(storedText, desiredText);
  const avatar = await agentMailDraftLifecycleDeps.resolveSignOffAvatar(
    workspaceId,
    draft.inboxId,
    signOffOverride,
  );
  const bodies = buildAssembledDraftBodies(assembled, avatar);
  const storedHtml = (draft.html ?? "").trim();
  const desiredHtml = (bodies.html ?? "").trim();
  const hasAvatarCid =
    !bodies.attachAvatar ||
    !avatar ||
    storedHtml.includes(`cid:${EMAIL_SIGN_OFF_AVATAR_CID}`) ||
    (draft.attachments ?? []).some(
      (attachment) =>
        attachment.contentId === EMAIL_SIGN_OFF_AVATAR_CID ||
        attachment.contentId === `<${EMAIL_SIGN_OFF_AVATAR_CID}>`,
    );
  const needsTextUpdate = storedText !== desiredText;
  const needsHtmlUpdate =
    storedHtml !== desiredHtml ||
    (Boolean(desiredHtml) &&
      (!desiredHtml.includes(assembled.signOff.trim()) || !hasAvatarCid));
  const needsRecipientUpdate =
    JSON.stringify(nextTo) !== JSON.stringify(assembled.to) ||
    JSON.stringify(storedTo) !== JSON.stringify(assembled.to) ||
    JSON.stringify(storedCc) !== JSON.stringify(assembled.cc) ||
    JSON.stringify(storedBcc) !== JSON.stringify(assembled.bcc);

  if (!needsTextUpdate && !needsHtmlUpdate && !needsRecipientUpdate) {
    return draft;
  }

  return client.updateDraft(draft.inboxId, draft.draftId, {
    ...draftBodyPayload(bodies, avatar, draft),
    ...(assembled.to.length > 0 ? { to: assembled.to } : {}),
    cc: assembled.cc,
    bcc: assembled.bcc,
    ...(subject ? { subject } : {}),
  });
}

export async function deleteAgentMailDraft(
  workspaceId: string,
  inboxId: string,
  draftId: string,
): Promise<EmailDeleteDraftResponse> {
  const { apiKey, inboxIds } =
    await agentMailDraftLifecycleDeps.getCredentials(workspaceId);
  if (!apiKey) {
    throw new AgentMailApiError(400, "", "AgentMail API key is not configured");
  }

  const client = new AgentMailClient({ apiKey });
  let draft: Awaited<ReturnType<typeof resolveDraftAcrossInboxes>> | null =
    null;
  try {
    draft = await resolveDraftAcrossInboxes(
      client,
      inboxIds,
      draftId,
      inboxId,
    );
  } catch (error) {
    // Idempotent delete — draft already gone (double-click, race, or list
    // tombstone). Still scrub local draft:<id> metadata so the UI does not
    // keep a ghost row that reloads as "Draft not found".
    if (!isDraftNotFoundError(error)) {
      throw error;
    }
  }

  if (draft) {
    try {
      await client.deleteDraft(draft.inboxId, draft.draftId);
    } catch (error) {
      if (!isDraftNotFoundError(error)) {
        throw error;
      }
    }

    const parentMessageId =
      draft.inReplyTo?.trim() ||
      resolveConceptDraftParentMessageId(draft.clientId, []);
    if (parentMessageId) {
      await deleteConceptReplyDraftsForMessage(
        client,
        inboxIds,
        parentMessageId,
        draft.draftId,
      );
    }

    await removeDraftEmailThreadMetadata(
      workspaceId,
      draft.inboxId,
      draft.draftId,
    );
    await agentMailDraftLifecycleDeps
      .saveDraftSignOff(workspaceId, draft.inboxId, draft.draftId, null)
      .catch(() => undefined);

    const { invalidateAgentMailMessageListCache } = await import(
      "../../lib/agentmail-message-list-cache.js"
    );
    invalidateAgentMailMessageListCache(workspaceId);

    return { inboxId: draft.inboxId, draftId: draft.draftId };
  }

  await removeDraftEmailThreadMetadata(workspaceId, inboxId, draftId);
  await agentMailDraftLifecycleDeps
    .saveDraftSignOff(workspaceId, inboxId, draftId, null)
    .catch(() => undefined);
  const { invalidateAgentMailMessageListCache } = await import(
    "../../lib/agentmail-message-list-cache.js"
  );
  invalidateAgentMailMessageListCache(workspaceId);
  return { inboxId, draftId };
}

export async function updateAgentMailDraft(
  workspaceId: string,
  inboxId: string,
  draftId: string,
  input:
    | string
    | {
        body?: string;
        to?: string | string[] | null;
        cc?: string | string[] | null;
        bcc?: string | string[] | null;
        subject?: string | null;
        /** Footer: contact id, "none", or null/"default" = inbox owner. Omit to keep. */
        signOffId?: string | null;
      },
): Promise<ApiAgentMailDraftDetail> {
  const patch: {
    body?: string;
    to?: string | string[] | null;
    cc?: string | string[] | null;
    bcc?: string | string[] | null;
    subject?: string | null;
    signOffId?: string | null;
  } = typeof input === "string" ? { body: input } : input;
  const requestedSignOff = normalizeSignOffIdInput(patch.signOffId);
  if (requestedSignOff !== undefined) {
    await agentMailDraftLifecycleDeps.assertSelectableSignOff(
      workspaceId,
      requestedSignOff,
    );
  }
  const { apiKey, inboxIds } =
    await agentMailDraftLifecycleDeps.getCredentials(workspaceId);
  if (!apiKey) {
    throw new AgentMailApiError(400, "", "AgentMail API key is not configured");
  }

  const client = new AgentMailClient({ apiKey });
  const draft = await resolveDraftAcrossInboxes(
    client,
    inboxIds,
    draftId,
    inboxId,
  );
  const storedSignOff = await agentMailDraftLifecycleDeps.loadDraftSignOff(
    workspaceId,
    draft.draftId,
  );
  const nextSignOff =
    requestedSignOff !== undefined ? requestedSignOff : storedSignOff;
  const signOffChanged = nextSignOff !== storedSignOff;
  // Stored text carries the previous footer: extract the body with it.
  const previousTemplates = await agentMailDraftLifecycleDeps.getTemplates(
    workspaceId,
    draft.inboxId,
    storedSignOff,
  );
  const templates = signOffChanged
    ? await agentMailDraftLifecycleDeps.getTemplates(
        workspaceId,
        draft.inboxId,
        nextSignOff,
      )
    : previousTemplates;
  const replyContext = await resolveReplyContextForDraft(client, draft, inboxId);
  const replyFrom = replyContext.replyFrom;
  const inboxEmail = await resolveInboxEmail(client, draft.inboxId || inboxId);
  const storedTo = normalizeComposeRecipients(draft.to);
  const storedCc = normalizeComposeRecipients(draft.cc);
  const storedBcc = normalizeComposeRecipients(draft.bcc);
  const storedSubject = draft.subject?.trim() || "";
  const isCompose = !draft.inReplyTo?.trim();
  const bodyOnlyWithReplyParty =
    patch.body !== undefined &&
    patch.to === undefined &&
    storedTo.length === 0 &&
    Boolean(replyFrom?.trim());

  try {
    assertValidEmailDraftHeaders({
      to: bodyOnlyWithReplyParty
        ? undefined
        : patch.to !== undefined
          ? patch.to
          : storedTo,
      cc: patch.cc,
      bcc: patch.bcc,
      subject: patch.subject,
      requireTo:
        patch.to !== undefined ||
        (storedTo.length === 0 && !bodyOnlyWithReplyParty),
    });
  } catch (error) {
    throw new AgentMailApiError(
      400,
      "",
      error instanceof Error ? error.message : "Invalid draft headers",
    );
  }

  let contextText = replyContext.contextText;
  const merged = mergeEmailDraftHeaders({
    patch: {
      to: patch.to,
      cc: patch.cc,
      bcc: patch.bcc,
      subject: patch.subject,
    },
    storedTo,
    storedCc,
    storedBcc,
    // Compose drafts must not get a synthetic "Reply concept" subject.
    storedSubject: storedSubject || (isCompose ? "" : "Reply concept"),
    fallbackTo: replyFrom,
    inboxEmail,
  });
  let subject = merged.subject;
  if (
    !storedSubject &&
    (patch.subject === undefined || !(patch.subject ?? "").trim()) &&
    draft.inReplyTo?.trim() &&
    replyFrom
  ) {
    try {
      const parent = await client.getMessage(
        draft.inboxId || inboxId,
        draft.inReplyTo,
      );
      subject = replySubject(parent.subject);
      contextText = parent.text ?? parent.extractedText ?? contextText;
    } catch {
      // Keep fallback subject.
    }
  }
  if (isCompose && !subject.trim()) {
    subject = "(no subject)";
  }

  let nextTo = merged.to;
  if (nextTo.length === 0) {
    throw new AgentMailApiError(
      400,
      "",
      "To requires at least one valid email address.",
    );
  }
  const nextCc = merged.cc;
  const nextBcc = merged.bcc;

  const previousGreetingParty = resolveDraftGreetingParty(replyFrom, storedTo);
  const nextGreetingParty = resolveDraftGreetingParty(replyFrom, nextTo);
  const previousRecipientFirstName = await resolveDraftRecipientFirstName(
    workspaceId,
    replyFrom,
    storedTo,
  );
  const nextRecipientFirstName = await resolveDraftRecipientFirstName(
    workspaceId,
    replyFrom,
    nextTo,
  );
  const greetingPartyChanged =
    previousGreetingParty.trim().toLowerCase() !==
      nextGreetingParty.trim().toLowerCase() ||
    previousRecipientFirstName !== nextRecipientFirstName ||
    parseSenderFirstName(previousGreetingParty) !==
      parseSenderFirstName(nextGreetingParty);
  const bodyProvided = patch.body !== undefined;
  const headersOnly = !bodyProvided && !greetingPartyChanged && !signOffChanged;

  const editableBody = bodyProvided
    ? patch.body!
    : resolveEditableDraftBody(
        draft.text ?? "",
        previousGreetingParty,
        previousTemplates,
        { firstName: previousRecipientFirstName },
      );

  // Header-only PATCH: update To/Cc/Bcc/Subject without rewriting text/HTML.
  if (headersOnly) {
    const headerUpdate: {
      to?: string[];
      cc?: string[];
      bcc?: string[];
      subject?: string;
    } = {};
    if (
      patch.to !== undefined ||
      JSON.stringify(nextTo) !== JSON.stringify(storedTo)
    ) {
      headerUpdate.to = nextTo;
    }
    if (patch.cc !== undefined) {
      headerUpdate.cc = nextCc;
    }
    if (patch.bcc !== undefined) {
      headerUpdate.bcc = nextBcc;
    }
    if (
      (patch.subject !== undefined && (patch.subject ?? "").trim()) ||
      subject !== storedSubject
    ) {
      headerUpdate.subject = subject;
    }
    const updated =
      Object.keys(headerUpdate).length > 0
        ? await client.updateDraft(draft.inboxId, draft.draftId, headerUpdate)
        : draft;
    await ensureDraftEmailThreadRegistered(
      workspaceId,
      updated.inboxId,
      updated,
    );
    const { invalidateAgentMailMessageListCache } = await import(
      "../../lib/agentmail-message-list-cache.js"
    );
    invalidateAgentMailMessageListCache(workspaceId);
    return mapDraftDetailForApi({
      draft: updated,
      replyFrom: replyFrom || nextTo[0] || "",
      templates,
      inboxEmail,
      workspaceId,
      contextText,
      recipientFirstName: nextRecipientFirstName,
    });
  }

  const languageHint = detectEmailLanguage(editableBody, contextText);
  const assembled = isCompose
    ? assembleComposeEmail({
        to: nextTo,
        cc: nextCc,
        bcc: nextBcc,
        subject,
        body: editableBody,
        templates,
        languageHint,
        preserveBody: true,
        recipientFirstName: nextRecipientFirstName,
      })
    : assembleReplyEmail({
        from: nextGreetingParty,
        to: nextTo,
        cc: nextCc,
        subject,
        body: editableBody,
        templates,
        languageHint,
        contextText,
        preserveBody: true,
        // Subject already resolved above — never re-prefix Re: on PATCH.
        preserveSubject: true,
        recipientFirstName: nextRecipientFirstName,
      });
  try {
    assertAssembledPreservesEditableBody(assembled.text, editableBody);
  } catch (error) {
    throw new AgentMailApiError(
      400,
      "",
      error instanceof Error ? error.message : "Draft body would lose text",
    );
  }
  const avatar = await agentMailDraftLifecycleDeps.resolveSignOffAvatar(
    workspaceId,
    draft.inboxId,
    nextSignOff,
  );
  const bodies = buildAssembledDraftBodies(assembled, avatar);
  const updated = await client.updateDraft(draft.inboxId, draft.draftId, {
    ...draftBodyPayload(bodies, avatar, draft),
    to: assembled.to,
    cc: assembled.cc,
    bcc: assembled.bcc,
    subject: assembled.subject,
  });
  if (signOffChanged) {
    await agentMailDraftLifecycleDeps.saveDraftSignOff(
      workspaceId,
      updated.inboxId,
      updated.draftId,
      nextSignOff,
    );
  }
  await ensureDraftEmailThreadRegistered(
    workspaceId,
    updated.inboxId,
    updated,
  );
  const { invalidateAgentMailMessageListCache } = await import(
    "../../lib/agentmail-message-list-cache.js"
  );
  invalidateAgentMailMessageListCache(workspaceId);
  return mapDraftDetailForApi({
    draft: updated,
    replyFrom: replyFrom || nextTo[0] || "",
    templates,
    inboxEmail,
    workspaceId,
    contextText,
    recipientFirstName: nextRecipientFirstName,
  });
}

function sanitizeDraftAttachmentFilename(filename: string): string {
  const trimmed = filename.trim().replace(/[/\\]/g, "_");
  return trimmed.slice(0, 260) || "attachment";
}

async function reloadDraftDetailForApi(
  workspaceId: string,
  client: AgentMailClient,
  draft: AgentMailDraftDetail,
  fallbackInboxId: string,
): Promise<ApiAgentMailDraftDetail> {
  const templates = await agentMailDraftLifecycleDeps.getTemplates(
    workspaceId,
    draft.inboxId || fallbackInboxId,
    await agentMailDraftLifecycleDeps.loadDraftSignOff(workspaceId, draft.draftId),
  );
  const replyContext = await resolveReplyContextForDraft(
    client,
    draft,
    fallbackInboxId,
  );
  const inboxEmail = await resolveInboxEmail(
    client,
    draft.inboxId || fallbackInboxId,
  );
  const recipientFirstName = await resolveDraftRecipientFirstName(
    workspaceId,
    replyContext.replyFrom,
    draft.to,
  );
  return mapDraftDetailForApi({
    draft,
    replyFrom: replyContext.replyFrom || draft.to[0] || "",
    templates,
    inboxEmail,
    workspaceId,
    contextText: replyContext.contextText,
    recipientFirstName,
  });
}

/**
 * Attach a user file to a Messages draft via AgentMail `add_attachments`.
 * Bytes are base64-encoded for the AgentMail PATCH (≤ ~4.5 MB raw).
 */
export async function addAgentMailDraftAttachment(
  workspaceId: string,
  inboxId: string,
  draftId: string,
  input: {
    bytes: Uint8Array;
    filename: string;
    contentType?: string | null;
  },
): Promise<ApiAgentMailDraftDetail> {
  const bytes = input.bytes;
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_EMAIL_DRAFT_ATTACHMENT_BYTES) {
    throw new AgentMailApiError(
      400,
      "",
      `Attachment must be between 1 byte and ${MAX_EMAIL_DRAFT_ATTACHMENT_BYTES} bytes`,
    );
  }
  const filename = sanitizeDraftAttachmentFilename(input.filename);
  const contentType =
    input.contentType?.trim() || "application/octet-stream";

  const { apiKey, inboxIds } =
    await agentMailDraftLifecycleDeps.getCredentials(workspaceId);
  if (!apiKey) {
    throw new AgentMailApiError(400, "", "AgentMail API key is not configured");
  }

  const client = new AgentMailClient({ apiKey });
  const draft = await resolveDraftAcrossInboxes(
    client,
    inboxIds,
    draftId,
    inboxId,
  );

  const payload: DraftFileAttachmentPayload = {
    filename,
    content_type: contentType,
    content_disposition: "attachment",
    content: Buffer.from(bytes).toString("base64"),
  };

  const updated = await client.updateDraft(draft.inboxId, draft.draftId, {
    add_attachments: [payload],
  });

  const { invalidateAgentMailMessageListCache } = await import(
    "../../lib/agentmail-message-list-cache.js"
  );
  invalidateAgentMailMessageListCache(workspaceId);

  return reloadDraftDetailForApi(
    workspaceId,
    client,
    updated,
    draft.inboxId || inboxId,
  );
}

/**
 * Remove a user file attachment from a Messages draft.
 * Refuses to remove the sign-off avatar (managed by shell assembly).
 */
export async function removeAgentMailDraftAttachment(
  workspaceId: string,
  inboxId: string,
  draftId: string,
  attachmentId: string,
): Promise<ApiAgentMailDraftDetail> {
  const targetId = attachmentId.trim();
  if (!targetId) {
    throw new AgentMailApiError(400, "", "Attachment id is required");
  }

  const { apiKey, inboxIds } =
    await agentMailDraftLifecycleDeps.getCredentials(workspaceId);
  if (!apiKey) {
    throw new AgentMailApiError(400, "", "AgentMail API key is not configured");
  }

  const client = new AgentMailClient({ apiKey });
  const draft = await resolveDraftAcrossInboxes(
    client,
    inboxIds,
    draftId,
    inboxId,
  );

  const match = (draft.attachments ?? []).find(
    (attachment) => attachment.attachmentId === targetId,
  );
  if (!match) {
    throw new AgentMailApiError(404, "", "Draft attachment not found");
  }
  if (isSignOffAvatarAttachment(match)) {
    throw new AgentMailApiError(
      400,
      "",
      "Sign-off avatar attachments cannot be removed manually",
    );
  }

  const updated = await client.updateDraft(draft.inboxId, draft.draftId, {
    remove_attachments: [targetId],
  });

  const { invalidateAgentMailMessageListCache } = await import(
    "../../lib/agentmail-message-list-cache.js"
  );
  invalidateAgentMailMessageListCache(workspaceId);

  return reloadDraftDetailForApi(
    workspaceId,
    client,
    updated,
    draft.inboxId || inboxId,
  );
}
