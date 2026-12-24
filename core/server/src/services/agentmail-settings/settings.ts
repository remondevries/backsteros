import { and, eq, inArray, isNull } from "drizzle-orm";
import type {
  AgentMailInboxSummary,
  AgentMailSettings,
  AgentMailTestConnectionResult,
  UpdateAgentMailSettingsInput,
} from "@backsteros/contracts";

import { AgentMailApiError, AgentMailClient } from "../../lib/agentmail-client.js";
import { previewCursorApiKey } from "../cursor-settings.js";
import { db } from "../../db/index.js";
import { contacts, workspaceIntegrationSecrets } from "../../db/schema.js";
import {
  DEFAULT_EMAIL_REPLY_SIGN_OFF_NAME,
  type EmailReplyTemplateSettings,
  resolveEmailReplyTemplates,
} from "../../lib/email-reply-assembler.js";
import {
  isAgentsDoorPublicBase,
  resolveAgentsPublicWebhookBase,
} from "../../lib/agents-public-url.js";
const INBOX_EMAIL_CACHE_MS = 5 * 60 * 1000;

const inboxEmailCache = new Map<
  string,
  { email: string | null; expiresAt: number }
>();

/** Live AgentMail inbox list — BacksterOS always uses every inbox the key can see. */
const INBOX_LIST_CACHE_MS = 60_000;

const inboxListCache = new Map<
  string,
  {
    inboxes: Array<{
      inboxId: string;
      email: string;
      displayName: string | null;
      podId: string | null;
    }>;
    expiresAt: number;
  }
>();

function invalidateInboxListCache(apiKey?: string | null): void {
  if (apiKey) {
    inboxListCache.delete(apiKey);
    return;
  }
  inboxListCache.clear();
}

function sameInboxIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

async function listLiveInboxesForApiKey(apiKey: string): Promise<
  Array<{
    inboxId: string;
    email: string;
    displayName: string | null;
    podId: string | null;
  }>
> {
  const cached = inboxListCache.get(apiKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.inboxes;
  }
  const client = new AgentMailClient({ apiKey });
  const inboxes = await client.listInboxes({ limit: 100 });
  inboxListCache.set(apiKey, {
    inboxes,
    expiresAt: Date.now() + INBOX_LIST_CACHE_MS,
  });
  return inboxes;
}

export function previewAgentMailApiKey(apiKey: string): string {
  return previewCursorApiKey(apiKey);
}

function previewUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.length > 48 ? `${parsed.pathname.slice(0, 45)}…` : parsed.pathname}`;
  } catch {
    return url.length > 64 ? `${url.slice(0, 61)}…` : url;
  }
}

export function formatAgentMailSettingsError(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === "42703"
  ) {
    return "Database is missing AgentMail settings columns. Run: pnpm --filter @backsteros/server db:migrate, then restart the core API.";
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return "Could not save AgentMail settings.";
}

export function normalizeInboxIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function inboxIdsFromRow(row: {
  agentmailInboxId: string | null;
  agentmailInboxIds?: string[] | null;
}): string[] {
  const fromJson = normalizeInboxIds(row.agentmailInboxIds);
  if (fromJson.length > 0) return fromJson;
  const legacy = row.agentmailInboxId?.trim() || "";
  return legacy ? [legacy] : [];
}

export function inboxContactsFromRow(
  row: { agentmailInboxContacts?: Record<string, string> | null } | null,
): Record<string, string> {
  const raw = row?.agentmailInboxContacts;
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string> = {};
  for (const [inboxId, contactId] of Object.entries(raw)) {
    const id = inboxId.trim();
    const linked = typeof contactId === "string" ? contactId.trim() : "";
    if (id && linked) out[id] = linked;
  }
  return out;
}

function pruneInboxContacts(
  contactsMap: Record<string, string>,
  inboxIds: readonly string[],
): Record<string, string> {
  const allowed = new Set(inboxIds);
  const out: Record<string, string> = {};
  for (const [inboxId, contactId] of Object.entries(contactsMap)) {
    if (allowed.has(inboxId)) out[inboxId] = contactId;
  }
  return out;
}

async function resolveInboxContactId(
  workspaceId: string,
  contactId: string | null | undefined,
): Promise<string | null> {
  if (contactId == null || contactId === "") return null;
  const [row] = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(
      and(
        eq(contacts.id, contactId),
        eq(contacts.workspaceId, workspaceId),
        isNull(contacts.deletedAt),
      ),
    )
    .limit(1);
  if (!row) {
    throw new AgentMailApiError(400, "", "Contact not found");
  }
  return row.id;
}

async function loadContactNamesById(
  workspaceId: string,
  contactIds: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(contactIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: contacts.id, name: contacts.name })
    .from(contacts)
    .where(
      and(
        eq(contacts.workspaceId, workspaceId),
        inArray(contacts.id, unique),
        isNull(contacts.deletedAt),
      ),
    );
  return new Map(rows.map((row) => [row.id, row.name]));
}

function enrichInboxesWithContacts(
  inboxes: AgentMailInboxSummary[],
  contactsMap: Record<string, string>,
  contactNames: Map<string, string>,
): AgentMailInboxSummary[] {
  return inboxes.map((inbox) => {
    const contactId = contactsMap[inbox.inboxId] ?? null;
    return {
      ...inbox,
      contactId,
      contactName: contactId ? contactNames.get(contactId) ?? null : null,
    };
  });
}

async function upsertAgentMailSecrets(
  workspaceId: string,
  apiKey: string | null,
  inboxIds: string[],
  options?: {
    templates?: {
      greetingTemplateEn?: string;
      greetingTemplateNl?: string;
      signOffTemplateEn?: string;
      signOffTemplateNl?: string;
    };
    inboxContacts?: Record<string, string>;
    webhook?: {
      webhookId: string | null;
      webhookSecret: string | null;
      webhookUrl: string | null;
    };
    grokWebhook?: {
      webhookUrl: string | null;
      webhookKey: string | null;
    };
  },
): Promise<void> {
  const inboxId = inboxIds[0] ?? null;
  const [existing] = await db
    .select()
    .from(workspaceIntegrationSecrets)
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId))
    .limit(1);

  const templatePatch =
    options?.templates === undefined
      ? {}
      : {
          agentmailReplyGreetingTemplate:
            options.templates.greetingTemplateEn?.trim() || null,
          agentmailReplyGreetingTemplateEn:
            options.templates.greetingTemplateEn?.trim() || null,
          agentmailReplyGreetingTemplateNl:
            options.templates.greetingTemplateNl?.trim() || null,
          agentmailReplySignOffTemplateEn:
            options.templates.signOffTemplateEn?.trim() || null,
          agentmailReplySignOffTemplateNl:
            options.templates.signOffTemplateNl?.trim() || null,
        };

  const contactsPatch =
    options?.inboxContacts === undefined
      ? {}
      : { agentmailInboxContacts: options.inboxContacts };

  const webhookPatch =
    options?.webhook === undefined
      ? {}
      : {
          agentmailWebhookId: options.webhook.webhookId,
          agentmailWebhookSecret: options.webhook.webhookSecret,
          agentmailWebhookUrl: options.webhook.webhookUrl,
        };

  const grokWebhookPatch =
    options?.grokWebhook === undefined
      ? {}
      : {
          emailGrokWebhookUrl: options.grokWebhook.webhookUrl,
          emailGrokWebhookKey: options.grokWebhook.webhookKey,
        };

  if (existing) {
    await db
      .update(workspaceIntegrationSecrets)
      .set({
        agentmailApiKey: apiKey,
        agentmailInboxId: inboxId,
        agentmailInboxIds: inboxIds,
        ...templatePatch,
        ...contactsPatch,
        ...webhookPatch,
        ...grokWebhookPatch,
        updatedAt: new Date(),
      })
      .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId));
    return;
  }

  await db.insert(workspaceIntegrationSecrets).values({
    workspaceId,
    agentmailApiKey: apiKey,
    agentmailInboxId: inboxId,
    agentmailInboxIds: inboxIds,
    agentmailInboxContacts: options?.inboxContacts ?? {},
    ...templatePatch,
    ...webhookPatch,
    ...grokWebhookPatch,
  });
}

export async function getSecretRow(workspaceId: string): Promise<{
  agentmailApiKey: string | null;
  agentmailInboxId: string | null;
  agentmailInboxIds: string[] | null;
  agentmailInboxContacts: Record<string, string> | null;
  agentmailReplyGreetingTemplate: string | null;
  agentmailReplyGreetingTemplateEn: string | null;
  agentmailReplyGreetingTemplateNl: string | null;
  agentmailReplySignOffTemplate: string | null;
  agentmailReplySignOffTemplateEn: string | null;
  agentmailReplySignOffTemplateNl: string | null;
  agentmailReplySignOffName: string | null;
  agentmailWebhookId: string | null;
  agentmailWebhookSecret: string | null;
  agentmailWebhookUrl: string | null;
  emailGrokWebhookUrl: string | null;
  emailGrokWebhookKey: string | null;
} | null> {
  const [row] = await db
    .select({
      agentmailApiKey: workspaceIntegrationSecrets.agentmailApiKey,
      agentmailInboxId: workspaceIntegrationSecrets.agentmailInboxId,
      agentmailInboxIds: workspaceIntegrationSecrets.agentmailInboxIds,
      agentmailInboxContacts: workspaceIntegrationSecrets.agentmailInboxContacts,
      agentmailReplyGreetingTemplate:
        workspaceIntegrationSecrets.agentmailReplyGreetingTemplate,
      agentmailReplyGreetingTemplateEn:
        workspaceIntegrationSecrets.agentmailReplyGreetingTemplateEn,
      agentmailReplyGreetingTemplateNl:
        workspaceIntegrationSecrets.agentmailReplyGreetingTemplateNl,
      agentmailReplySignOffTemplate:
        workspaceIntegrationSecrets.agentmailReplySignOffTemplate,
      agentmailReplySignOffTemplateEn:
        workspaceIntegrationSecrets.agentmailReplySignOffTemplateEn,
      agentmailReplySignOffTemplateNl:
        workspaceIntegrationSecrets.agentmailReplySignOffTemplateNl,
      agentmailReplySignOffName:
        workspaceIntegrationSecrets.agentmailReplySignOffName,
      agentmailWebhookId: workspaceIntegrationSecrets.agentmailWebhookId,
      agentmailWebhookSecret: workspaceIntegrationSecrets.agentmailWebhookSecret,
      agentmailWebhookUrl: workspaceIntegrationSecrets.agentmailWebhookUrl,
      emailGrokWebhookUrl: workspaceIntegrationSecrets.emailGrokWebhookUrl,
      emailGrokWebhookKey: workspaceIntegrationSecrets.emailGrokWebhookKey,
    })
    .from(workspaceIntegrationSecrets)
    .where(eq(workspaceIntegrationSecrets.workspaceId, workspaceId))
    .limit(1);
  return row ?? null;
}

export async function getEmailReplyTemplates(
  workspaceId: string,
): Promise<
  Pick<
    EmailReplyTemplateSettings,
    | "greetingTemplateEn"
    | "greetingTemplateNl"
    | "signOffTemplateEn"
    | "signOffTemplateNl"
  >
> {
  const row = await getSecretRow(workspaceId);
  const resolved = resolveEmailReplyTemplates({
    greetingTemplateEn:
      row?.agentmailReplyGreetingTemplateEn ??
      row?.agentmailReplyGreetingTemplate ??
      undefined,
    greetingTemplateNl: row?.agentmailReplyGreetingTemplateNl ?? undefined,
    greetingTemplate: row?.agentmailReplyGreetingTemplate ?? undefined,
    signOffTemplateEn:
      row?.agentmailReplySignOffTemplateEn ??
      row?.agentmailReplySignOffTemplate ??
      undefined,
    signOffTemplateNl: row?.agentmailReplySignOffTemplateNl ?? undefined,
  });
  return {
    greetingTemplateEn: resolved.greetingTemplateEn,
    greetingTemplateNl: resolved.greetingTemplateNl,
    signOffTemplateEn: resolved.signOffTemplateEn,
    signOffTemplateNl: resolved.signOffTemplateNl,
  };
}

async function resolveContactSignOffName(
  workspaceId: string,
  contactId: string | null | undefined,
): Promise<string | null> {
  if (!contactId) return null;
  const names = await loadContactNamesById(workspaceId, [contactId]);
  return names.get(contactId)?.trim() || null;
}

/**
 * Greeting/sign-off templates for one inbox. The footer signs as the inbox
 * owner unless a draft override is passed: a contact id (team member/agent)
 * or `"none"` (no footer). An override contact that no longer exists falls
 * back to the owner.
 */
export async function getEmailReplyTemplatesForInbox(
  workspaceId: string,
  inboxId: string,
  signOffOverride?: string | null,
): Promise<EmailReplyTemplateSettings> {
  const templates = await getEmailReplyTemplates(workspaceId);
  const secretRow = await getSecretRow(workspaceId);
  const ownerContactId = inboxContactsFromRow(secretRow)[inboxId.trim()] ?? null;
  const ownerName =
    (await resolveContactSignOffName(workspaceId, ownerContactId)) ??
    DEFAULT_EMAIL_REPLY_SIGN_OFF_NAME;
  const override = signOffOverride?.trim() || null;
  if (override === "none") {
    return { ...templates, signOffName: ownerName, noSignOff: true, signOffId: "none" };
  }
  if (override && override !== ownerContactId) {
    const name = await resolveContactSignOffName(workspaceId, override);
    if (name) return { ...templates, signOffName: name, signOffId: override };
  }
  return { ...templates, signOffName: ownerName, signOffId: ownerContactId };
}

/** DB-only credentials — never calls AgentMail (OS-146 dryRun / validate). */
export async function getStoredAgentMailCredentials(
  workspaceId: string,
): Promise<{ apiKey: string | null; inboxId: string | null; inboxIds: string[] }> {
  const row = await getSecretRow(workspaceId);
  const apiKey = row?.agentmailApiKey?.trim() || null;
  if (!apiKey) {
    return { apiKey: null, inboxId: null, inboxIds: [] };
  }
  const inboxIds = row ? inboxIdsFromRow(row) : [];
  return { apiKey, inboxId: inboxIds[0] ?? null, inboxIds };
}

export async function getAgentMailCredentials(
  workspaceId: string,
): Promise<{ apiKey: string | null; inboxId: string | null; inboxIds: string[] }> {
  const row = await getSecretRow(workspaceId);
  const apiKey = row?.agentmailApiKey?.trim() || null;
  if (!apiKey) {
    return { apiKey: null, inboxId: null, inboxIds: [] };
  }
  try {
    const inboxIds = (await listLiveInboxesForApiKey(apiKey)).map(
      (inbox) => inbox.inboxId,
    );
    return { apiKey, inboxId: inboxIds[0] ?? null, inboxIds };
  } catch {
    // AgentMail unreachable — fall back to last synced ids for webhooks/drafts.
    const inboxIds = row ? inboxIdsFromRow(row) : [];
    return { apiKey, inboxId: inboxIds[0] ?? null, inboxIds };
  }
}

async function syncStoredInboxIdsFromLive(
  workspaceId: string,
  apiKey: string,
  inboxIds: string[],
): Promise<void> {
  const row = await getSecretRow(workspaceId);
  const stored = row ? inboxIdsFromRow(row) : [];
  if (sameInboxIdSet(stored, inboxIds)) return;
  const contacts = pruneInboxContacts(inboxContactsFromRow(row), inboxIds);
  await upsertAgentMailSecrets(workspaceId, apiKey, inboxIds, {
    inboxContacts: contacts,
  });
  await ensureAgentMailWebhook(workspaceId, apiKey, inboxIds, {
    previousApiKey: apiKey,
  });
}

export function inboxLabel(inbox: AgentMailInboxSummary): string {
  return inbox.displayName?.trim() || inbox.email;
}

function toInboxSummary(inbox: {
  inboxId: string;
  email: string;
  displayName: string | null;
  podId: string | null;
}): AgentMailInboxSummary {
  return {
    inboxId: inbox.inboxId,
    email: inbox.email,
    displayName: inbox.displayName,
    podId: inbox.podId,
  };
}

export async function resolveInboxEmail(
  client: AgentMailClient,
  inboxId: string,
): Promise<string | null> {
  const cached = inboxEmailCache.get(inboxId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.email;
  }
  try {
    const inboxes = await client.listInboxes({ limit: 100 });
    const email = inboxes.find((inbox) => inbox.inboxId === inboxId)?.email ?? null;
    inboxEmailCache.set(inboxId, {
      email,
      expiresAt: Date.now() + INBOX_EMAIL_CACHE_MS,
    });
    return email;
  } catch {
    return null;
  }
}

export async function getAgentMailSettings(
  workspaceId: string,
): Promise<AgentMailSettings> {
  const { apiKey } = await getAgentMailCredentials(workspaceId);
  let listed: AgentMailInboxSummary[] = [];
  let organizationId: string | null = null;
  let inboxIds: string[] = [];

  if (apiKey) {
    try {
      listed = (await listLiveInboxesForApiKey(apiKey)).map(toInboxSummary);
      inboxIds = listed.map((inbox) => inbox.inboxId);
      // Keep DB + AgentMail webhook inboxes aligned with the live org list.
      void syncStoredInboxIdsFromLive(workspaceId, apiKey, inboxIds).catch(
        (error) => {
          console.error("Failed to sync AgentMail inbox ids:", error);
        },
      );
    } catch {
      // Keep settings readable even if AgentMail is unreachable.
      const row = await getSecretRow(workspaceId);
      inboxIds = row ? inboxIdsFromRow(row) : [];
      listed = inboxIds.map((id) => ({
        inboxId: id,
        email: id,
        displayName: null,
        podId: null,
      }));
    }
    try {
      const client = new AgentMailClient({ apiKey });
      const me = await client.authMe();
      organizationId = me.organizationId;
    } catch {
      // Ignore auth lookup failures for settings display.
    }
  }

  const secretRow = await getSecretRow(workspaceId);
  const inboxContacts = pruneInboxContacts(
    inboxContactsFromRow(secretRow),
    inboxIds,
  );
  const contactNames = await loadContactNamesById(
    workspaceId,
    Object.values(inboxContacts),
  );
  const inboxesWithContacts = enrichInboxesWithContacts(
    listed,
    inboxContacts,
    contactNames,
  );
  const first = inboxesWithContacts[0] ?? null;
  const replyTemplates = await getEmailReplyTemplates(workspaceId);

  return {
    apiKeyConfigured: Boolean(apiKey),
    apiKeyPreview: apiKey ? previewAgentMailApiKey(apiKey) : null,
    inboxId: inboxIds[0] ?? null,
    inboxEmail: first?.email ?? null,
    inboxDisplayName: first?.displayName ?? null,
    inboxIds,
    inboxes: inboxesWithContacts,
    organizationId,
    connected: Boolean(apiKey),
    replyGreetingTemplate: replyTemplates.greetingTemplateEn,
    replyGreetingTemplateEn: replyTemplates.greetingTemplateEn,
    replyGreetingTemplateNl: replyTemplates.greetingTemplateNl,
    replySignOffTemplateEn: replyTemplates.signOffTemplateEn,
    replySignOffTemplateNl: replyTemplates.signOffTemplateNl,
    webhookConfigured: Boolean(secretRow?.agentmailWebhookId?.trim()),
    grokWebhookConfigured: Boolean(
      secretRow?.emailGrokWebhookUrl?.trim() &&
        secretRow?.emailGrokWebhookKey?.trim(),
    ),
    grokWebhookUrlPreview: secretRow?.emailGrokWebhookUrl?.trim()
      ? previewUrl(secretRow.emailGrokWebhookUrl.trim())
      : null,
  };
}

export async function updateAgentMailSettings(
  workspaceId: string,
  patch: UpdateAgentMailSettingsInput,
): Promise<AgentMailSettings> {
  const current = await getAgentMailCredentials(workspaceId);
  let nextApiKey = current.apiKey;

  if (patch.apiKey !== undefined) {
    const trimmed = patch.apiKey.trim();
    nextApiKey = trimmed.length > 0 ? trimmed : null;
    invalidateInboxListCache(current.apiKey);
    if (nextApiKey) invalidateInboxListCache(nextApiKey);
  }

  // Inbox selection was removed — always use every inbox the API key can list.
  let nextInboxIds: string[] = [];
  if (nextApiKey) {
    try {
      nextInboxIds = (await listLiveInboxesForApiKey(nextApiKey)).map(
        (inbox) => inbox.inboxId,
      );
    } catch {
      nextInboxIds = current.inboxIds;
    }
  }

  const secretRow = await getSecretRow(workspaceId);
  let nextInboxContacts = pruneInboxContacts(
    inboxContactsFromRow(secretRow),
    nextInboxIds,
  );
  if (!nextApiKey) {
    nextInboxContacts = {};
  } else if (patch.inboxContacts) {
    for (const [inboxId, contactId] of Object.entries(patch.inboxContacts)) {
      if (!nextInboxIds.includes(inboxId)) continue;
      if (contactId == null) {
        delete nextInboxContacts[inboxId];
        continue;
      }
      const resolved = await resolveInboxContactId(workspaceId, contactId);
      if (resolved) nextInboxContacts[inboxId] = resolved;
      else delete nextInboxContacts[inboxId];
    }
    nextInboxContacts = pruneInboxContacts(nextInboxContacts, nextInboxIds);
  }

  await upsertAgentMailSecrets(workspaceId, nextApiKey, nextInboxIds, {
    inboxContacts: nextInboxContacts,
  });

  if (
    patch.replyGreetingTemplate !== undefined ||
    patch.replyGreetingTemplateEn !== undefined ||
    patch.replyGreetingTemplateNl !== undefined ||
    patch.replySignOffTemplateEn !== undefined ||
    patch.replySignOffTemplateNl !== undefined
  ) {
    const currentTemplates = await getEmailReplyTemplates(workspaceId);
    await upsertAgentMailSecrets(
      workspaceId,
      nextApiKey,
      nextInboxIds,
      {
        templates: {
          greetingTemplateEn:
            patch.replyGreetingTemplateEn ??
            patch.replyGreetingTemplate ??
            currentTemplates.greetingTemplateEn,
          greetingTemplateNl:
            patch.replyGreetingTemplateNl ??
            currentTemplates.greetingTemplateNl,
          signOffTemplateEn:
            patch.replySignOffTemplateEn ?? currentTemplates.signOffTemplateEn,
          signOffTemplateNl:
            patch.replySignOffTemplateNl ?? currentTemplates.signOffTemplateNl,
        },
        inboxContacts: nextInboxContacts,
      },
    );
  }

  await ensureAgentMailWebhook(workspaceId, nextApiKey, nextInboxIds, {
    previousApiKey: current.apiKey,
  });

  if (patch.grokWebhookUrl !== undefined || patch.grokWebhookKey !== undefined) {
    const currentSecrets = await getSecretRow(workspaceId);
    const nextUrl =
      patch.grokWebhookUrl !== undefined
        ? patch.grokWebhookUrl.trim() || null
        : currentSecrets?.emailGrokWebhookUrl?.trim() || null;
    const nextKey =
      patch.grokWebhookKey !== undefined
        ? patch.grokWebhookKey.trim() || null
        : currentSecrets?.emailGrokWebhookKey?.trim() || null;
    await upsertAgentMailSecrets(workspaceId, nextApiKey, nextInboxIds, {
      inboxContacts: nextInboxContacts,
      grokWebhook: {
        webhookUrl: nextUrl,
        webhookKey: nextKey,
      },
    });
  }

  return getAgentMailSettings(workspaceId);
}

export function agentsPublicWebhookUrl(): string | null {
  const base = resolveAgentsPublicWebhookBase();
  if (!base) return null;
  return `${base}/api/v1/webhooks/agentmail`;
}

const WEBHOOK_CLIENT_ID = "backsteros-core";

/** True when a stored/remote webhook URL is the agents-door AgentMail path. */
export function isAgentMailDoorWebhookUrl(url: string | null | undefined): boolean {
  const trimmed = url?.trim() || "";
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (!isAgentsDoorPublicBase(`${parsed.protocol}//${parsed.host}`)) {
      return false;
    }
    return parsed.pathname.replace(/\/$/, "") === "/api/v1/webhooks/agentmail";
  } catch {
    return false;
  }
}

