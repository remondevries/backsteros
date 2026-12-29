/**
 * Chat agents (OS-151) and shell chat threads / messages (OS-150).
 * Webhook secrets are write-only — never appear in response schemas.
 */
import { z } from "zod";

export const agentSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  contactId: z.string().nullable(),
  apiKeyId: z.string().nullable(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  role: z.string().nullable(),
  enabled: z.boolean(),
  /** Lower first — Settings Agent tab + shell chat peer strip. */
  sortOrder: z.number().int().default(0),
  webhookUrl: z.string().nullable(),
  /** True when a secret is stored; plaintext is never returned. */
  webhookSecretConfigured: z.boolean(),
  /**
   * ISO timestamp of the last successful Settings webhook Test.
   * Null until tested (or after URL/secret change / failed test).
   */
  webhookVerifiedAt: z.string().datetime().nullable(),
  /**
   * The agent's own id inside Grok Bot, reported by the agent via
   * `PATCH /api/v1/agents/me`. Null until reported. Optional for older cores.
   */
  grokbotAgentId: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/** Grok Bot agent id (usually a UUID); unique per workspace. */
export const grokbotAgentIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._:@-]+$/, "Use letters, digits and . _ : @ - only");

/** Body for `PATCH /api/v1/agents/me` — sent by the agent with its own key. */
export const reportAgentIdentityInputSchema = z.object({
  grokbotAgentId: grokbotAgentIdSchema,
});

export const agentsListSchema = z.object({
  agents: z.array(agentSchema),
});

export const createAgentInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  contactId: z.string().trim().min(1).nullable().optional(),
  apiKeyId: z.string().trim().min(1).nullable().optional(),
  avatarUrl: z.string().trim().max(2000).nullable().optional(),
  role: z.string().trim().max(200).nullable().optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
  webhookUrl: z.string().trim().max(2000).nullable().optional(),
  /** Write-only — encrypted at rest; never echoed. */
  webhookSecret: z.string().min(1).max(2000).optional(),
});

export const updateAgentInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    contactId: z.string().trim().min(1).nullable().optional(),
    apiKeyId: z.string().trim().min(1).nullable().optional(),
    avatarUrl: z.string().trim().max(2000).nullable().optional(),
    role: z.string().trim().max(200).nullable().optional(),
    enabled: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
    webhookUrl: z.string().trim().max(2000).nullable().optional(),
    /** Set/replace secret. Omit to leave unchanged. Empty string clears. */
    webhookSecret: z.string().max(2000).optional(),
    /** Owner override; agents normally report this via `/agents/me`. */
    grokbotAgentId: grokbotAgentIdSchema.nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field is required",
  });

/** Replace workspace agent order (ids low → high sortOrder). */
export const reorderAgentsInputSchema = z.object({
  agentIds: z.array(z.string().trim().min(1)).min(1).max(200),
});

export const chatThreadMessageRoleSchema = z.enum([
  "user",
  "assistant",
  "system",
]);

export const chatThreadScopeSchema = z.enum(["global", "project", "agent_dm"]);

export const chatThreadMessageSpeakerKindSchema = z.enum([
  "user",
  "claude",
  "agent",
]);

export const chatThreadMessageSourceSchema = z.enum([
  "firm_chat",
  "grok_handoff",
  "proactive_routine",
]);

/** Who a Firm chat message was sent to. Null on rows written before this. */
export const chatThreadMessageRecipientKindSchema = z.enum([
  "claude",
  "webhook",
  "user",
]);

const recipientIdSchema = z.string().trim().min(1).max(200);
const recipientNameSchema = z.string().trim().min(1).max(200);

function refineRecipient(
  value: {
    recipientKind?: "claude" | "webhook" | "user";
    recipientId?: string;
    recipientName?: string;
  },
  ctx: z.RefinementCtx,
) {
  if (!value.recipientKind) {
    if (value.recipientId || value.recipientName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "recipientKind is required when a recipient is set",
        path: ["recipientKind"],
      });
    }
    return;
  }
  if (value.recipientKind === "webhook" && !value.recipientId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "recipientId is required when recipientKind is webhook",
      path: ["recipientId"],
    });
  }
  if (value.recipientKind !== "webhook" && value.recipientId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "recipientId is only used when recipientKind is webhook",
      path: ["recipientId"],
    });
  }
}

/** Rendered entity / interactive cards stored with a Firm chat message. */
export const chatThreadMessageCardsSchema = z
  .array(z.record(z.string(), z.unknown()))
  .max(12);

export const chatThreadMessageStatusSchema = z.enum([
  "pending",
  "streaming",
  "done",
  "error",
]);

/**
 * Resolved `[@kind:…]` embed for agents / thread APIs. `body` stays raw tokens;
 * this array is additive so older clients ignore it safely.
 */
export const chatResolvedMentionSchema = z.object({
  kind: z.string(),
  /** Exact token as it appears in `body`, e.g. `[@task:OS-144]`. */
  raw: z.string(),
  resolved: z.boolean(),
  id: z.string().nullable().optional(),
  displayId: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  /** Agents-API path to fetch full details, e.g. `/api/v1/tasks/OS-144`. */
  path: z.string().nullable().optional(),
});

export const chatThreadMessageChoiceStyleSchema = z.enum([
  "default",
  "primary",
  "danger",
]);

export const chatThreadMessageChoiceOptionSchema = z
  .object({
    label: z.string().trim().min(1).max(60),
    /** Defaults to `label` when omitted. */
    value: z.string().trim().min(1).max(500).optional(),
    style: chatThreadMessageChoiceStyleSchema.optional(),
  })
  .transform((option) => ({
    label: option.label,
    value: (option.value?.trim() || option.label).slice(0, 500),
    ...(option.style ? { style: option.style } : {}),
  }));

/**
 * Interactive choice buttons on an assistant message. `body` stays the copy;
 * options render below the bubble on desktop.
 */
export const chatThreadMessageChoicesSchema = z.object({
  prompt: z.string().trim().min(1).max(200).optional(),
  multiSelect: z.boolean().default(false),
  options: z.array(chatThreadMessageChoiceOptionSchema).min(2).max(6),
});

/** Server-set once the owner answers; null while unanswered. */
export const chatThreadMessageChoicesAnswerSchema = z.object({
  values: z.array(z.string().min(1).max(500)).min(1).max(6),
  answeredAt: z.string().datetime(),
});

/** Approval card kinds (icon + framing on desktop). */
export const chatThreadMessageApprovalKindSchema = z.enum([
  "deploy",
  "invoice",
  "email",
  "payment",
  "delete",
  "generic",
]);

export const chatThreadMessageApprovalFieldSchema = z.object({
  label: z.string().trim().min(1).max(40),
  value: z.string().trim().min(1).max(200),
});

/**
 * Interactive approve/reject card on an assistant message. Optional alongside
 * `choices`; desktop renders below the bubble.
 */
export const chatThreadMessageApprovalPaymentProposalSchema = z.object({
  proposalId: z.string().trim().min(1).max(64),
  /** Exact SHA-256 hex — Remon approval must match server proposal hash. */
  proposalHash: z.string().trim().length(64),
  /**
   * OS-169 — when true, chat Approve / Retry stays disabled until Remon
   * explicitly acknowledges via the dedicated ack control (not Approve alone).
   */
  requiresUnknownOutcomeAck: z.boolean().optional(),
  unknownOutcomeAcknowledged: z.boolean().optional(),
  unknownOutcomeAckLabel: z.string().trim().min(1).max(120).optional(),
  /**
   * M3 — first payment to this IBAN (not allowlisted, never executed). Chat
   * Approve then needs an explicit confirmation (`confirmNewPayee` on answer).
   */
  newPayee: z.boolean().optional(),
});

export const chatThreadMessageApprovalSchema = z.object({
  title: z.string().trim().min(1).max(120),
  kind: chatThreadMessageApprovalKindSchema.default("generic"),
  summary: z.string().trim().min(1).max(500),
  fields: z.array(chatThreadMessageApprovalFieldSchema).max(12).optional(),
  /** Longer markdown / diff summary; collapsible on desktop. */
  details: z.string().trim().min(1).max(8192).optional(),
  approveLabel: z.string().trim().min(1).max(40).optional(),
  rejectLabel: z.string().trim().min(1).max(40).optional(),
  /** When true, Approve uses the danger button style. */
  destructive: z.boolean().default(false),
  /**
   * OS-167 — when kind=payment, binds this card to a bunq payment proposal.
   * Owner /answer approved|rejected consumes the proposal (agents cannot).
   */
  paymentProposal: chatThreadMessageApprovalPaymentProposalSchema.optional(),
});

export const chatThreadMessageApprovalDecisionSchema = z.enum([
  "approved",
  "rejected",
]);

/** Server-set once the owner answers; null while unanswered. */
export const chatThreadMessageApprovalAnswerSchema = z.object({
  decision: chatThreadMessageApprovalDecisionSchema,
  note: z.string().trim().min(1).max(500).optional(),
  answeredAt: z.string().datetime(),
});

/** Small form field types on an assistant message. */
export const chatThreadMessageFormFieldTypeSchema = z.enum([
  "text",
  "textarea",
  "number",
  "date",
  "select",
  "checkbox",
]);

export const chatThreadMessageFormSelectOptionSchema = z.object({
  label: z.string().trim().min(1).max(60),
  value: z.string().trim().min(1).max(200),
});

export const chatThreadMessageFormFieldNameSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9_]+$/, "Field name must be [a-z0-9_]")
  .min(1)
  .max(40);

export const chatThreadMessageFormFieldSchema = z
  .object({
    name: chatThreadMessageFormFieldNameSchema,
    label: z.string().trim().min(1).max(40),
    type: chatThreadMessageFormFieldTypeSchema,
    required: z.boolean().default(false),
    placeholder: z.string().trim().min(1).max(80).optional(),
    defaultValue: z
      .union([z.string(), z.number(), z.boolean()])
      .optional(),
    options: z
      .array(chatThreadMessageFormSelectOptionSchema)
      .min(2)
      .max(12)
      .optional(),
    min: z.union([z.number(), z.string().trim().min(1).max(40)]).optional(),
    max: z.union([z.number(), z.string().trim().min(1).max(40)]).optional(),
  })
  .superRefine((field, ctx) => {
    if (field.type === "select") {
      if (!field.options || field.options.length < 2) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "select fields require 2–12 options",
          path: ["options"],
        });
      }
    } else if (field.options) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "options are only allowed on select fields",
        path: ["options"],
      });
    }
    if (
      (field.type === "number" || field.type === "date") &&
      field.min != null &&
      field.max != null
    ) {
      if (
        field.type === "number" &&
        typeof field.min === "number" &&
        typeof field.max === "number" &&
        field.min > field.max
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "min cannot exceed max",
          path: ["min"],
        });
      }
      if (
        field.type === "date" &&
        typeof field.min === "string" &&
        typeof field.max === "string" &&
        field.min > field.max
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "min cannot exceed max",
          path: ["min"],
        });
      }
    }
  });

/**
 * Interactive small form on an assistant message. Desktop renders inputs
 * below the bubble; owner answers via the shared `/answer` endpoint.
 */