export type AgentMailWebhookEnsureDecision =
  | { action: "noop"; reason: string }
  | { action: "update-inboxes"; toAdd: string[]; toRemove: string[] }
  | { action: "recreate"; reason: string };

/**
 * On any recreate decision, try adopting a healthy door webhook first so a
 * stored-url mismatch (staging in DB, door hook already live) cannot create a
 * duplicate next to ep_3MH1oiuNtrFCY.
 */
export function shouldAttemptAgentMailWebhookAdopt(
  decision: AgentMailWebhookEnsureDecision,
): boolean {
  return decision.action === "recreate";
}

/**
 * Decide whether the stored/remote AgentMail webhook is healthy or stale.
 * Non-door URLs and enabled:false remotes always recreate with the full inbox list.
 */
export function classifyAgentMailWebhookEnsure(input: {
  targetUrl: string;
  storedUrl: string | null;
  desiredInboxIds: readonly string[];
  remote: {
    enabled: boolean;
    url: string;
    inboxIds: readonly string[];
  } | null;
}): AgentMailWebhookEnsureDecision {
  const storedUrl = input.storedUrl?.trim() || null;
  if (!storedUrl || storedUrl !== input.targetUrl) {
    return {
      action: "recreate",
      reason: storedUrl
        ? `stored url mismatch (have ${storedUrl}, want ${input.targetUrl})`
        : "no stored webhook url",
    };
  }
  if (!isAgentMailDoorWebhookUrl(storedUrl)) {
    return {
      action: "recreate",
      reason: `stored url is not the agents door (${storedUrl})`,
    };
  }
  if (!input.remote) {
    return { action: "recreate", reason: "remote webhook missing or unreadable" };
  }
  if (!input.remote.enabled) {
    return { action: "recreate", reason: "remote webhook enabled:false" };
  }
  const remoteUrl = input.remote.url.trim();
  if (remoteUrl !== input.targetUrl || !isAgentMailDoorWebhookUrl(remoteUrl)) {
    return {
      action: "recreate",
      reason: `remote url is not the door target (${remoteUrl || "empty"})`,
    };
  }
  const currentInboxIds = [...input.remote.inboxIds];
  const toAdd = input.desiredInboxIds.filter(
    (id) => !currentInboxIds.includes(id),
  );
  const toRemove = currentInboxIds.filter(
    (id) => !input.desiredInboxIds.includes(id),
  );
  if (toAdd.length > 0 || toRemove.length > 0) {
    return { action: "update-inboxes", toAdd, toRemove };
  }
  return {
    action: "noop",
    reason: "webhook already points at the agents door with the full inbox list",
  };
}