export const chatThreadMessageFormSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(500).optional(),
    submitLabel: z.string().trim().min(1).max(40).optional(),
    fields: z.array(chatThreadMessageFormFieldSchema).min(1).max(8),
  })
  .superRefine((form, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < form.fields.length; i += 1) {
      const name = form.fields[i]!.name;
      if (seen.has(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate field name: ${name}`,
          path: ["fields", i, "name"],
        });
      }
      seen.add(name);
    }
  });

export const chatThreadMessageFormValueSchema = z.union([
  z.string().max(4000),
  z.number(),
  z.boolean(),
]);

/** Server-set once the owner submits; null while unanswered. */
export const chatThreadMessageFormAnswerSchema = z.object({
  values: z.record(z.string(), chatThreadMessageFormValueSchema),
  answeredAt: z.string().datetime(),
});

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validate submitted form values against a stored form definition.
 * Returns cleaned values or a human-readable error message.
 */
export function validateChatThreadFormAnswer(
  form: z.infer<typeof chatThreadMessageFormSchema>,
  rawValues: Record<string, unknown>,
):
  | { ok: true; values: Record<string, string | number | boolean> }
  | { ok: false; error: string } {
  const allowed = new Set(form.fields.map((field) => field.name));
  for (const key of Object.keys(rawValues)) {
    if (!allowed.has(key)) {
      return { ok: false, error: `Unknown form field: ${key}` };
    }
  }

  const values: Record<string, string | number | boolean> = {};
  for (const field of form.fields) {
    const raw = rawValues[field.name];
    const missing =
      raw === undefined ||
      raw === null ||
      (typeof raw === "string" && raw.trim() === "");

    if (field.type === "checkbox") {
      const checked = raw === true || raw === "true" || raw === 1 || raw === "1";
      if (field.required && !checked) {
        return { ok: false, error: `${field.label} is required` };
      }
      values[field.name] = checked;
      continue;
    }

    if (missing) {
      if (field.required) {
        return { ok: false, error: `${field.label} is required` };
      }
      continue;
    }

    if (field.type === "number") {
      const num =
        typeof raw === "number"
          ? raw
          : typeof raw === "string"
            ? Number(raw.trim())
            : NaN;
      if (!Number.isFinite(num)) {
        return { ok: false, error: `${field.label} must be a number` };
      }
      if (typeof field.min === "number" && num < field.min) {
        return {
          ok: false,
          error: `${field.label} must be ≥ ${field.min}`,
        };
      }
      if (typeof field.max === "number" && num > field.max) {
        return {
          ok: false,
          error: `${field.label} must be ≤ ${field.max}`,
        };
      }
      values[field.name] = num;
      continue;
    }

    if (field.type === "date") {
      const date =
        typeof raw === "string"
          ? raw.trim()
          : typeof raw === "number"
            ? String(raw)
            : "";
      if (!ISO_DATE_RE.test(date)) {
        return {
          ok: false,
          error: `${field.label} must be a date (YYYY-MM-DD)`,
        };
      }
      if (typeof field.min === "string" && date < field.min) {
        return {
          ok: false,
          error: `${field.label} must be on or after ${field.min}`,
        };
      }
      if (typeof field.max === "string" && date > field.max) {
        return {
          ok: false,
          error: `${field.label} must be on or before ${field.max}`,
        };
      }
      values[field.name] = date;
      continue;
    }

    if (field.type === "select") {
      const value = typeof raw === "string" ? raw.trim() : String(raw);
      const allowedValues = new Set(
        (field.options ?? []).map((option) => option.value),
      );
      if (!allowedValues.has(value)) {
        return {
          ok: false,
          error: `${field.label} has an invalid option`,
        };
      }
      values[field.name] = value;
      continue;
    }

    // text / textarea
    const text =
      typeof raw === "string"
        ? raw.trim()
        : typeof raw === "number" || typeof raw === "boolean"
          ? String(raw)
          : "";
    if (!text && field.required) {
      return { ok: false, error: `${field.label} is required` };
    }
    if (text.length > 4000) {
      return {
        ok: false,
        error: `${field.label} is too long (max 4000)`,
      };
    }
    if (text) values[field.name] = text;
  }

  return { ok: true, values };
}

/** Build the user-message body posted after a form submit. */
export function formatChatThreadFormAnswerBody(
  form: z.infer<typeof chatThreadMessageFormSchema>,
  values: Record<string, string | number | boolean>,
): string {
  const lines = [`Submitted: ${form.title.trim() || "Form"}`];
  for (const field of form.fields) {
    if (!(field.name in values)) continue;
    const raw = values[field.name]!;
    let display: string;
    if (field.type === "checkbox") {
      display = raw === true ? "Yes" : "No";
    } else if (field.type === "select") {
      const option = (field.options ?? []).find(
        (entry) => entry.value === String(raw),
      );
      display = option?.label ?? String(raw);
    } else {
      display = String(raw);
    }
    lines.push(`${field.label}: ${display}`);
  }
  return lines.join("\n");
}

/**
 * Recipient ref on an agent-posted email draft — email address, contact display
 * id (`C-12`), UUID, or `[@contact:C-12]` / `{ contactId }` / `{ email }`.
 */
export const chatThreadMessageEmailDraftRecipientRefSchema = z.union([
  z.string().trim().min(1).max(320),
  z
    .object({
      contactId: z.string().trim().min(1).max(80).optional(),
      email: z.string().trim().min(1).max(320).optional(),
      mention: z.string().trim().min(1).max(80).optional(),
    })
    .superRefine((value, ctx) => {
      if (!value.contactId && !value.email && !value.mention) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Recipient needs contactId, email, or mention",
        });
      }
    }),
]);

/** Resolved recipient stored on the message (after server validation). */
export const chatThreadMessageEmailDraftRecipientSchema = z.object({
  email: z.string().trim().email().max(320),
  name: z.string().trim().min(1).max(200).nullable().optional(),
  contactId: z.string().trim().min(1).max(80).nullable().optional(),
});

export const chatThreadMessageEmailDraftFromSchema = z.object({
  inboxId: z.string().trim().min(1).max(200),
  email: z.string().trim().email().max(320),
  displayName: z.string().trim().min(1).max(200).nullable().optional(),
});

export const chatThreadMessageEmailDraftAttachmentSchema = z.object({
  id: z.string().trim().min(1),
  filename: z.string().trim().min(1).max(260),
  mime: z.string().trim().min(1).max(200),
  size: z.number().int().nonnegative(),
});

/**
 * Server-computed letter shell for the card / agent response.
 * Greeting + sign-off come from workspace templates for the From inbox —
 * not from the agent. `text` is greeting + body + sign-off as it will send.
 */
export const chatThreadMessageEmailDraftPreviewSchema = z.object({
  greeting: z.string(),
  signOff: z.string(),
  text: z.string().min(1).max(40_960),
});

/**
 * Interactive email draft card on an assistant message.
 * Backed by a real BacksterOS Messages (AgentMail) draft — `draftId` + `from.inboxId`.
 * Stored `body` is body-only (no greeting/sign-off); `preview` is the composed letter.
 * Owner Send/Discard via the shared `/answer` endpoint.
 */
export const chatThreadMessageEmailDraftSchema = z.object({
  /** Messages / AgentMail draft id — card references this native draft. */
  draftId: z.string().trim().min(1).max(200),
  /** Compose session used when creating/updating the Messages draft. */
  composeSessionId: z.string().trim().min(1).max(200).optional(),
  to: z.array(chatThreadMessageEmailDraftRecipientSchema).min(1).max(10),
  cc: z.array(chatThreadMessageEmailDraftRecipientSchema).max(10).optional(),
  bcc: z.array(chatThreadMessageEmailDraftRecipientSchema).max(10).optional(),
  subject: z.string().trim().min(1).max(200),
  /**
   * Body-only (markdown or plain), ≤20KB — no greeting or sign-off.
   * Server wraps with From-inbox templates on send / preview.
   */
  body: z.string().min(1).max(20_480),
  from: chatThreadMessageEmailDraftFromSchema,
  /** Composed preview (greeting + body + sign-off) for UI / agent check. */
  preview: chatThreadMessageEmailDraftPreviewSchema,
  /** Existing Messages email conversation / AgentMail message id to reply in. */
  replyToConversationId: z.string().trim().min(1).max(200).optional(),
  attachmentIds: z.array(z.string().trim().min(1)).max(20).optional(),
  /** Resolved attachment metadata for the card (server-filled). */
  attachments: z
    .array(chatThreadMessageEmailDraftAttachmentSchema)
    .max(20)
    .optional(),
  /** Short agent note shown above the card, never sent. */
  note: z.string().trim().min(1).max(500).optional(),
});

/**
 * Agent POST body for `emailDraft` — recipients may be refs; server resolves
 * them into {@link chatThreadMessageEmailDraftSchema} before storing.
 * **`body` must be body-only** — do not include greeting or sign-off; the
 * server composes those from From-inbox templates and returns `preview`.
 */
export const chatThreadMessageEmailDraftInputSchema = z.object({
  to: z.array(chatThreadMessageEmailDraftRecipientRefSchema).min(1).max(10),
  cc: z.array(chatThreadMessageEmailDraftRecipientRefSchema).max(10).optional(),
  bcc: z.array(chatThreadMessageEmailDraftRecipientRefSchema).max(10).optional(),
  subject: z.string().trim().min(1).max(200),
  /** Body-only — no greeting / sign-off (≤20KB). */
  body: z.string().min(1).max(20_480),
  /** Allowed sending inbox id; omit to use the workspace default inbox. */
  from: z.string().trim().min(1).max(200).optional(),
  replyToConversationId: z.string().trim().min(1).max(200).optional(),
  attachmentIds: z.array(z.string().trim().min(1)).max(20).optional(),
  note: z.string().trim().min(1).max(500).optional(),
});

export const chatThreadMessageEmailDraftActionSchema = z.enum([
  "sent",
  "discarded",
]);

/** Server-set once Remon sends or discards; null while open. */
export const chatThreadMessageEmailDraftResultSchema = z.object({
  action: chatThreadMessageEmailDraftActionSchema,
  sentAt: z.string().datetime(),
  conversationId: z.string().nullable().optional(),
  messageId: z.string().nullable().optional(),
  finalTo: z.array(chatThreadMessageEmailDraftRecipientSchema).optional(),
  finalSubject: z.string().optional(),
  finalBody: z.string().optional(),
});

/** Optional Remon edits applied on Send before the server transmits. */
export const answerChatThreadMessageEmailDraftEditsSchema = z.object({
  to: z.array(chatThreadMessageEmailDraftRecipientRefSchema).min(1).max(10).optional(),
  cc: z.array(chatThreadMessageEmailDraftRecipientRefSchema).max(10).optional(),
  bcc: z.array(chatThreadMessageEmailDraftRecipientRefSchema).max(10).optional(),
  subject: z.string().trim().min(1).max(200).optional(),
  /** Body-only — no greeting / sign-off. */
  body: z.string().min(1).max(20_480).optional(),
  /** Sending inbox id — same values as agent `emailDraft.from`. */
  from: z.string().trim().min(1).max(200).optional(),
});

/** Owner sends or discards an assistant email draft card (once). */
export const answerChatThreadMessageEmailDraftInputSchema = z.object({
  emailAction: z.enum(["send", "discard"]),
  edits: answerChatThreadMessageEmailDraftEditsSchema.optional(),
});

export function formatChatThreadEmailDraftResultBody(
  draft: z.infer<typeof chatThreadMessageEmailDraftSchema>,
  result: z.infer<typeof chatThreadMessageEmailDraftResultSchema>,
): string {
  const subject =
    (result.finalSubject ?? draft.subject).trim() || "(no subject)";
  if (result.action === "discarded") {
    return `Discarded: ${subject}`;
  }
  const recipients = result.finalTo ?? draft.to;
  const names = recipients
    .map((r) => (r.name?.trim() ? r.name.trim() : r.email))
    .filter(Boolean);
  const toLabel = names.length > 0 ? names.join(", ") : "recipient";
  return `Sent: ${subject} to ${toLabel}`;
}

/** Live progress card on an assistant message (agent updates via PATCH). */
export const chatThreadMessageProgressStateSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "canceled",
]);

export const chatThreadMessageProgressStepStateSchema = z.enum([
  "pending",
  "running",
  "done",
  "failed",
]);

export const chatThreadMessageProgressStepSchema = z.object({
  label: z.string().trim().min(1).max(80),
  state: chatThreadMessageProgressStepStateSchema,
});

export const chatThreadMessageProgressSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    state: chatThreadMessageProgressStateSchema,
    steps: z.array(chatThreadMessageProgressStepSchema).max(20).optional(),
    current: z.number().int().nonnegative().optional(),
    total: z.number().int().positive().optional(),
    /** Short status line under the title / bar. */
    detail: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.current != null &&
      value.total != null &&
      value.current > value.total
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "progress.current cannot exceed progress.total",
        path: ["current"],
      });
    }
  });

export const CHAT_THREAD_PROGRESS_TERMINAL_STATES = [
  "succeeded",
  "failed",
  "canceled",
] as const;

export function isChatThreadProgressTerminal(
  state: z.infer<typeof chatThreadMessageProgressStateSchema>,
): boolean {
  return (CHAT_THREAD_PROGRESS_TERMINAL_STATES as readonly string[]).includes(
    state,
  );
}

/** File attached to a shell chat message (Spaces/R2-backed). */
export const chatThreadAttachmentKindSchema = z.enum([
  "image",
  "pdf",
  "file",
]);

export const chatThreadAttachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  mime: z.string(),
  size: z.number().int().nonnegative(),
  /** Authenticated download URL on core. */
  url: z.string(),
  /** Same as `url` for images; null for non-image kinds. */
  thumbnailUrl: z.string().nullable().optional(),
  kind: chatThreadAttachmentKindSchema,
});

/** Server-resolved Open Graph / HTML metadata for a URL in the message body. */
export const chatThreadLinkPreviewSchema = z.object({
  url: z.string().url(),
  siteName: z.string().nullable().optional(),
  faviconUrl: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  imageUrl: z.string().nullable().optional(),
});

export const chatThreadMessageReactionActorKindSchema = z.enum([
  "user",
  "agent",
]);

export const chatThreadMessageReactionSchema = z.object({
  emoji: z.string().trim().min(1).max(32),
  actorKey: z.string().trim().min(1).max(120),
  actorKind: chatThreadMessageReactionActorKindSchema,
  actorName: z.string().trim().max(120).nullable().optional(),
  createdAt: z.string().datetime(),
});

export const toggleChatThreadMessageReactionInputSchema = z.object({
  emoji: z.string().trim().min(1).max(32),
});

export const chatThreadMessageReplyPreviewSchema = z.object({
  id: z.string(),
  authorName: z.string().nullable(),
  speakerKind: z.string().nullable(),
  body: z.string(),
});

/** OS-223: lifecycle of a 1Password unlock request. */
export const unlockRequestStatusSchema = z.enum([
  "open",
  "approved",
  "unlocked",
  "failed",
  "expired",
]);

const unlockRequestMachineSchema = z.string().trim().min(1).max(120);

export const unlockRequestSchema = z.object({
  kind: z.literal("unlock_request"),
  id: z.string(),
  /** Name the caller gave for itself. */
  requester: z.string(),
  /** Verified caller label (agent or API key name). */
  requestedBy: z.string().nullable(),
  reason: z.string(),
  machine: z.string(),
  status: unlockRequestStatusSchema,
  threadId: z.string().nullable(),
  messageId: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.string().datetime(),
  /** Approve is refused after this time (2 minutes after creation). */
  expiresAt: z.string().datetime(),
  approvedAt: z.string().datetime().nullable(),
  resolvedAt: z.string().datetime().nullable(),
  updatedAt: z.string().datetime(),
});

export const createUnlockRequestInputSchema = z.object({
  requester: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(1).max(500),
  machine: unlockRequestMachineSchema,
});

export const unlockRequestResultInputSchema = z.object({
  ok: z.boolean(),
  error: z.string().trim().max(500).optional(),
});

export const resolveUnlockRequestsInputSchema = z.object({
  /** Limit to one machine; omit to resolve every active request. */
  machine: unlockRequestMachineSchema.optional(),
});

export const unlockRequestResponseSchema = z.object({
  unlockRequest: unlockRequestSchema,
});

export const createUnlockRequestResultSchema = z.object({
  unlockRequest: unlockRequestSchema,
  /** True when an active request for this machine already existed. */
  deduped: z.boolean(),
});

export const unlockRequestsListSchema = z.object({
  unlockRequests: z.array(unlockRequestSchema),
});

export const resolveUnlockRequestsResultSchema = z.object({
  resolved: z.number().int().nonnegative(),
  unlockRequests: z.array(unlockRequestSchema),
});

export const chatThreadMessageSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  role: chatThreadMessageRoleSchema,
  authorContactId: z.string().nullable(),
  authorName: z.string().nullable(),
  body: z.string(),
  status: chatThreadMessageStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  /** Present when `body` contains mention tokens (resolved server-side). */
  mentions: z.array(chatResolvedMentionSchema).optional(),
  /** Assistant-only interactive options. */
  choices: chatThreadMessageChoicesSchema.optional(),
  /** Present (possibly null) when `choices` is set. */
  choicesAnswer: chatThreadMessageChoicesAnswerSchema.nullable().optional(),
  /** Assistant-only approve/reject card. */
  approval: chatThreadMessageApprovalSchema.optional(),
  /** Present (possibly null) when `approval` is set. */
  approvalAnswer: chatThreadMessageApprovalAnswerSchema.nullable().optional(),
  /** Assistant-only small form card. */
  form: chatThreadMessageFormSchema.optional(),
  /** Present (possibly null) when `form` is set. */
  formAnswer: chatThreadMessageFormAnswerSchema.nullable().optional(),
  /** Assistant-only email draft card (WYSIWYG send via Messages). */
  emailDraft: chatThreadMessageEmailDraftSchema.optional(),
  /** Present (possibly null) when `emailDraft` is set. */
  emailDraftResult: chatThreadMessageEmailDraftResultSchema
    .nullable()
    .optional(),
  /** Assistant-only live progress / status card. */
  progress: chatThreadMessageProgressSchema.optional(),
  /** Files linked to this message (upload then reference by id). */
  attachments: z.array(chatThreadAttachmentSchema).optional(),
  /** URL previews for http(s) links in `body` (unless skipped). */
  linkPreviews: z.array(chatThreadLinkPreviewSchema).optional(),
  speakerKind: chatThreadMessageSpeakerKindSchema.optional(),
  cards: chatThreadMessageCardsSchema.nullable().optional(),
  source: chatThreadMessageSourceSchema.optional(),
  recipientKind: chatThreadMessageRecipientKindSchema.nullable().optional(),
  recipientId: z.string().nullable().optional(),
  recipientName: z.string().nullable().optional(),
  readAt: z.string().datetime().nullable().optional(),
  reactions: z.array(chatThreadMessageReactionSchema).optional(),
  /** Message this one replies to (quoted reply). */
  replyToMessageId: z.string().nullable().optional(),
  /** Resolved preview of the replied-to message; null when it no longer exists. */
  replyTo: chatThreadMessageReplyPreviewSchema.nullable().optional(),
  /** OS-223: Core-owned 1Password unlock request card. */
  unlockRequest: unlockRequestSchema.optional(),
});

export const chatThreadSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  /** Null on the unified Firm global thread (and unbound project threads). */
  agentId: z.string().nullable(),
  /**
   * Project chat room id when this thread is a project room (one per
   * project). Null for direct agent DMs and the unified global thread.
   */
  projectId: z.string().nullable(),
  scope: chatThreadScopeSchema.optional(),
  title: z.string().nullable().optional(),
  claudeSessionId: z.string().nullable().optional(),
  /** ISO timestamp while waiting for an agent reply; null otherwise. */
  pendingReplyAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  unreadCount: z.number().int().nonnegative().optional(),
});

export const chatThreadWithMessagesSchema = chatThreadSchema.extend({
  agentName: z.string().optional(),
  messages: z.array(chatThreadMessageSchema),
  /** True when the thread hit the server message page cap (OS-162). */
  hasMore: z.boolean().optional(),
});

/** List row for shell DM notifications — thread + agent + latest assistant msg. */
export const chatThreadListItemSchema = chatThreadSchema.extend({
  agentName: z.string(),
  agentAvatarUrl: z.string().nullable(),
  agentContactId: z.string().nullable(),
  lastAssistantMessage: chatThreadMessageSchema.nullable(),
});

export const chatThreadsListSchema = z.object({
  threads: z.array(chatThreadListItemSchema),
  /** True when more DM threads exist beyond the server cap (OS-162). */
  has_more: z.boolean().optional(),
});

export const chatThreadMessagesListSchema = z.object({
  messages: z.array(chatThreadMessageSchema),
  /** True when more messages exist beyond the server cap (OS-162). */
  has_more: z.boolean().optional(),
  nextCursor: z.string().nullable().optional(),
});

export const firmChatThreadsListSchema = z.object({
  threads: z.array(chatThreadSchema),
  nextCursor: z.string().nullable(),
});

export const getOrCreateFirmChatThreadInputSchema = z
  .object({
    scope: z.enum(["global", "project"]),
    projectId: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.scope === "project" && !value.projectId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "projectId is required when scope is project",
        path: ["projectId"],
      });
    }
    if (value.scope === "global" && value.projectId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "projectId must be omitted when scope is global",
        path: ["projectId"],
      });
    }
  });

export const updateFirmChatThreadInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200).nullable().optional(),
    claudeSessionId: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .refine(
    (value) => value.title !== undefined || value.claudeSessionId !== undefined,
    { message: "At least one of title or claudeSessionId is required" },
  );

export const markChatThreadMessagesReadInputSchema = z.object({
  messageIds: z.array(z.string().trim().min(1)).max(200).optional(),
});

export const markChatThreadMessagesReadResultSchema = z.object({
  updated: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
});

export const createFirmChatMessageInputSchema = z
  .object({
    body: z.string().trim().max(32_000).default(""),
    speakerKind: chatThreadMessageSpeakerKindSchema.optional(),
    source: chatThreadMessageSourceSchema.optional(),
    cards: chatThreadMessageCardsSchema.optional(),
    authorName: z.string().trim().min(1).max(200).optional(),
    recipientKind: chatThreadMessageRecipientKindSchema.optional(),
    recipientId: recipientIdSchema.optional(),
    recipientName: recipientNameSchema.optional(),
    /** Reply to this message in the same thread (quoted reply). */
    replyToMessageId: z.string().trim().min(1).max(120).nullable().optional(),
    /** Previously uploaded attachment ids to attach to this message (max 20). */
    attachmentIds: z.array(z.string().trim().min(1)).max(20).optional(),
  })
  .superRefine(refineRecipient);

export const updateFirmChatMessageRecipientInputSchema = z
  .object({
    recipientKind: chatThreadMessageRecipientKindSchema,
    recipientId: recipientIdSchema.optional(),
    recipientName: recipientNameSchema.optional(),
  })
  .superRefine(refineRecipient);

export const proactiveChatMessageInputSchema = z.object({
  body: z.string().trim().min(1).max(32_000),
  threadId: z.string().trim().min(1).optional(),
  projectId: z.string().trim().min(1).optional(),
  cards: chatThreadMessageCardsSchema.optional(),
  title: z.string().trim().min(1).max(200).optional(),
});

export const chatMessageSearchHitSchema = z.object({
  id: z.string(),
  type: z.literal("chat"),
  threadId: z.string(),
  projectId: z.string().nullable(),
  scope: chatThreadScopeSchema,
  speakerKind: chatThreadMessageSpeakerKindSchema,
  source: chatThreadMessageSourceSchema,
  title: z.string().nullable(),
  snippet: z.string().nullable(),
  body: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const chatMessageSearchResultSchema = z.object({
  results: z.array(chatMessageSearchHitSchema),
  nextCursor: z.string().nullable(),
});

/**
 * Open a DM (`agentId`) or a project room (`projectId`). Exactly one required.
 * Project rooms route human messages to the agent already bound on the thread.
 */
export const getOrCreateChatThreadInputSchema = z
  .object({
    agentId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    const hasAgent = Boolean(value.agentId?.trim());
    const hasProject = Boolean(value.projectId?.trim());
    if (hasAgent === hasProject) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide exactly one of agentId or projectId",
        path: hasAgent ? ["projectId"] : ["agentId"],
      });
    }
  });

export const createChatThreadMessageInputSchema = z
  .object({
    body: z.string().trim().max(32_000).default(""),
    /**
     * Assistant replies only. Ignored / rejected on user posts.
     * Desktop renders buttons below the bubble; `body` is still the copy.
     */
    choices: chatThreadMessageChoicesSchema.optional(),
    /**
     * Assistant replies only. Approve/reject card below the bubble; owner
     * answers via the same `/answer` endpoint as choices.
     */
    approval: chatThreadMessageApprovalSchema.optional(),
    /**
     * Assistant replies only. Small form below the bubble; owner submits via
     * the same `/answer` endpoint (`{ values: { name: value } }`).
     */
    form: chatThreadMessageFormSchema.optional(),
    /**
     * Assistant replies only. Email draft card; owner Send/Discard via
     * `/answer` (`{ emailAction: "send"|"discard", edits? }`). Recipients may
     * be refs — server resolves before storing.
     */
    emailDraft: chatThreadMessageEmailDraftInputSchema.optional(),
    /**
     * Assistant replies only. Live status / progress card below the bubble;
     * agents PATCH the same message to update it.
     */
    progress: chatThreadMessageProgressSchema.optional(),
    /** Previously uploaded attachment ids to attach to this message (max 20). */
    attachmentIds: z.array(z.string().trim().min(1)).max(20).optional(),
    /**
     * Skip server-side URL preview fetch. Agents may set this; Remon desktop
     * usually leaves it unset.
     */
    skipLinkPreviews: z.boolean().optional(),
    /** Firm chat speaker. Owner posts default to user; agent keys default to agent. */
    speakerKind: chatThreadMessageSpeakerKindSchema.optional(),
    source: chatThreadMessageSourceSchema.optional(),
    cards: chatThreadMessageCardsSchema.optional(),
    /** Reply to this message in the same thread (quoted reply). */
    replyToMessageId: z.string().trim().min(1).max(120).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const hasBody = value.body.trim().length > 0;
    const hasAttachments = (value.attachmentIds?.length ?? 0) > 0;
    const hasEmailDraft = value.emailDraft != null;
    const hasCards = (value.cards?.length ?? 0) > 0;
    if (!hasBody && !hasAttachments && !hasEmailDraft && !hasCards) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Message body, attachments, emailDraft, or cards are required",
        path: ["body"],
      });
    }
  });

/**
 * Agent-only PATCH of an assistant message it owns. Updates progress (and
 * optionally body) in place — no new message, no agent.chat.message webhook.
 */
export const updateChatThreadMessageInputSchema = z
  .object({
    progress: chatThreadMessageProgressSchema.optional(),
    body: z.string().trim().min(1).max(32_000).optional(),
  })
  .refine(
    (value) => value.progress !== undefined || value.body !== undefined,
    { message: "At least one of progress or body is required" },
  );

export const updateChatThreadMessageResultSchema = z.object({
  message: chatThreadMessageSchema,
});

/** Result of uploading a chat attachment before posting a message. */
export const uploadChatThreadAttachmentResultSchema = chatThreadAttachmentSchema;

export const chatThreadAttachmentsListSchema = z.object({
  attachments: z.array(chatThreadAttachmentSchema),
});

export const createChatThreadMessageResultSchema = z.object({
  message: chatThreadMessageSchema,
  thread: chatThreadSchema,
  /**
   * True when the outbound agent webhook was accepted. The desktop may show a
   * short provisional “thinking” indicator; durable thinking comes from the
   * agent status API (`working` / `idle`), not this flag alone.
   */
  thinking: z.boolean(),
  /**
   * Present when the user message was stored but the outbound webhook could
   * not be fired (e.g. no URL configured). Shown inline in the chat UI.
   */
  webhookError: z.string().nullable(),
});

/** Owner answers assistant choice buttons (once). */
export const answerChatThreadMessageChoicesInputSchema = z.object({
  values: z.array(z.string().trim().min(1).max(500)).min(1).max(6),
});

/** Owner answers an assistant approval card (once). */
export const answerChatThreadMessageApprovalInputSchema = z.object({
  decision: chatThreadMessageApprovalDecisionSchema,
  note: z.string().trim().min(1).max(500).optional(),
  /**
   * Required when the card carries a bunq paymentProposal — hash-bound
   * Remon step-up code (6 digits). Ignored for non-payment cards.
   */
  approverCode: z.string().trim().regex(/^\d{6}$/).optional(),
  /** M3 — Remon confirms a never-before-paid IBAN (payment cards only). */
  confirmNewPayee: z.boolean().optional(),
});

/** Owner submits an assistant form card (once). */
export const answerChatThreadMessageFormInputSchema = z.object({
  values: z
    .record(z.string(), chatThreadMessageFormValueSchema)
    .refine((value) => Object.keys(value).length > 0, {
      message: "At least one form value is required",
    }),
});

/**
 * Body for `POST …/messages/{id}/answer` — approval (`decision`), email draft
 * (`emailAction`), form (`values` object), or choices (`values` array).
 */
export const answerChatThreadMessageInputSchema = z.union([
  answerChatThreadMessageApprovalInputSchema,
  answerChatThreadMessageEmailDraftInputSchema,
  answerChatThreadMessageFormInputSchema,
  answerChatThreadMessageChoicesInputSchema,
]);

export const answerChatThreadMessageChoicesResultSchema = z.object({
  /** Assistant message with choices/approval/form/emailDraft answer recorded. */
  message: chatThreadMessageSchema,
  /**
   * Normal user-message post for the chosen value(s) / decision / form /
   * email draft — same webhook path as typing a reply. Agents need no new logic.
   * Null when a bunq payment lands in needs_reconciliation (OS-169): the card
   * stays unanswered for explicit Remon reconciliation ack + Retry.
   */
  reply: createChatThreadMessageResultSchema.nullable(),
});

/** Alias — same shape for choices, approval, form, and email-draft answers. */
export const answerChatThreadMessageResultSchema =
  answerChatThreadMessageChoicesResultSchema;

/** Soft-delete one or more messages in a thread (owner only). */
export const deleteChatThreadMessagesInputSchema = z.object({
  messageIds: z.array(z.string().trim().min(1)).min(1).max(200),
});

export const deleteChatThreadMessagesResultSchema = z.object({
  deletedIds: z.array(z.string()),
});

/** Agent-reported working/idle presence for a shell DM thread. */
export const chatThreadAgentStatusStateSchema = z.enum(["working", "idle"]);

/** Max length for a working step label after sanitize. */
export const CHAT_THREAD_STATUS_LABEL_MAX = 60;

/**
 * Trim, strip controls / non-plain chars, collapse whitespace, cap length.
 * Empty → null.
 */
export function sanitizeChatThreadStatusLabel(
  raw: string | null | undefined,
): string | null {
  if (raw == null) return null;
  const plain = raw
    // Newlines / tabs → space so multi-line agent copy stays readable.
    .replace(/[\t\n\r\f\v]+/g, " ")
    // Drop other controls / C1 so the label stays plain text.
    .replace(/[\u0000-\u0008\u000E-\u001F\u007F-\u009F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CHAT_THREAD_STATUS_LABEL_MAX);
  return plain.length > 0 ? plain : null;
}

export const updateChatThreadAgentStatusInputSchema = z
  .object({
    state: chatThreadAgentStatusStateSchema,
    /**
     * Optional step label while `working` (shown instead of “Thinking…”).
     * Ignored when `idle`. Plain text; trimmed and capped at 60 chars.
     */
    label: z.string().max(200).nullable().optional(),
  })
  .transform((value) => ({
    state: value.state,
    label:
      value.state === "working"
        ? sanitizeChatThreadStatusLabel(value.label)
        : null,
  }));

export const chatThreadAgentStatusSchema = z.object({
  threadId: z.string(),
  agentId: z.string(),
  state: chatThreadAgentStatusStateSchema,
  /** ISO timestamp of this status update. */
  at: z.string().datetime(),
  pendingReplyAt: z.string().datetime().nullable(),
  /** Step label while working; null when idle or unset. */
  label: z.string().nullable(),
});

/** Result of POSTing a one-shot test delivery to the agent's webhook URL. */
export const agentWebhookTestResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  deliveryId: z.string().nullable(),
  /** Real direct chat thread used for the test (and welcome reply). */
  threadId: z.string().nullable().optional(),
  /** Correlates the outbound `agent.webhook.test` payload. */
  testId: z.string().nullable().optional(),
});

export type Agent = z.infer<typeof agentSchema>;
export type AgentsList = z.infer<typeof agentsListSchema>;
export type CreateAgentInput = z.infer<typeof createAgentInputSchema>;
export type UpdateAgentInput = z.infer<typeof updateAgentInputSchema>;
export type ReorderAgentsInput = z.infer<typeof reorderAgentsInputSchema>;
export type ReportAgentIdentityInput = z.infer<
  typeof reportAgentIdentityInputSchema
>;
export type AgentWebhookTestResult = z.infer<
  typeof agentWebhookTestResultSchema
>;
export type ChatThread = z.infer<typeof chatThreadSchema>;
export type ChatThreadScope = z.infer<typeof chatThreadScopeSchema>;
export type ChatThreadMessageSpeakerKind = z.infer<
  typeof chatThreadMessageSpeakerKindSchema
>;
export type ChatThreadMessageSource = z.infer<
  typeof chatThreadMessageSourceSchema
>;
export type ChatThreadMessageRecipientKind = z.infer<
  typeof chatThreadMessageRecipientKindSchema
>;
export type GetOrCreateFirmChatThreadInput = z.infer<
  typeof getOrCreateFirmChatThreadInputSchema
>;
export type UpdateFirmChatThreadInput = z.infer<
  typeof updateFirmChatThreadInputSchema
>;
export type MarkChatThreadMessagesReadInput = z.infer<
  typeof markChatThreadMessagesReadInputSchema
>;
export type CreateFirmChatMessageInput = z.infer<
  typeof createFirmChatMessageInputSchema
>;
export type UnlockRequestStatus = z.infer<typeof unlockRequestStatusSchema>;
export type UnlockRequest = z.infer<typeof unlockRequestSchema>;
export type CreateUnlockRequestInput = z.infer<
  typeof createUnlockRequestInputSchema
>;
export type UnlockRequestResultInput = z.infer<
  typeof unlockRequestResultInputSchema
>;
export type ResolveUnlockRequestsInput = z.infer<
  typeof resolveUnlockRequestsInputSchema
>;
export type UnlockRequestResponse = z.infer<typeof unlockRequestResponseSchema>;
export type CreateUnlockRequestResult = z.infer<
  typeof createUnlockRequestResultSchema
>;
export type UnlockRequestsList = z.infer<typeof unlockRequestsListSchema>;
export type ResolveUnlockRequestsResult = z.infer<
  typeof resolveUnlockRequestsResultSchema
>;
export type ProactiveChatMessageInput = z.infer<
  typeof proactiveChatMessageInputSchema
>;
export type ChatMessageSearchHit = z.infer<typeof chatMessageSearchHitSchema>;
export type ChatResolvedMention = z.infer<typeof chatResolvedMentionSchema>;
export type ChatThreadMessageChoiceStyle = z.infer<
  typeof chatThreadMessageChoiceStyleSchema
>;
export type ChatThreadMessageChoiceOption = z.infer<
  typeof chatThreadMessageChoiceOptionSchema
>;
export type ChatThreadMessageChoices = z.infer<
  typeof chatThreadMessageChoicesSchema
>;
export type ChatThreadMessageChoicesAnswer = z.infer<
  typeof chatThreadMessageChoicesAnswerSchema
>;
export type ChatThreadMessageApprovalKind = z.infer<
  typeof chatThreadMessageApprovalKindSchema
>;
export type ChatThreadMessageApprovalField = z.infer<
  typeof chatThreadMessageApprovalFieldSchema
>;
export type ChatThreadMessageApprovalPaymentProposal = z.infer<
  typeof chatThreadMessageApprovalPaymentProposalSchema
>;
export type ChatThreadMessageApproval = z.infer<
  typeof chatThreadMessageApprovalSchema
>;
export type ChatThreadMessageApprovalDecision = z.infer<
  typeof chatThreadMessageApprovalDecisionSchema
>;
export type ChatThreadMessageApprovalAnswer = z.infer<
  typeof chatThreadMessageApprovalAnswerSchema
>;
export type ChatThreadMessageFormFieldType = z.infer<
  typeof chatThreadMessageFormFieldTypeSchema
>;
export type ChatThreadMessageFormSelectOption = z.infer<
  typeof chatThreadMessageFormSelectOptionSchema
>;
export type ChatThreadMessageFormField = z.infer<
  typeof chatThreadMessageFormFieldSchema
>;
export type ChatThreadMessageForm = z.infer<typeof chatThreadMessageFormSchema>;
export type ChatThreadMessageFormValue = z.infer<
  typeof chatThreadMessageFormValueSchema
>;
export type ChatThreadMessageFormAnswer = z.infer<
  typeof chatThreadMessageFormAnswerSchema
>;
export type ChatThreadMessageEmailDraftRecipientRef = z.infer<
  typeof chatThreadMessageEmailDraftRecipientRefSchema
>;
export type ChatThreadMessageEmailDraftRecipient = z.infer<
  typeof chatThreadMessageEmailDraftRecipientSchema
>;
export type ChatThreadMessageEmailDraftFrom = z.infer<
  typeof chatThreadMessageEmailDraftFromSchema
>;
export type ChatThreadMessageEmailDraftPreview = z.infer<
  typeof chatThreadMessageEmailDraftPreviewSchema
>;
export type ChatThreadMessageEmailDraftAttachment = z.infer<
  typeof chatThreadMessageEmailDraftAttachmentSchema
>;
export type ChatThreadMessageEmailDraft = z.infer<
  typeof chatThreadMessageEmailDraftSchema
>;
export type ChatThreadMessageEmailDraftInput = z.infer<
  typeof chatThreadMessageEmailDraftInputSchema
>;
export type ChatThreadMessageEmailDraftResult = z.infer<
  typeof chatThreadMessageEmailDraftResultSchema
>;
export type AnswerChatThreadMessageEmailDraftEdits = z.infer<
  typeof answerChatThreadMessageEmailDraftEditsSchema
>;
export type AnswerChatThreadMessageEmailDraftInput = z.infer<
  typeof answerChatThreadMessageEmailDraftInputSchema
>;
export type ChatThreadMessageProgressState = z.infer<
  typeof chatThreadMessageProgressStateSchema
>;
export type ChatThreadMessageProgressStepState = z.infer<
  typeof chatThreadMessageProgressStepStateSchema
>;
export type ChatThreadMessageProgressStep = z.infer<
  typeof chatThreadMessageProgressStepSchema
>;
export type ChatThreadMessageProgress = z.infer<
  typeof chatThreadMessageProgressSchema
>;
export type UpdateChatThreadMessageInput = z.infer<
  typeof updateChatThreadMessageInputSchema
>;
export type UpdateChatThreadMessageResult = z.infer<
  typeof updateChatThreadMessageResultSchema
>;
export type ChatThreadAttachmentKind = z.infer<
  typeof chatThreadAttachmentKindSchema
>;
export type ChatThreadAttachment = z.infer<typeof chatThreadAttachmentSchema>;
export type ChatThreadLinkPreview = z.infer<typeof chatThreadLinkPreviewSchema>;
export type ChatThreadMessageReactionActorKind = z.infer<
  typeof chatThreadMessageReactionActorKindSchema
>;
export type ChatThreadMessageReaction = z.infer<
  typeof chatThreadMessageReactionSchema
>;
export type ToggleChatThreadMessageReactionInput = z.infer<
  typeof toggleChatThreadMessageReactionInputSchema
>;
export type ChatThreadMessageReplyPreview = z.infer<
  typeof chatThreadMessageReplyPreviewSchema
>;
export type ChatThreadMessage = z.infer<typeof chatThreadMessageSchema>;
export type UploadChatThreadAttachmentResult = z.infer<
  typeof uploadChatThreadAttachmentResultSchema
>;
export type ChatThreadWithMessages = z.infer<
  typeof chatThreadWithMessagesSchema
>;
export type ChatThreadListItem = z.infer<typeof chatThreadListItemSchema>;
export type ChatThreadsList = z.infer<typeof chatThreadsListSchema>;
export type GetOrCreateChatThreadInput = z.infer<
  typeof getOrCreateChatThreadInputSchema
>;
export type CreateChatThreadMessageInput = z.infer<
  typeof createChatThreadMessageInputSchema
>;
export type CreateChatThreadMessageResult = z.infer<
  typeof createChatThreadMessageResultSchema
>;
export type AnswerChatThreadMessageChoicesInput = z.infer<
  typeof answerChatThreadMessageChoicesInputSchema
>;
export type AnswerChatThreadMessageApprovalInput = z.infer<
  typeof answerChatThreadMessageApprovalInputSchema
>;
export type AnswerChatThreadMessageFormInput = z.infer<
  typeof answerChatThreadMessageFormInputSchema
>;
export type AnswerChatThreadMessageInput = z.infer<
  typeof answerChatThreadMessageInputSchema
>;
export type AnswerChatThreadMessageChoicesResult = z.infer<
  typeof answerChatThreadMessageChoicesResultSchema
>;
export type AnswerChatThreadMessageResult = AnswerChatThreadMessageChoicesResult;
export type DeleteChatThreadMessagesInput = z.infer<
  typeof deleteChatThreadMessagesInputSchema
>;
export type DeleteChatThreadMessagesResult = z.infer<
  typeof deleteChatThreadMessagesResultSchema
>;
export type ChatThreadAgentStatusState = z.infer<
  typeof chatThreadAgentStatusStateSchema
>;
export type UpdateChatThreadAgentStatusInput = z.infer<
  typeof updateChatThreadAgentStatusInputSchema
>;
export type ChatThreadAgentStatus = z.infer<typeof chatThreadAgentStatusSchema>;