/** True when getWebhook failed because the webhook is gone (only then recreate). */
export function isAgentMailWebhookNotFoundError(error: unknown): boolean {
  if (error instanceof AgentMailApiError) {
    if (error.status === 404) return true;
    const body = `${error.message} ${error.body}`.toLowerCase();
    return error.status === 400 && body.includes("not found");
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return msg.includes("not found") && msg.includes("404");
  }
  return false;
}

/** Pick a healthy remote webhook that already points at the agents door URL. */
export function pickAdoptableAgentMailWebhook<
  T extends { webhookId: string; url: string; enabled: boolean },
>(webhooks: readonly T[], targetUrl: string): T | null {
  const want = targetUrl.trim();
  if (!want || !isAgentMailDoorWebhookUrl(want)) return null;
  for (const hook of webhooks) {
    if (!hook.enabled) continue;
    if (hook.url.trim() !== want) continue;
    if (!hook.webhookId.trim()) continue;
    return hook;
  }
  return null;
}

async function clearStoredWebhook(
  workspaceId: string,
  apiKey: string | null,
  inboxIds: string[],
): Promise<void> {
  await upsertAgentMailSecrets(workspaceId, apiKey, inboxIds, {
    webhook: {
      webhookId: null,
      webhookSecret: null,
      webhookUrl: null,
    },
  });
}

/** Injectable seams for ensure webhook tests (mocked AgentMail client flow). */
export const agentMailWebhookEnsureDeps = {
  createClient: (apiKey: string) => new AgentMailClient({ apiKey }),
  getSecretRow,
  upsertSecrets: upsertAgentMailSecrets,
  agentsPublicWebhookUrl,
};

export async function ensureAgentMailWebhook(
  workspaceId: string,
  apiKey: string | null,
  inboxIds: string[],
  options?: { previousApiKey?: string | null },
): Promise<void> {
  const targetUrl = agentMailWebhookEnsureDeps.agentsPublicWebhookUrl();
  const secretRow = await agentMailWebhookEnsureDeps.getSecretRow(workspaceId);
  const existingId = secretRow?.agentmailWebhookId?.trim() || null;
  const existingUrl = secretRow?.agentmailWebhookUrl?.trim() || null;
  const existingSecret = secretRow?.agentmailWebhookSecret?.trim() || null;
  const deleteKey =
    options?.previousApiKey?.trim() ||
    secretRow?.agentmailApiKey?.trim() ||
    apiKey ||
    null;

  if (!apiKey) {
    if (existingId && deleteKey) {
      try {
        await agentMailWebhookEnsureDeps
          .createClient(deleteKey)
          .deleteWebhook(existingId);
      } catch {
        // Best-effort remote cleanup.
      }
    }
    if (existingId || existingSecret || existingUrl) {
      await clearStoredWebhook(workspaceId, null, inboxIds);
    }
    return;
  }

  if (inboxIds.length === 0) {
    console.info(
      "[agentmail] ensureWebhook no-op: no inbox ids configured",
      workspaceId,
    );
    return;
  }
  if (!targetUrl) {
    console.info(
      "[agentmail] ensureWebhook no-op: agents public webhook base unavailable (local-core or door unset)",
      workspaceId,
    );
    return;
  }

  const client = agentMailWebhookEnsureDeps.createClient(apiKey);

  try {
    let remote: {
      webhookId: string;
      enabled: boolean;
      url: string;
      inboxIds: string[];
      secret: string;
    } | null = null;
    if (existingId && existingSecret) {
      try {
        const current = await client.getWebhook(existingId);
        remote = {
          webhookId: current.webhookId,
          enabled: current.enabled,
          url: current.url,
          inboxIds: current.inboxIds,
          secret: current.secret,
        };
      } catch (error) {
        if (isAgentMailWebhookNotFoundError(error)) {
          remote = null;
        } else {
          // 5xx / 429 / network: keep the existing webhook; do not delete+recreate.
          console.warn(
            "[agentmail] ensureWebhook keeping existing webhook after getWebhook error:",
            error instanceof Error ? error.message : error,
            workspaceId,
            existingId,
          );
          return;
        }
      }
    }

    const decision = classifyAgentMailWebhookEnsure({
      targetUrl,
      storedUrl: existingUrl,
      desiredInboxIds: inboxIds,
      remote,
    });

    if (decision.action === "noop") {
      console.info(
        "[agentmail] ensureWebhook no-op:",
        decision.reason,
        workspaceId,
        existingId,
      );
      return;
    }

    if (decision.action === "update-inboxes" && existingId) {
      await client.updateWebhook(existingId, {
        addInboxIds: decision.toAdd.length > 0 ? decision.toAdd : undefined,
        removeInboxIds:
          decision.toRemove.length > 0 ? decision.toRemove : undefined,
        eventTypes: ["message.received"],
      });
      console.info(
        "[agentmail] ensureWebhook updated inbox list",
        workspaceId,
        existingId,
        { added: decision.toAdd.length, removed: decision.toRemove.length },
      );
      return;
    }

    // Before creating a duplicate: adopt an existing healthy door webhook
    // (e.g. ops-created ep_* that cloud DB does not yet store, or stored URL
    // still points at staging while AgentMail already has the door hook).
    if (shouldAttemptAgentMailWebhookAdopt(decision)) {
      try {
        const listed = await client.listWebhooks();
        const adoptable = pickAdoptableAgentMailWebhook(listed, targetUrl);
        if (adoptable) {
          let adopted = adoptable;
          if (!adopted.secret?.trim()) {
            adopted = await client.getWebhook(adoptable.webhookId);
          }
          if (adopted.secret?.trim() && adopted.enabled) {
            await agentMailWebhookEnsureDeps.upsertSecrets(
              workspaceId,
              apiKey,
              inboxIds,
              {
                webhook: {
                  webhookId: adopted.webhookId,
                  webhookSecret: adopted.secret,
                  webhookUrl: adopted.url,
                },
              },
            );
            console.info(
              "[agentmail] ensureWebhook adopted existing door webhook:",
              adopted.webhookId,
              adopted.url,
              workspaceId,
            );
            const inboxDecision = classifyAgentMailWebhookEnsure({
              targetUrl,
              storedUrl: adopted.url,
              desiredInboxIds: inboxIds,
              remote: {
                enabled: adopted.enabled,
                url: adopted.url,
                inboxIds: adopted.inboxIds,
              },
            });
            if (
              inboxDecision.action === "update-inboxes" &&
              adopted.webhookId
            ) {
              await client.updateWebhook(adopted.webhookId, {
                addInboxIds:
                  inboxDecision.toAdd.length > 0
                    ? inboxDecision.toAdd
                    : undefined,
                removeInboxIds:
                  inboxDecision.toRemove.length > 0
                    ? inboxDecision.toRemove
                    : undefined,
                eventTypes: ["message.received"],
              });
              console.info(
                "[agentmail] ensureWebhook updated adopted webhook inboxes",
                workspaceId,
                adopted.webhookId,
                {
                  added: inboxDecision.toAdd.length,
                  removed: inboxDecision.toRemove.length,
                },
              );
            }
            return;
          }
        }
      } catch (error) {
        // Transient listWebhooks/getWebhook failure: keep the current
        // registration — never fall through to createWebhook (duplicate hook).
        console.warn(
          "[agentmail] ensureWebhook keeping existing webhook after listWebhooks error:",
          error instanceof Error ? error.message : error,
          workspaceId,
          existingId,
        );
        return;
      }
    }

    const recreateReason =
      decision.action === "recreate"
        ? decision.reason
        : "inbox list drift without stored webhook id";
    console.info(
      "[agentmail] ensureWebhook recreating:",
      recreateReason,
      workspaceId,
      existingId,
    );

    // Create the replacement first; only delete the old webhook after success
    // so a create failure cannot leave us with no webhook.
    const created = await client.createWebhook({
      url: targetUrl,
      eventTypes: ["message.received"],
      inboxIds,
      clientId: WEBHOOK_CLIENT_ID,
    });
    await agentMailWebhookEnsureDeps.upsertSecrets(workspaceId, apiKey, inboxIds, {
      webhook: {
        webhookId: created.webhookId,
        webhookSecret: created.secret,
        webhookUrl: created.url,
      },
    });
    if (existingId && existingId !== created.webhookId) {
      try {
        await client.deleteWebhook(existingId);
      } catch {
        // Ignore missing remote webhook.
      }
    }
  } catch (error) {
    console.error("Failed to ensure AgentMail webhook:", error);
  }
}

export async function listAgentMailWebhookSecrets(): Promise<
  Array<{
    workspaceId: string;
    secret: string;
    inboxIds: string[];
  }>
> {
  const rows = await db
    .select({
      workspaceId: workspaceIntegrationSecrets.workspaceId,
      secret: workspaceIntegrationSecrets.agentmailWebhookSecret,
      inboxIds: workspaceIntegrationSecrets.agentmailInboxIds,
    })
    .from(workspaceIntegrationSecrets);
  return rows.flatMap((row) => {
    const secret = row.secret?.trim();
    if (!secret) return [];
    return [
      {
        workspaceId: row.workspaceId,
        secret,
        inboxIds: Array.isArray(row.inboxIds) ? row.inboxIds : [],
      },
    ];
  });
}

export async function listAgentMailInboxes(
  workspaceId: string,
): Promise<AgentMailInboxSummary[]> {
  const { apiKey } = await getAgentMailCredentials(workspaceId);
  if (!apiKey) {
    throw new AgentMailApiError(400, "", "AgentMail API key is not configured");
  }
  const client = new AgentMailClient({ apiKey });
  const inboxes = await client.listInboxes({ limit: 100 });
  return inboxes.map(toInboxSummary);
}

export async function testAgentMailConnection(
  workspaceId: string,
): Promise<AgentMailTestConnectionResult> {
  const { apiKey } = await getAgentMailCredentials(workspaceId);
  if (!apiKey) {
    return {
      ok: false,
      error: "AgentMail API key is not configured.",
      organizationId: null,
      inboxEmail: null,
      inboxCount: null,
    };
  }

  try {
    const client = new AgentMailClient({ apiKey });
    const [me, inboxes] = await Promise.all([
      client.authMe(),
      client.listInboxes({ limit: 100 }),
    ]);
    const inboxIds = inboxes.map((entry) => entry.inboxId);
    void syncStoredInboxIdsFromLive(workspaceId, apiKey, inboxIds).catch(
      (error) => {
        console.error("Failed to sync AgentMail inbox ids:", error);
      },
    );
    return {
      ok: true,
      error: null,
      organizationId: me.organizationId,
      inboxEmail: inboxes[0]?.email ?? null,
      inboxCount: inboxes.length,
    };
  } catch (error) {
    const message =
      error instanceof AgentMailApiError
        ? error.status === 401 || error.status === 403
          ? "AgentMail rejected the API key (unauthorized)."
          : error.message
        : error instanceof Error
          ? error.message
          : "AgentMail connection test failed.";
    return {
      ok: false,
      error: message,
      organizationId: null,
      inboxEmail: null,
      inboxCount: null,
    };
  }
}
