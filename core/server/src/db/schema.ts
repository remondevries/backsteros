import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    clerkId: text("clerk_id").notNull().unique(),
    email: text("email"),
    /** Preferred display name from Clerk (full name / first+last). */
    displayName: text("display_name"),
    role: text("role").notNull().default("owner"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("users_clerk_id_idx").on(table.clerkId)],
);

export const workspaces = pgTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index("workspaces_owner_user_id_idx").on(table.ownerUserId)],
);

export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "workspace_members_workspace_user_pk",
      columns: [table.workspaceId, table.userId],
    }),
    index("workspace_members_user_id_idx").on(table.userId),
  ],
);

export const workspaceSettings = pgTable("workspace_settings", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  settings: jsonb("settings").notNull().default(sql`'{}'::jsonb`),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

/** Integration secrets — not published to PowerSync. */
export const workspaceIntegrationSecrets = pgTable(
  "workspace_integration_secrets",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    cursorApiKey: text("cursor_api_key"),
    moneybirdApiToken: text("moneybird_api_token"),
    moneybirdAdministrationId: text("moneybird_administration_id"),
    agentmailApiKey: text("agentmail_api_key"),
    agentmailInboxId: text("agentmail_inbox_id"),
    agentmailInboxIds: jsonb("agentmail_inbox_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    agentmailInboxContacts: jsonb("agentmail_inbox_contacts")
      .$type<Record<string, string>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    agentmailReplyGreetingTemplate: text("agentmail_reply_greeting_template"),
    agentmailReplyGreetingTemplateEn: text(
      "agentmail_reply_greeting_template_en",
    ),
    agentmailReplyGreetingTemplateNl: text(
      "agentmail_reply_greeting_template_nl",
    ),
    agentmailReplySignOffTemplate: text("agentmail_reply_sign_off_template"),
    agentmailReplySignOffTemplateEn: text("agentmail_reply_sign_off_template_en"),
    agentmailReplySignOffTemplateNl: text("agentmail_reply_sign_off_template_nl"),
    agentmailReplySignOffName: text("agentmail_reply_sign_off_name"),
    agentmailWebhookId: text("agentmail_webhook_id"),
    agentmailWebhookSecret: text("agentmail_webhook_secret"),
    agentmailWebhookUrl: text("agentmail_webhook_url"),
    /** Grok Bot routine URL for email concept drafts (desktop agent prompt). */
    emailGrokWebhookUrl: text("email_grok_webhook_url"),
    /** Bearer/token for the Grok Bot webhook Authorization header. */
    emailGrokWebhookKey: text("email_grok_webhook_key"),
    /** Sander auto-review webhook URL (OS-92). */
    autoReviewWebhookUrl: text("auto_review_webhook_url"),
    /** AES-GCM ciphertext of the webhook secret — never returned. */
    autoReviewWebhookSecretCiphertext: text(
      "auto_review_webhook_secret_ciphertext",
    ),
    autoReviewWebhookEnabled: boolean("auto_review_webhook_enabled")
      .notNull()
      .default(false),
    /**
     * Unused leftover Channel Connect webhook columns. Firm webhooks now own
     * project agent assignment. Kept until a later settings cleanup.
     */
    channelConnectWebhookUrl: text("channel_connect_webhook_url"),
    channelConnectWebhookSecret: text("channel_connect_webhook_secret"),
    mapboxAccessToken: text("mapbox_access_token"),
    /** Brandfetch Brand API key — persist org logos for CardDAV / API. */
    brandfetchApiKey: text("brandfetch_api_key"),
    /** Google PageSpeed Insights API key — website & SEO checks. */
    pagespeedApiKey: text("pagespeed_api_key"),
    /** BinaryCocoa time tracking (Kimai): server origin and personal API token. */
    binarycocoaBaseUrl: text("binarycocoa_base_url"),
    binarycocoaApiToken: text("binarycocoa_api_token"),
    /** Chatwoot (website chat) — agent inbox for Communication → Chat. */
    chatwootBaseUrl: text("chatwoot_base_url"),
    chatwootAccountId: text("chatwoot_account_id"),
    chatwootApiAccessToken: text("chatwoot_api_access_token"),
    chatwootWebhookSecret: text("chatwoot_webhook_secret"),
    githubApiToken: text("github_api_token"),
    /** Stripe publishable / API key (pk_…) — never returned in full; never PowerSync. */
    stripePublishableKey: text("stripe_publishable_key"),
    /** Stripe secret key (sk_…) — never returned in full; never PowerSync. */
    stripeSecretKey: text("stripe_secret_key"),
    transipAccessToken: text("transip_access_token"),
    /** TransIP control-panel login — used with private key to mint JWTs. */
    transipLogin: text("transip_login"),
    /** PEM private key from TransIP API key pair. */
    transipPrivateKey: text("transip_private_key"),
    /** Cached JWT expiry (from token `exp` or mint response). */
    transipAccessTokenExpiresAt: timestamp("transip_access_token_expires_at", {
      withTimezone: true,
    }),
    cloudflareApiToken: text("cloudflare_api_token"),
    /** Zernio (owned-account social provider) API key — never returned in full. */
    zernioApiKey: text("zernio_api_key"),
    /** One Zernio profile per workspace / client. */
    zernioProfileId: text("zernio_profile_id"),
    zernioWebhookId: text("zernio_webhook_id"),
    zernioWebhookSecret: text("zernio_webhook_secret"),
    zernioWebhookUrl: text("zernio_webhook_url"),
    /** Cursor from analytics.synced / GET /v1/analytics/delta. */
    zernioAnalyticsCursor: text("zernio_analytics_cursor"),
    /**
     * bunq (OS-166) — sandbox-only read-only bank connection.
     * API key / signing key / tokens never returned in full; never PowerSync.
     */
    bunqApiKey: text("bunq_api_key"),
    bunqSigningPrivateKeyPem: text("bunq_signing_private_key_pem"),
    bunqInstallationToken: text("bunq_installation_token"),
    bunqServerPublicKeyPem: text("bunq_server_public_key_pem"),
    bunqSessionToken: text("bunq_session_token"),
    bunqSessionExpiresAt: timestamp("bunq_session_expires_at", {
      withTimezone: true,
    }),
    bunqDeviceId: text("bunq_device_id"),
    bunqUserId: text("bunq_user_id"),
    /** Always `sandbox` for this pass; live refused in the client. */
    bunqEnvironment: text("bunq_environment"),
    bunqPermittedIps: jsonb("bunq_permitted_ips")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    bunqLastConnectedAt: timestamp("bunq_last_connected_at", {
      withTimezone: true,
    }),
    /**
     * Kill switch for personal bunq payments (M4). Cloud-authoritative: bunq_*
     * columns never replicate, so a local core cannot flip this off.
     */
    bunqPaymentsPaused: boolean("bunq_payments_paused")
      .notNull()
      .default(false),
    /** Google Calendar OAuth (ADR-037) — never returned in full. */
    googleCalendarClientId: text("google_calendar_client_id"),
    googleCalendarClientSecret: text("google_calendar_client_secret"),
    googleCalendarRefreshToken: text("google_calendar_refresh_token"),
    googleCalendarAccessToken: text("google_calendar_access_token"),
    googleCalendarAccessTokenExpiresAt: timestamp(
      "google_calendar_access_token_expires_at",
      { withTimezone: true },
    ),
    googleCalendarAccountEmail: text("google_calendar_account_email"),
    googleCalendarSelectedCalendarIds: jsonb(
      "google_calendar_selected_calendar_ids",
    )
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Firm agenda dock prefs (order / hidden / colors / names) and event labels per calendar. */
    googleCalendarAgendaPrefs: jsonb("google_calendar_agenda_prefs")
      .$type<{
        dockOrder?: string[];
        dockHidden?: string[];
        dockColors?: Record<string, string>;
        dockNames?: Record<string, string>;
        dockLabels?: Record<string, string>;
      }>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Label (`task_labels.id`) for events without one of their own. */
    googleCalendarEventLabelId: text("google_calendar_event_label_id"),
    googleCalendarLastSyncedAt: timestamp("google_calendar_last_synced_at", {
      withTimezone: true,
    }),
    /** Active Google Calendar push channels ({ calendarId, channelId, … }[]). */
    googleCalendarWatchChannels: jsonb("google_calendar_watch_channels")
      .$type<
        {
          calendarId: string;
          channelId: string;
          resourceId: string;
          expiration: string;
          token: string;
        }[]
      >()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Google Drive OAuth — never returned in full. */
    googleDriveClientId: text("google_drive_client_id"),
    googleDriveClientSecret: text("google_drive_client_secret"),
    googleDriveRefreshToken: text("google_drive_refresh_token"),
    googleDriveAccessToken: text("google_drive_access_token"),
    googleDriveAccessTokenExpiresAt: timestamp(
      "google_drive_access_token_expires_at",
      { withTimezone: true },
    ),
    googleDriveAccountEmail: text("google_drive_account_email"),
    /** Google Search Console OAuth — never returned in full. */
    googleSearchConsoleClientId: text("google_search_console_client_id"),
    googleSearchConsoleClientSecret: text("google_search_console_client_secret"),
    googleSearchConsoleRefreshToken: text("google_search_console_refresh_token"),
    googleSearchConsoleAccessToken: text("google_search_console_access_token"),
    googleSearchConsoleAccessTokenExpiresAt: timestamp(
      "google_search_console_access_token_expires_at",
      { withTimezone: true },
    ),
    googleSearchConsoleAccountEmail: text("google_search_console_account_email"),
    /** Google Analytics OAuth — never returned in full. */
    googleAnalyticsClientId: text("google_analytics_client_id"),
    googleAnalyticsClientSecret: text("google_analytics_client_secret"),
    googleAnalyticsRefreshToken: text("google_analytics_refresh_token"),
    googleAnalyticsAccessToken: text("google_analytics_access_token"),
    googleAnalyticsAccessTokenExpiresAt: timestamp(
      "google_analytics_access_token_expires_at",
      { withTimezone: true },
    ),
    googleAnalyticsAccountEmail: text("google_analytics_account_email"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
);

export const organizations = pgTable(
  "organizations",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    number: integer("number"),
    key: text("key").notNull(),
    name: text("name").notNull(),
    summary: text("summary"),
    phone: text("phone"),
    email: text("email"),
    /** Labeled addresses (`{ label, address }[]`) — general | support | other. */
    emails: jsonb("emails")
      .$type<{ label: "general" | "support" | "other"; address: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Labeled numbers (`{ label, number }[]`) — general | support | other. */
    phones: jsonb("phones")
      .$type<{ label: "general" | "support" | "other"; number: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    website: text("website"),
    address: text("address"),
    city: text("city"),
    postalCode: text("postal_code"),
    country: text("country"),
    /** State / province / region (Mapbox `region`); optional. */
    region: text("region"),
    /** Geocoded from address fields (Mapbox); null until resolved. */
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    /** Company size label (free text). */
    size: text("size"),
    socialAccounts: jsonb("social_accounts")
      .$type<{ platform: string; url: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Chamber of Commerce / KvK (often from Moneybird). */
    chamberOfCommerce: text("chamber_of_commerce"),
    /** VAT / tax number (often from Moneybird). */
    taxNumber: text("tax_number"),
    avatarStorageKey: text("avatar_storage_key"),
    avatarContentType: text("avatar_content_type"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    notes: text("notes"),
    moneybirdContactId: text("moneybird_contact_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("organizations_workspace_id_idx").on(table.workspaceId),
    index("organizations_workspace_key_idx").on(table.workspaceId, table.key),
    index("organizations_workspace_number_idx").on(table.workspaceId, table.number),
    uniqueIndex("organizations_workspace_number_unique")
      .on(table.workspaceId, table.number)
      .where(sql`${table.deletedAt} is null and ${table.number} is not null`),
  ],
);

export const contacts = pgTable(
  "contacts",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    number: integer("number"),
    key: text("key").notNull(),
    name: text("name").notNull(),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull().default(""),
    email: text("email"),
    /** Labeled addresses (`{ label, address }[]`), including primary for its type. */
    emails: jsonb("emails")
      .$type<{ label: "personal" | "work" | "other"; address: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    title: text("title"),
    summary: text("summary"),
    avatarStorageKey: text("avatar_storage_key"),
    avatarContentType: text("avatar_content_type"),
    /** Client-portal avatar — separate from the personal contact photo. */
    portalAvatarStorageKey: text("portal_avatar_storage_key"),
    portalAvatarContentType: text("portal_avatar_content_type"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    phone: text("phone"),
    /** Labeled numbers (`{ label, number }[]`), including primary for its type. */
    phones: jsonb("phones")
      .$type<{ label: "personal" | "work" | "other"; number: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    role: text("role"),
    notes: text("notes"),
    address: text("address"),
    city: text("city"),
    postalCode: text("postal_code"),
    country: text("country"),
    /** State / province / region (Mapbox `region`); optional. */
    region: text("region"),
    /** IANA timezone for this contact (e.g. Europe/Amsterdam). */
    timezone: text("timezone"),
    /** Geocoded from address fields (Mapbox); null until resolved. */
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    socialAccounts: jsonb("social_accounts")
      .$type<{ platform: string; url: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /**
     * Facebook Page-Scoped ID (PSID) from Messenger / Chatwoot Facebook page
     * chats. Not a public Facebook username — used only for channel matching.
     */
    facebookMessengerId: text("facebook_messenger_id"),
    /**
     * Telegram bot chat_id (numeric) from Chatwoot Telegram inbox.
     * Distinct from @username / t.me link in socialAccounts — used for
     * outbound start after the local conversation row is deleted.
     */
    telegramChatId: text("telegram_chat_id"),
    /**
     * Numeric X user id for Chatwoot API inbox / Grok Bot encrypted DM relay.
     * Never an @handle — matching uses this exact identifier only.
     */
    xUserId: text("x_user_id"),
    /** Full calendar date YYYY-MM-DD; year required (yearless deferred). */
    birthday: date("birthday", { mode: "string" }),
    /** Preferred languages (`nl` | `en` | `de` | `es` | `fr` | `pl`). */
    languages: jsonb("languages")
      .$type<Array<"nl" | "en" | "de" | "es" | "fr" | "pl">>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Client portal login username (Clients CRM group contacts). */
    portalUsername: text("portal_username"),
    /** scrypt hash of portal password — never expose in public API responses. */
    portalPasswordHash: text("portal_password_hash"),
    /**
     * Portal ACL / prefs for this contact:
     * `{ languages, enabledProjectIds (null = all), financials, support, canAddTickets, canAddTasks }`.
     */
    portalSettings: jsonb("portal_settings")
      .$type<{
        languages?: Array<"nl" | "en" | "de" | "es" | "fr" | "pl">;
        enabledProjectIds?: string[] | null;
        financials?: boolean;
        support?: boolean;
        canAddTickets?: boolean;
        canAddTasks?: boolean;
      }>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("contacts_workspace_id_idx").on(table.workspaceId),
    index("contacts_workspace_key_idx").on(table.workspaceId, table.key),
    index("contacts_workspace_number_idx").on(table.workspaceId, table.number),
    uniqueIndex("contacts_workspace_number_unique")
      .on(table.workspaceId, table.number)
      .where(sql`${table.deletedAt} is null and ${table.number} is not null`),
    uniqueIndex("contacts_workspace_portal_username_unique")
      .on(table.workspaceId, table.portalUsername)
      .where(sql`${table.deletedAt} is null and ${table.portalUsername} is not null`),
    uniqueIndex("contacts_workspace_facebook_messenger_id_unique")
      .on(table.workspaceId, table.facebookMessengerId)
      .where(
        sql`${table.deletedAt} is null and ${table.facebookMessengerId} is not null`,
      ),
    uniqueIndex("contacts_workspace_telegram_chat_id_unique")
      .on(table.workspaceId, table.telegramChatId)
      .where(
        sql`${table.deletedAt} is null and ${table.telegramChatId} is not null`,
      ),
    uniqueIndex("contacts_workspace_x_user_id_unique")
      .on(table.workspaceId, table.xUserId)
      .where(
        sql`${table.deletedAt} is null and ${table.xUserId} is not null`,
      ),
    index("contacts_organization_id_idx").on(table.organizationId),
    index("contacts_email_idx").on(table.workspaceId, table.email),
    index("contacts_birthday_idx").on(table.workspaceId, table.birthday),
    index("contacts_first_name_idx").on(table.workspaceId, table.firstName),
    index("contacts_last_name_idx").on(table.workspaceId, table.lastName),
  ],
);

/** Directed contact↔contact edges (Spouse, Child, etc.). Inverse shown in UI without duplicating rows. */
export const contactRelationships = pgTable(
  "contact_relationships",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    fromContactId: text("from_contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    toContactId: text("to_contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("contact_relationships_workspace_id_idx").on(table.workspaceId),
    index("contact_relationships_from_contact_id_idx").on(table.fromContactId),
    index("contact_relationships_to_contact_id_idx").on(table.toContactId),
    index("contact_relationships_deleted_at_idx").on(table.deletedAt),
  ],
);

/** Bidirectional contact relationship label pairs (Parent ↔ Child, etc.). */
export const crmRelationshipLabels = pgTable(
  "crm_relationship_labels",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sideALabel: text("side_a_label").notNull(),
    sideASlug: text("side_a_slug").notNull(),
    sideBLabel: text("side_b_label").notNull(),
    sideBSlug: text("side_b_slug").notNull(),
    color: text("color"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("crm_relationship_labels_workspace_id_idx").on(table.workspaceId),
    index("crm_relationship_labels_deleted_at_idx").on(table.deletedAt),
    index("crm_relationship_labels_side_a_slug_idx").on(
      table.workspaceId,
      table.sideASlug,
    ),
    index("crm_relationship_labels_side_b_slug_idx").on(
      table.workspaceId,
      table.sideBSlug,
    ),
  ],
);

/** User-curated CRM groups (contacts and/or organizations). */
export const crmGroups = pgTable(
  "crm_groups",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    color: text("color"),
    icon: text("icon"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("crm_groups_workspace_id_idx").on(table.workspaceId),
    index("crm_groups_deleted_at_idx").on(table.deletedAt),
  ],
);

/** Workspace-wide tags. Tasks, projects, meetings, and time entries store ids in `label_ids`. */
export const taskLabels = pgTable(
  "task_labels",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    /** Preset or custom hex shown as the label’s color dot. Groups ignore this. */
    color: text("color"),
    /**
     * Legacy container flag. New labels are always `false`; nesting uses
     * `parent_id` only (labels and sublabels). Kept for sync compatibility.
     */
    isGroup: boolean("is_group").notNull().default(false),
    /** Parent label. Nesting has no depth limit. */
    parentId: text("parent_id"),
    /** Activity in the outside time tracker for work with this label. */
    timeSyncActivityId: text("time_sync_activity_id"),
    /** Last time this label was newly attached to a task. */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("task_labels_workspace_id_idx").on(table.workspaceId),
    index("task_labels_deleted_at_idx").on(table.deletedAt),
    index("task_labels_parent_id_idx").on(table.parentId),
    foreignKey({
      columns: [table.parentId],
      foreignColumns: [table.id],
      name: "task_labels_parent_id_fk",
    }).onDelete("set null"),
  ],
);

export const crmGroupMembers = pgTable(
  "crm_group_members",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => crmGroups.id, { onDelete: "cascade" }),
    /** contact | organization */
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("crm_group_members_workspace_id_idx").on(table.workspaceId),
    index("crm_group_members_group_id_idx").on(table.groupId),
    index("crm_group_members_subject_idx").on(
      table.workspaceId,
      table.subjectType,
      table.subjectId,
    ),
    index("crm_group_members_deleted_at_idx").on(table.deletedAt),
  ],
);

export const areas = pgTable(
  "areas",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Top-level PARA bucket: personal | business | clients. */
    parent: text("parent"),
    icon: text("icon"),
    color: text("color"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("areas_workspace_id_idx").on(table.workspaceId),
    index("areas_workspace_parent_idx").on(table.workspaceId, table.parent),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    /**
     * AES-GCM ciphertext of the raw secret (BACKSTEROS_SECRET_ENCRYPTION_KEY).
     * Null for legacy keys created before recoverable secrets. Auth still uses
     * keyHash only; this column is for owner reveal/copy.
     */
    secretCiphertext: text("secret_ciphertext"),
    scopes: text("scopes").array().notNull(),
    contactId: text("contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    /** Project an Applications key belongs to. A label: auth never reads it. */
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    /** When set, auth rejects the key at/after this instant. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    /**
     * Last successful auth on this core. Updated without bumping `updated_at`
     * so usage does not thrash peer replication.
     */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    /** Client address from the last successful auth (forwarded IP or socket). */
    lastUsedAddress: text("last_used_address"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("api_keys_prefix_idx").on(table.prefix),
    index("api_keys_workspace_id_idx").on(table.workspaceId),
    index("api_keys_user_id_idx").on(table.userId),
    index("api_keys_contact_id_idx").on(table.contactId),
    index("api_keys_project_id_idx").on(table.projectId),
    index("api_keys_updated_at_id_idx").on(table.updatedAt, table.id),
  ],
);

/**
 * Agent-registered outbound webhooks for chat/email messages (OS-146).
 * Secret plaintext is returned once on create; only ciphertext is stored.
 */
export const agentMessageWebhooks = pgTable(
  "agent_message_webhooks",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    apiKeyId: text("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    url: text("url").notNull(),
    secretCiphertext: text("secret_ciphertext").notNull(),
    events: text("events").array().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    index("agent_message_webhooks_workspace_idx").on(table.workspaceId),
    index("agent_message_webhooks_api_key_idx").on(table.apiKeyId),
  ],
);

/**
 * Staff-facing audit trail for API key create / revoke / rotate.
 * Twinned between cores (insert-only, idempotent by id) so history is searchable
 * from either side (OS-139).
 */
export const apiKeyAuditLogs = pgTable(
  "api_key_audit_logs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    apiKeyId: text("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    /** Denormalized so the row stays readable after revoke/delete. */
    apiKeyName: text("api_key_name").notNull(),
    /** created | revoked | rotated | expiry_updated */
    action: text("action").notNull(),
    actorUserId: text("actor_user_id"),
    actorKind: text("actor_kind"),
    actorApiKeyId: text("actor_api_key_id"),
    address: text("address"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("api_key_audit_logs_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
    index("api_key_audit_logs_api_key_id_idx").on(table.apiKeyId),
  ],
);

/**
 * Append-only audit of TransIP transfer-code reveals (OS-194).
 * Never stores the auth code itself. Core-local only — not replicated / PowerSync.
 */
export const transipAuthCodeRevealLogs = pgTable(
  "transip_auth_code_reveal_logs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    domainName: text("domain_name").notNull(),
    actorKind: text("actor_kind").notNull(),
    actorUserId: text("actor_user_id"),
    actorApiKeyId: text("actor_api_key_id"),
    actorApiKeyName: text("actor_api_key_name"),
    actorContactId: text("actor_contact_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("transip_auth_code_reveal_logs_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
    index("transip_auth_code_reveal_logs_domain_idx").on(
      table.workspaceId,
      table.domainName,
    ),
  ],
);

/**
 * Per-request usage for API keys on this core only (not replicated).
 * High volume — application code caps rows per workspace.
 */
export const apiKeyRequestLogs = pgTable(
  "api_key_request_logs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    apiKeyId: text("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    apiKeyName: text("api_key_name").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    status: integer("status").notNull(),
    address: text("address"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("api_key_request_logs_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
    index("api_key_request_logs_api_key_id_idx").on(table.apiKeyId),
  ],
);

/**
 * Idempotency-Key response cache (24h TTL). Not replicated — each core owns
 * its own create retries. Opportunistic prune on write.
 */
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    scope: text("scope").notNull(),
    key: text("key").notNull(),
    status: integer("status").notNull(),
    body: jsonb("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.key] }),
    index("idempotency_keys_expires_at_idx").on(table.expiresAt),
  ],
);

/**
 * Per-table cursors for local-core ↔ cloud-core replication.
 * Pull and push watermarks are independent so advancing the peer tip on pull
 * cannot skip local rows that still need to be pushed (Linear-shaped: no shared
 * bidirectional clock).
 * Legacy `updated_at` / `row_id` columns remain for older rows; new code uses
 * pull_* / push_* exclusively.
 */
export const coreReplicationCursors = pgTable("core_replication_cursors", {
  tableName: text("table_name").primaryKey(),
  /** @deprecated Prefer pullUpdatedAt / pushUpdatedAt. */
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  /** @deprecated Prefer pullRowId / pushRowId. */
  rowId: text("row_id").notNull().default(""),
  pullUpdatedAt: timestamp("pull_updated_at", { withTimezone: true }),
  pullRowId: text("pull_row_id").notNull().default(""),
  pushUpdatedAt: timestamp("push_updated_at", { withTimezone: true }),
  pushRowId: text("push_row_id").notNull().default(""),
});

/**
 * Rows that failed twin apply (unique/FK/cast) after intentional LWW skips.
 * Cursor still advances so one bad row cannot stall the page; retries use
 * exponential backoff and stop after max attempts (OS-62).
 */
export const replicationDeadLetters = pgTable(
  "replication_dead_letters",
  {
    id: text("id").primaryKey(),
    tableName: text("table_name").notNull(),
    rowId: text("row_id").notNull(),
    /** `pull` = local apply of peer changes; `push` = apply of peer-pushed rows. */
    direction: text("direction").notNull(),
    errorCode: text("error_code"),
    errorMessage: text("error_message").notNull(),
    /** Full replication row payload for retry apply. */
    rowPayload: jsonb("row_payload").$type<Record<string, unknown>>().notNull(),
    attempts: integer("attempts").notNull().default(1),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("replication_dead_letters_open_uidx")
      .on(table.tableName, table.rowId, table.direction)
      .where(sql`${table.resolvedAt} is null`),
    index("replication_dead_letters_retry_idx").on(
      table.resolvedAt,
      table.nextRetryAt,
    ),
  ],
);

/**
 * Last hourly reconcile fingerprint mismatch per replicated table (OS-62).
 * Cleared when fingerprints match again.
 */
export const replicationReconcileMismatches = pgTable(
  "replication_reconcile_mismatches",
  {
    tableName: text("table_name").primaryKey(),
    localCount: integer("local_count").notNull(),
    peerCount: integer("peer_count").notNull(),
    localFingerprint: text("local_fingerprint").notNull(),
    peerFingerprint: text("peer_fingerprint").notNull(),
    missingLocally: integer("missing_locally").notNull().default(0),
    missingOnPeer: integer("missing_on_peer").notNull().default(0),
    checkedAt: timestamp("checked_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
);

/**
 * Per-workspace watermark for peer sync_events delta pull (Linear-shaped).
 * Replica advances `after_cursor` only after applying peer events in order.
 * Does not invent a second LWW path — peer `sync_events.cursor` is authority.
 *
 * `peer_after_cursor` (OS-162): on the feed-serving core (cloud leader), the
 * highest `after` a consumer has reported — events at or below this cursor
 * are processed and eligible for retention prune.
 */
export const coreSyncEventReplicationState = pgTable(
  "core_sync_event_replication_state",
  {
    workspaceId: text("workspace_id").primaryKey(),
    afterCursor: integer("after_cursor").notNull().default(0),
    peerAfterCursor: integer("peer_after_cursor").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
);

export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    summary: text("summary"),
    description: text("description"),
    organizationId: text("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    areaId: text("area_id").references(() => areas.id, { onDelete: "set null" }),
    area: text("area"),
    startDate: timestamp("start_date", { withTimezone: true }),
    dueDate: timestamp("due_date", { withTimezone: true }),
    icon: text("icon"),
    color: text("color"),
    type: text("type").notNull().default("general"),
    /** Registrar/hosting provider for Domains (e.g. `transip`). */
    provider: text("provider"),
    /** Email provider category when `type = email` (e.g. `proton`). */
    category: text("category"),
    /** `owner/repo` when linked; only meaningful for `type = codebase`. */
    githubRepository: text("github_repository"),
    /** Cloudflare zone id when linked; used for Domains DNS management. */
    cloudflareZoneId: text("cloudflare_zone_id"),
    /**
     * Penpot (BacksterDESIGN) project UUID when linked.
     * See docs/19-penpot-integration.md — BacksterOS project ↔ Penpot project.
     */
    penpotProjectId: text("penpot_project_id"),
    /**
     * Absolute path on this machine for agent/PTY cwd and local execution.
     * Canonical; for codebase defaults to `{vault}/Codebase`.
     */
    localPath: text("local_path"),
    /**
     * Absolute path on the development host when distinct from {@link localPath}.
     * Canonical remote/dev checkout path.
     */
    developmentPath: text("development_path"),
    /**
     * Absolute path on the production host (deploy / agent execution cwd).
     * Canonical; mirrored onto {@link production}.path.
     */
    productionPath: text("production_path"),
    /**
     * @deprecated Prefer {@link localPath}. Dual-written as a compat mirror.
     */
    localWorkingDirectory: text("local_working_directory"),
    /**
     * @deprecated Prefer {@link developmentPath} (or {@link localPath} when local).
     * Dual-written as a compat mirror.
     */
    developmentLocation: text("development_location"),
    /**
     * @deprecated Prefer {@link productionPath}. Dual-written as a compat mirror.
     */
    productionLocation: text("production_location"),
    /**
     * Codebase Development metadata: `{ kind: local|server, path, host? }`.
     * `.path` mirrors {@link localPath} or {@link developmentPath} by kind.
     */
    development: jsonb("development").$type<{
      kind: "local" | "server";
      path: string;
      host?: string | null;
    } | null>(),
    /**
     * Codebase Production deploy target metadata:
     * `{ server?, url?, deployMethod?, branch?, path? }`.
     * `.path` mirrors {@link productionPath}.
     */
    production: jsonb("production").$type<{
      server?: string | null;
      url?: string | null;
      deployMethod?: string | null;
      branch?: string | null;
      path?: string | null;
    } | null>(),
    /** @deprecated Folded into local_working_directory; kept for sync compat. */
    localLocation: text("local_location"),
    /** Legacy: `pending` | `ready` | `failed` — core no longer auto-clones. */
    developmentSetupStatus: text("development_setup_status"),
    /** Legacy sanitized setup error (no secrets). */
    developmentSetupError: text("development_setup_error"),
    developmentSetupUpdatedAt: timestamp("development_setup_updated_at", {
      withTimezone: true,
    }),
    /** `simple` | `advanced` — codebase status probes (portal / Prometheus). */
    healthCheckMode: text("health_check_mode"),
    /** `wordpress` | `nextjs` | `astro` | `ios` | `android` — codebase projects only. */
    platform: text("platform"),
    /** `file_storage` — it_service projects only. */
    service: text("service"),
    /** Hostname for simple probes (no scheme), e.g. quarrymill.com. */
    healthCheckDomain: text("health_check_domain"),
    /** Billable hourly rate in euro cents. */
    hourlyRateCents: bigint("hourly_rate_cents", { mode: "number" }),
    /** Time tracker this project syncs to (`binarycocoa`); null means none. */
    timeSyncProvider: text("time_sync_provider"),
    timeSyncProjectId: text("time_sync_project_id"),
    /** When the project was linked; older entries are never sent. */
    timeSyncSince: timestamp("time_sync_since", { withTimezone: true }),
    /**
     * Budget rows: `{ period: monthly|weekly|quarterly, amountCents }[]`.
     */
    budgets: jsonb("budgets")
      .$type<{ period: "monthly" | "weekly" | "quarterly"; amountCents: number }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Workspace task label ids (`task_labels.id`). Same catalog as tasks. */
    labelIds: jsonb("label_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text("status").notNull().default("backlog"),
    priority: integer("priority").notNull().default(0),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("projects_workspace_key_unique")
      .on(table.workspaceId, table.key)
      .where(sql`${table.deletedAt} is null`),
    index("projects_workspace_id_idx").on(table.workspaceId),
    index("projects_organization_id_idx").on(table.organizationId),
    index("projects_area_id_idx").on(table.areaId),
    index("projects_type_idx").on(table.type),
    index("projects_provider_idx").on(table.provider),
    index("projects_category_idx").on(table.category),
    index("projects_cloudflare_zone_id_idx").on(table.cloudflareZoneId),
    index("projects_penpot_project_id_idx").on(table.penpotProjectId),
    index("projects_deleted_at_idx").on(table.deletedAt),
  ],
);

/**
 * File Storage projects (`type = it_service`, `service = file_storage`): the
 * R2 bucket and public hostname set up from Firm. REST-only (not synced to
 * PowerSync); lives on the core Firm talks to.
 */
export const projectStorage = pgTable(
  "project_storage",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Storage backend; only `r2` today. */
    provider: text("provider").notNull().default("r2"),
    accountId: text("account_id").notNull(),
    bucket: text("bucket").notNull(),
    /** R2 location hint used at creation (e.g. `weur`), when known. */
    location: text("location"),
    /**
     * `cloudflare`: `hostname` is the bucket's R2 custom domain.
     * `proxy`: `hostname` is a custom domain with DNS elsewhere, pointed at the
     * production server, which forwards to `originHostname` (the R2 custom domain).
     */
    mode: text("mode").notNull().default("cloudflare"),
    /** Public hostname clients use. */
    hostname: text("hostname").notNull(),
    /** Proxy mode: the R2 custom domain on `zoneName` the server forwards to. */
    originHostname: text("origin_hostname"),
    /** Zone holding the R2 custom domain (`hostname`, or `originHostname` in proxy mode). */
    zoneId: text("zone_id").notNull(),
    zoneName: text("zone_name").notNull(),
    /** Optional client quota in bytes, for the usage meter. */
    quotaBytes: bigint("quota_bytes", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("project_storage_workspace_id_idx").on(table.workspaceId)],
);

/**
 * Codebase projects: Plausible Stats API connection for visitor analytics.
 * REST-only (not synced to PowerSync). The API key is never returned.
 */
export const projectPlausible = pgTable(
  "project_plausible",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Plausible origin, e.g. `https://analytics.lemo-design.com`. Null = default. */
    apiUrl: text("api_url"),
    /** Plausible site id. Null = the project's health-check domain. */
    siteId: text("site_id"),
    /** Stats API key. Never returned to clients. */
    apiKey: text("api_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("project_plausible_workspace_id_idx").on(table.workspaceId)],
);

/**
 * Codebase projects: Google Analytics property for visitor analytics.
 * REST-only (not synced to PowerSync). Tokens stay on the workspace connection.
 */
export const projectGoogleAnalytics = pgTable(
  "project_google_analytics",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** GA4 property resource name, e.g. `properties/123456`. */
    property: text("property").notNull(),
    displayName: text("display_name"),
    accountDisplayName: text("account_display_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("project_google_analytics_workspace_id_idx").on(table.workspaceId),
  ],
);

/**
 * Codebase projects: Google Search Console property for search performance.
 * REST-only (not synced to PowerSync). Tokens stay on the workspace connection.
 */
export const projectSearchConsole = pgTable(
  "project_search_console",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Search Console property, e.g. `sc-domain:example.com`. */
    siteUrl: text("site_url").notNull(),
    permissionLevel: text("permission_level"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("project_search_console_workspace_id_idx").on(table.workspaceId),
  ],
);

/**
 * Codebase projects: page to check at Google PageSpeed.
 * REST-only (not synced to PowerSync).
 */
export const projectPagespeed = pgTable(
  "project_pagespeed",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Null = home page of the health-check domain. Cleared, not deleted, so the other core follows. */
    url: text("url"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("project_pagespeed_workspace_id_idx").on(table.workspaceId)],
);

/**
 * Codebase projects: Google PageSpeed scores (0–100), one row per device per
 * day. Core-local: a derived result, not synced and not twinned between cores.
 */
export const projectPagespeedChecks = pgTable(
  "project_pagespeed_checks",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** `mobile` or `desktop`. */
    device: text("device").notNull(),
    /** UTC day of the check. */
    day: date("day").notNull(),
    /** Page that was checked, e.g. `https://example.com/`. */
    url: text("url").notNull(),
    performance: integer("performance"),
    accessibility: integer("accessibility"),
    bestPractices: integer("best_practices"),
    seo: integer("seo"),
    /** Agentic Browsing: checks passed, of those that apply to the page. */
    agenticPassed: integer("agentic_passed"),
    agenticTotal: integer("agentic_total"),
    /** Checks the page failed, most important first. */
    issues: jsonb("issues").$type<
      Array<{
        id: string;
        category: "performance" | "accessibility" | "bestPractices" | "seo" | "agenticBrowsing";
        title: string;
        severity: "high" | "medium";
        value: string | null;
        explanation: string;
        helpUrl: string | null;
        where: string[];
      }>
    >(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.device, table.day] }),
    index("project_pagespeed_checks_workspace_id_idx").on(table.workspaceId),
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    contactId: text("contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    assigneeId: text("assignee_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    /** Contacts this task is about / for (CRM Related; not the assignee). */
    relatedContactIds: jsonb("related_contact_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Organizations this task is about / for (CRM Related; same UI field as contacts). */
    relatedOrganizationIds: jsonb("related_organization_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Email thread ids (`email_threads.id`) related on the task rail. */
    linkedEmailIds: jsonb("linked_email_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Workspace task label ids (`task_labels.id`). Rename does not rewrite tasks. */
    labelIds: jsonb("label_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    status: text("status").notNull().default("ready_to_start"),
    priority: integer("priority").notNull().default(0),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    dueDate: timestamp("due_date", { withTimezone: true }),
    /** Optional end of a timed calendar block; null = all-day due date. */
    dueEndDate: timestamp("due_end_date", { withTimezone: true }),
    /**
     * When to chase an external blocker (`waiting` status). Same storage as
     * {@link dueDate}.
     */
    followUpDate: timestamp("follow_up_date", { withTimezone: true }),
    triagedAt: timestamp("triaged_at", { withTimezone: true }),
    inbox: boolean("inbox").notNull().default(false),
    /**
     * Portal / client support ticket. Same task workflow as normal work;
     * Communication UI and portal Support filter on this flag.
     * (Email stays on `email_threads` — task-shaped metadata + mail extras.)
     */
    support: boolean("support").notNull().default(false),
    /**
     * Notification-style task. Same workflow as normal work (triage → …),
     * but UI can filter and present these differently from project/support work.
     */
    notification: boolean("notification").notNull().default(false),
    links: jsonb("links")
      .$type<{ id: string; url: string; createdAt: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /**
     * Linked BacksterDESIGN (Penpot) file / page / board ids (docs/19 §7).
     * Optional; also mirrored from design URLs in `links` when pasted.
     */
    penpotFileId: text("penpot_file_id"),
    penpotPageId: text("penpot_page_id"),
    /** Board / frame / shape id (Penpot `board-id` query when present). */
    penpotObjectId: text("penpot_object_id"),
    /** Cursor Agent chat id (`agent --resume <id>`); one active session per task. */
    agentChatId: text("agent_chat_id"),
    /**
     * Optional override of the project's default execution location (OS-106).
     * `development` | `production` | `local`. Frozen once the coding thread starts.
     */
    executionLocation: text("execution_location"),
    /** Set when the execution location is frozen (thread started). */
    executionLocationLockedAt: timestamp("execution_location_locked_at", {
      withTimezone: true,
    }),
    /**
     * Agents-API “working on this” marker (OS-96). Contact of the agent persona
     * (e.g. Ralph). Orthogonal to `agentChatId` (coding session) and to
     * ephemeral `task_agent_presence` heartbeats.
     */
    agentWorkingContactId: text("agent_working_contact_id").references(
      () => contacts.id,
      { onDelete: "set null" },
    ),
    agentWorkingStartedAt: timestamp("agent_working_started_at", {
      withTimezone: true,
    }),
    /** Optional chat link / label shown with the working badge. */
    agentWorkingLabel: text("agent_working_label"),
    /** `working` (default) or `reviewing` while status is in_review (OS-96). */
    agentWorkingKind: text("agent_working_kind"),
    /**
     * GitHub commit SHAs linked as this task’s change records (desktop Diff view).
     * Full or abbreviated SHAs as returned by the project’s GitHub API.
     */
    linkedCommitShas: jsonb("linked_commit_shas")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /**
     * When true, moving this task to `in_review` enqueues an auto-review
     * webhook to Sander (OS-92). Default off.
     */
    automateCompletion: boolean("automate_completion").notNull().default(false),
    /** Latest auto-review delivery: pending | delivered | failed. */
    autoReviewDeliveryStatus: text("auto_review_delivery_status"),
    /** Habit definition this daily instance belongs to, if any. */
    habitId: text("habit_id").references(() => habits.id, {
      onDelete: "set null",
    }),
    legacySource: text("legacy_source"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    /** Set when created via API key or agent actor — inbox Agents subgroup. */
    agentCreatedAt: timestamp("agent_created_at", { withTimezone: true }),
    /** User sign-off removes the task from the Agents inbox subgroup. */
    agentInboxApprovedAt: timestamp("agent_inbox_approved_at", {
      withTimezone: true,
    }),
    /** Manual / timer tracked duration (whole minutes; legacy). */
    trackedMinutes: integer("tracked_minutes"),
    /** Manual / timer tracked duration (whole seconds). */
    trackedDurationSeconds: integer("tracked_duration_seconds"),
    /** Inbox “Updated” flag — external/agent edits while status qualifies. */
    inboxUpdatedAt: timestamp("inbox_updated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("tasks_project_id_idx").on(table.projectId),
    index("tasks_workspace_id_idx").on(table.workspaceId),
    index("tasks_contact_id_idx").on(table.contactId),
    index("tasks_assignee_id_idx").on(table.assigneeId),
    index("tasks_workspace_due_date_idx").on(table.workspaceId, table.dueDate),
    index("tasks_workspace_follow_up_date_idx").on(
      table.workspaceId,
      table.followUpDate,
    ),
    index("tasks_status_idx").on(table.status),
    index("tasks_workspace_support_idx")
      .on(table.workspaceId, table.support)
      .where(sql`${table.support} = true and ${table.deletedAt} is null`),
    index("tasks_workspace_notification_idx")
      .on(table.workspaceId, table.notification)
      .where(sql`${table.notification} = true and ${table.deletedAt} is null`),
    index("tasks_habit_id_idx").on(table.habitId),
    index("tasks_penpot_file_id_idx").on(table.penpotFileId),
    /** Containment filters (`@>`) for CRM related contacts (OS-162). */
    index("tasks_related_contact_ids_gin_idx").using(
      "gin",
      table.relatedContactIds.op("jsonb_path_ops"),
    ),
    index("tasks_related_organization_ids_gin_idx").using(
      "gin",
      table.relatedOrganizationIds.op("jsonb_path_ops"),
    ),
    index("tasks_linked_email_ids_gin_idx").using(
      "gin",
      table.linkedEmailIds.op("jsonb_path_ops"),
    ),
    uniqueIndex("tasks_habit_due_unique")
      .on(table.habitId, table.dueDate)
      .where(
        sql`${table.habitId} is not null and ${table.deletedAt} is null and ${table.dueDate} is not null`,
      ),
    index("tasks_deleted_at_idx").on(table.deletedAt),
    uniqueIndex("tasks_workspace_scope_number_unique").on(
      table.workspaceId,
      sql`coalesce('project:' || ${table.projectId}, 'contact:' || ${table.contactId}, '__inbox__')`,
      table.number,
    ).where(sql`${table.legacySource} is null`),
    index("tasks_workspace_scope_number_idx").on(
      table.workspaceId,
      sql`coalesce('project:' || ${table.projectId}, 'contact:' || ${table.contactId}, '__inbox__')`,
      table.number,
    ),
  ],
);

/** Habit definitions that spawn daily Health-project tasks. */
export const habits = pgTable(
  "habits",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    icon: text("icon"),
    /** Optional plain-text description (same idea as task.description). */
    description: text("description"),
    /** Project habit day tasks are filed under (defaults to Health). */
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    cadence: text("cadence").notNull().default("daily"),
    cadenceAnchorYmd: text("cadence_anchor_ymd").notNull(),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("habits_workspace_id_idx").on(table.workspaceId),
    index("habits_project_id_idx").on(table.projectId),
    index("habits_deleted_at_idx").on(table.deletedAt),
  ],
);

export type MeetingWorkingHours = {
  weekdays: number[];
  start: string;
  end: string;
};

/** Public booking / calendar availability settings (one row per workspace). */
export const meetingSchedulingSettings = pgTable(
  "meeting_scheduling_settings",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    label: text("label").notNull().default("Book a meeting"),
    timezone: text("timezone").notNull().default("Europe/Amsterdam"),
    workingHours: jsonb("working_hours")
      .$type<MeetingWorkingHours>()
      .notNull()
      .default(
        sql`'{"weekdays":[1,2,3,4,5],"start":"09:00","end":"17:00"}'::jsonb`,
      ),
    weekdayHours: jsonb("weekday_hours").notNull(),
    durationsMinutes: jsonb("durations_minutes")
      .$type<number[]>()
      .notNull()
      .default(sql`'[30,60]'::jsonb`),
    minNoticeMinutes: integer("min_notice_minutes").notNull().default(120),
    bufferMinutes: integer("buffer_minutes").notNull().default(15),
    horizonDays: integer("horizon_days").notNull().default(28),
    defaultProjectId: text("default_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    defaultOrganizationId: text("default_organization_id").references(
      () => organizations.id,
      { onDelete: "set null" },
    ),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("meeting_scheduling_settings_workspace_id_uidx").on(
      table.workspaceId,
    ),
  ],
);

export type DbMeetingSchedulingSettings =
  typeof meetingSchedulingSettings.$inferSelect;

/** Calendar meetings (workspace-scoped, M-1 display ids). */
export const meetings = pgTable(
  "meetings",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    number: integer("number"),
    title: text("title").notNull(),
    summary: text("summary"),
    notes: text("notes"),
    transcription: text("transcription"),
    /** Linked recording (YouTube URL, etc.). */
    recordingUrl: text("recording_url"),
    status: text("status").notNull().default("ready_to_start"),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    organizationId: text("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    attendeeContactIds: jsonb("attendee_contact_ids")
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Per-attendee portal invite/reminder send timestamps (server-written). */
    attendeePortalEmails: jsonb("attendee_portal_emails")
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Workspace task label ids (`task_labels.id`). */
    labelIds: jsonb("label_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    startAt: timestamp("start_at", { withTimezone: true }),
    endAt: timestamp("end_at", { withTimezone: true }),
    /** video_call | in_person | phone_call */
    format: text("format").notNull().default("video_call"),
    /** Free-text place snapshot (optional; prefer locationOrganizationId). */
    location: text("location"),
    /** Venue organization for in-person meetings (independent of organizationId). */
    locationOrganizationId: text("location_organization_id").references(
      () => organizations.id,
      { onDelete: "set null" },
    ),
    /** Manual / timer tracked duration (whole minutes; legacy). */
    trackedMinutes: integer("tracked_minutes"),
    /** Manual / timer tracked duration (whole seconds). */
    trackedDurationSeconds: integer("tracked_duration_seconds"),
    /**
     * Optional link to a Google (etc.) agenda block — ADR-037.
     * Schedule (title/start/end/location) is owned by the external event and
     * denormalized here on sync/ensure. This meeting holds Backster enrichment
     * (notes / project / attendees) and is created lazily on first enrich.
     */
    externalCalendarEventId: text("external_calendar_event_id").references(
      () => externalCalendarEvents.id,
      { onDelete: "set null" },
    ),
    inboxUpdatedAt: timestamp("inbox_updated_at", { withTimezone: true }),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("meetings_workspace_id_idx").on(table.workspaceId),
    index("meetings_workspace_number_idx").on(table.workspaceId, table.number),
    index("meetings_workspace_start_at_idx").on(table.workspaceId, table.startAt),
    // Uniqueness for live rows is the partial index in
    // 0146_meeting_external_calendar_link.sql (allows soft-deleted reuse).
    index("meetings_external_calendar_event_id_idx").on(
      table.externalCalendarEventId,
    ),
  ],
);

/**
 * Read-only remote calendar events (Google Calendar first — ADR-037).
 * Not first-class meetings; agenda display only.
 */
export const externalCalendarEvents = pgTable(
  "external_calendar_events",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** google_calendar | caldav | ics (v1: google_calendar only). */
    provider: text("provider").notNull(),
    calendarId: text("calendar_id").notNull(),
    externalId: text("external_id").notNull(),
    icalUid: text("ical_uid"),
    title: text("title").notNull(),
    description: text("description"),
    location: text("location"),
    status: text("status"),
    htmlLink: text("html_link"),
    startAt: timestamp("start_at", { withTimezone: true }),
    endAt: timestamp("end_at", { withTimezone: true }),
    allDay: boolean("all_day").notNull().default(false),
    /** All-day exclusive end may use YYYY-MM-DD. */
    startDate: text("start_date"),
    endDate: text("end_date"),
    etag: text("etag"),
    raw: jsonb("raw"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("external_calendar_events_workspace_id_idx").on(table.workspaceId),
    index("external_calendar_events_workspace_start_at_idx").on(
      table.workspaceId,
      table.startAt,
    ),
    uniqueIndex("external_calendar_events_workspace_provider_cal_ext_uidx").on(
      table.workspaceId,
      table.provider,
      table.calendarId,
      table.externalId,
    ),
  ],
);

/**
 * Unified CRM activity feed items (notes + meeting pointers).
 * Note bodies are capped (Tier A); meeting rows are projections onto meetings.
 */
export const crmActivities = pgTable(
  "crm_activities",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** contact | organization */
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    /** note | meeting */
    kind: text("kind").notNull(),
    body: text("body"),
    bodyPreview: text("body_preview"),
    meetingId: text("meeting_id").references(() => meetings.id, {
      onDelete: "set null",
    }),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("crm_activities_workspace_id_idx").on(table.workspaceId),
    index("crm_activities_subject_idx").on(
      table.workspaceId,
      table.subjectType,
      table.subjectId,
    ),
    index("crm_activities_occurred_at_idx").on(table.occurredAt),
    index("crm_activities_meeting_id_idx").on(table.meetingId),
    index("crm_activities_deleted_at_idx").on(table.deletedAt),
  ],
);

/** Portal client login and project view events (staff-facing contact Logs tab). */
export const contactPortalLogs = pgTable(
  "contact_portal_logs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    /** login | project_view */
    kind: text("kind").notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("contact_portal_logs_contact_occurred_idx").on(
      table.workspaceId,
      table.contactId,
      table.occurredAt,
    ),
  ],
);

/** Human (and later agent) comments on a task — Multica/Linear-style activity. */
export const taskComments = pgTable(
  "task_comments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    /** When set, this row is a reply to another comment on the same task. */
    parentCommentId: text("parent_comment_id"),
    authorUserId: text("author_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    authorContactId: text("author_contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    /** Denormalized for display without joining users. */
    authorEmail: text("author_email"),
    body: text("body").notNull(),
    /**
     * Portal visibility (OS-187). `client_visible` appears in the client portal;
     * `internal` is staff/agents only. Writes never send mail or notify the client.
     */
    visibility: text("visibility").notNull().default("client_visible"),
    /** Who wrote this entry: client contact vs Remon/team (OS-187). */
    authorSide: text("author_side"),
    /** AgentMail message id — unique per workspace+task when set (email timeline). */
    emailMessageId: text("email_message_id"),
    /** inbound | outbound when sourced from email. */
    emailDirection: text("email_direction"),
    /** Raw From header / sender string for email timeline entries. */
    emailSender: text("email_sender"),
    /**
     * Timeline instant (email sent/received time for sync/import; otherwise
     * matches createdAt).
     */
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Set when this row was backfilled from historical mail. */
    importedAt: timestamp("imported_at", { withTimezone: true }),
    importedByContactId: text("imported_by_contact_id").references(
      () => contacts.id,
      { onDelete: "set null" },
    ),
    /** user | agent — who triggered the import. */
    importedByActor: text("imported_by_actor"),
    /** When set on a root comment, the thread is resolved. */
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("task_comments_task_id_idx").on(table.taskId),
    index("task_comments_workspace_id_idx").on(table.workspaceId),
    index("task_comments_created_at_idx").on(table.createdAt),
    index("task_comments_occurred_at_idx").on(table.occurredAt),
    index("task_comments_deleted_at_idx").on(table.deletedAt),
    index("task_comments_parent_comment_id_idx").on(table.parentCommentId),
    index("task_comments_resolved_at_idx").on(table.resolvedAt),
    index("task_comments_author_contact_id_idx").on(table.authorContactId),
    index("task_comments_visibility_idx").on(table.visibility),
    uniqueIndex("task_comments_workspace_task_email_message_uidx")
      .on(table.workspaceId, table.taskId, table.emailMessageId)
      .where(sql`${table.emailMessageId} is not null`),
    foreignKey({
      columns: [table.parentCommentId],
      foreignColumns: [table.id],
      name: "task_comments_parent_comment_id_fk",
    }).onDelete("cascade"),
  ],
);

/**
 * Unified task activity stream (system events + comments).
 * Filter via GET /api/v1/activities (?taskId | ?projectId | ?types=…).
 * Legacy aliases: GET /api/v1/tasks/:id/activities and /comments.
 */
export const taskActivities = pgTable(
  "task_activities",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    /**
     * System: created | status_changed | … | timer_* | agent_worked
     * Discussion: comment
     */
    type: text("type").notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    actorContactId: text("actor_contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    actorEmail: text("actor_email"),
    /** Denormalized Clerk/user display name at write time. */
    actorName: text("actor_name"),
    data: jsonb("data")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Comment body when type = comment; null for system events. */
    body: text("body"),
    /** Reply parent when type = comment (root comments are null). */
    parentId: text("parent_id"),
    /** Root comment thread resolve timestamp. */
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("task_activities_task_id_idx").on(table.taskId),
    index("task_activities_workspace_id_idx").on(table.workspaceId),
    index("task_activities_created_at_idx").on(table.createdAt),
    index("task_activities_type_idx").on(table.type),
    index("task_activities_actor_contact_id_idx").on(table.actorContactId),
    index("task_activities_parent_id_idx").on(table.parentId),
    index("task_activities_deleted_at_idx").on(table.deletedAt),
    index("task_activities_task_type_created_idx").on(
      table.taskId,
      table.type,
      table.createdAt,
    ),
  ],
);

/**
 * Polymorphic time ledger — source of truth for tracked duration.
 * Open rows (`ended_at` null) are running timers; entity
 * `tracked_duration_seconds` is a cached SUM maintained by the write service.
 */
export const timeEntries = pgTable(
  "time_entries",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** task | meeting | document (extend later). */
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    actorContactId: text("actor_contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    /** Null = open / running timer. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /**
     * Closed: final session length. Open: soft-checkpointed elapsed so far.
     * Whole seconds; never negative.
     */
    durationSeconds: integer("duration_seconds").notNull().default(0),
    /** timer | manual | import | migration | adjustment | habit */
    source: text("source").notNull().default("timer"),
    note: text("note"),
    /** Task status while the timer ran; null for time added afterwards. */
    status: text("status"),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    organizationId: text("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    /** Workspace task label ids (`task_labels.id`). */
    labelIds: jsonb("label_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /**
     * When migrated from a task timer activity pair, the `timer_started` id
     * (idempotent backfill + session delete linkage).
     */
    legacyStartActivityId: text("legacy_start_activity_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("time_entries_workspace_entity_idx").on(
      table.workspaceId,
      table.entityType,
      table.entityId,
    ),
    index("time_entries_workspace_started_idx").on(
      table.workspaceId,
      table.startedAt,
    ),
    index("time_entries_workspace_project_idx").on(
      table.workspaceId,
      table.projectId,
    ),
    index("time_entries_workspace_actor_contact_idx").on(
      table.workspaceId,
      table.actorContactId,
    ),
    index("time_entries_workspace_open_idx")
      .on(table.workspaceId, table.entityType, table.entityId)
      .where(sql`${table.endedAt} is null and ${table.deletedAt} is null`),
    uniqueIndex("time_entries_one_open_per_entity_uidx")
      .on(table.workspaceId, table.entityType, table.entityId)
      .where(sql`${table.endedAt} is null and ${table.deletedAt} is null`),
    uniqueIndex("time_entries_legacy_start_activity_uidx")
      .on(table.workspaceId, table.legacyStartActivityId)
      .where(sql`${table.legacyStartActivityId} is not null`),
  ],
);

export type DbTimeEntry = typeof timeEntries.$inferSelect;

/** What was sent to an outside time tracker. Written by cloud-core only. */
export const timeEntrySyncs = pgTable(
  "time_entry_syncs",
  {
    timeEntryId: text("time_entry_id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id"),
    provider: text("provider").notNull(),
    externalId: text("external_id"),
    /** `time_entries.updated_at` of the version that was sent. */
    syncedEntryAt: timestamp("synced_entry_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("time_entry_syncs_project_idx").on(table.workspaceId, table.projectId),
  ],
);

/**
 * The time entry of a calendar event on a project, and the event values it was
 * last set to. Empty times: the event does not count. Written by cloud-core only.
 */
export const meetingTimeEntries = pgTable("meeting_time_entries", {
  meetingId: text("meeting_id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  timeEntryId: text("time_entry_id").notNull(),
  projectId: text("project_id"),
  startAt: timestamp("start_at", { withTimezone: true }),
  endAt: timestamp("end_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Durable auto-review webhook outbox (OS-92). Twin-replicated between cores;
 * only cloud delivers. Not published to PowerSync.
 */
export const autoReviewWebhookDeliveries = pgTable(
  "auto_review_webhook_deliveries",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text("status").notNull().default("pending"),
    attempt: integer("attempt").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastHttpStatus: integer("last_http_status"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("auto_review_webhook_deliveries_due_idx").on(
      table.status,
      table.nextAttemptAt,
    ),
    index("auto_review_webhook_deliveries_task_id_idx").on(table.taskId),
    index("auto_review_webhook_deliveries_workspace_id_idx").on(
      table.workspaceId,
    ),
  ],
);

/**
 * Ephemeral live agent-working presence per task. Not replicated — clients
 * heartbeat against the core API; stale rows expire by last_heartbeat_at TTL.
 */
export const taskAgentPresence = pgTable(
  "task_agent_presence",
  {
    taskId: text("task_id")
      .primaryKey()
      .references(() => tasks.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Client that owns the live run: t3 | desktop | … */
    source: text("source").notNull().default("unknown"),
    sessionId: text("session_id"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("task_agent_presence_workspace_id_idx").on(table.workspaceId),
    index("task_agent_presence_workspace_heartbeat_idx").on(
      table.workspaceId,
      table.lastHeartbeatAt,
    ),
  ],
);

export const documents = pgTable(
  "documents",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    parentId: text("parent_id"),
    kind: text("kind").notNull().default("document"),
    icon: text("icon"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    journalDate: date("journal_date"),
    path: text("path").notNull(),
    title: text("title").notNull(),
    storageKey: text("storage_key").notNull(),
    contentType: text("content_type").notNull().default("text/markdown"),
    byteSize: integer("byte_size").notNull().default(0),
    checksum: text("checksum"),
    snippet: text("snippet"),
    contentVersion: integer("content_version").notNull().default(1),
    contentEtag: text("content_etag"),
    /** Spaces publish: concept | published | offline */
    publishStatus: text("publish_status").notNull().default("concept"),
    /** Public slug relative to the space root (e.g. email-setup/inbox). */
    publishSlug: text("publish_slug"),
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    /** Spaces publish audience: group | individual */
    audience: text("audience").notNull().default("group"),
    contactIds: text("contact_ids").array(),
    placementFolderId: text("placement_folder_id"),
    /** Space folder OG/cover image (vault blob under .backsteros/space-covers). */
    coverStorageKey: text("cover_storage_key"),
    coverContentType: text("cover_content_type"),
    /** Manual / timer tracked duration (whole minutes; legacy). */
    trackedMinutes: integer("tracked_minutes"),
    /** Manual / timer tracked duration (whole seconds). */
    trackedDurationSeconds: integer("tracked_duration_seconds"),
    /** Last time tracked duration was set (grouping stamp for time reports). */
    lastTrackedAt: timestamp("last_tracked_at", { withTimezone: true }),
    /** Stable public key (DOC-1) for front-matter relations. */
    docKey: text("doc_key"),
    /** Derived searchable index of YAML front-matter properties. */
    properties: jsonb("properties").notNull().default({}),
    /** False when the markdown file has invalid YAML front matter. */
    frontMatterValid: boolean("front_matter_valid").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("documents_type_idx").on(table.type),
    index("documents_workspace_id_idx").on(table.workspaceId),
    index("documents_project_id_idx").on(table.projectId),
    index("documents_parent_id_idx").on(table.parentId),
    index("documents_workspace_journal_date_idx").on(
      table.workspaceId,
      table.journalDate,
    ),
    index("documents_path_idx").on(table.path),
    index("documents_deleted_at_idx").on(table.deletedAt),
    index("documents_type_project_path_idx").on(
      table.workspaceId,
      table.type,
      table.projectId,
      table.path,
    ),
    index("documents_workspace_publish_status_idx").on(
      table.workspaceId,
      table.publishStatus,
    ),
    index("documents_workspace_publish_slug_idx").on(
      table.workspaceId,
      table.publishSlug,
    ),
  ],
);

/**
 * Server-only full-text corpus (OS-80). Not on the PowerSync client schema.
 * `search_tsv` is maintained by a BEFORE trigger; do not write it from app code.
 */
export const documentSearchIndex = pgTable(
  "document_search_index",
  {
    documentId: text("document_id")
      .primaryKey()
      .references(() => documents.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull(),
    searchBody: text("search_body"),
    contentEtag: text("content_etag"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("document_search_index_workspace_id_idx").on(table.workspaceId),
  ],
);

export const documentPropertyTypes = pgTable(
  "document_property_types",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    label: text("label").notNull(),
    kind: text("kind").notNull(),
    options: jsonb("options")
      .$type<{ value: string; label: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    multiple: boolean("multiple").notNull().default(false),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    status: text("status").notNull().default("active"),
    seeded: boolean("seeded").notNull().default(false),
    proposedByContactId: text("proposed_by_contact_id"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("document_property_types_workspace_id_idx").on(table.workspaceId),
    index("document_property_types_deleted_at_idx").on(table.deletedAt),
    index("document_property_types_project_id_idx").on(table.projectId),
  ],
);

/**
 * Per–space-root publish settings (site key, domains, public base URL).
 * Site key hash is server-only — not published to PowerSync.
 */
export const spacePublishSettings = pgTable(
  "space_publish_settings",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    spaceDocumentId: text("space_document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    publicBaseUrl: text("public_base_url"),
    allowedDomains: text("allowed_domains").array().notNull().default([]),
    /** Organization / Open Graph / social metadata for published spaces (JSON-LD ready). */
    seoMeta: jsonb("seo_meta")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    siteKeyPrefix: text("site_key_prefix"),
    siteKeyHash: text("site_key_hash"),
    siteKeyCreatedAt: timestamp("site_key_created_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("space_publish_settings_workspace_space_uidx").on(
      table.workspaceId,
      table.spaceDocumentId,
    ),
    index("space_publish_settings_workspace_id_idx").on(table.workspaceId),
    index("space_publish_settings_site_key_prefix_idx").on(table.siteKeyPrefix),
  ],
);

/**
 * Per–space labeled site keys (server-only hashes — not published to PowerSync).
 * Multiple keys per space; allowed domains stay on space_publish_settings.
 */
export const spaceSiteKeys = pgTable(
  "space_site_keys",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    spaceDocumentId: text("space_document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    siteKeyPrefix: text("site_key_prefix").notNull(),
    siteKeyHash: text("site_key_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("space_site_keys_space_prefix_uidx").on(
      table.workspaceId,
      table.spaceDocumentId,
      table.siteKeyPrefix,
    ),
    index("space_site_keys_workspace_id_idx").on(table.workspaceId),
    index("space_site_keys_space_document_id_idx").on(table.spaceDocumentId),
    index("space_site_keys_prefix_idx").on(table.siteKeyPrefix),
  ],
);

export const letters = pgTable(
  "letters",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    number: integer("number"),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    organizationId: text("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    contactId: text("contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    icon: text("icon"),
    context: text("context"),
    status: text("status").notNull().default("ready_to_start"),
    dueDate: timestamp("due_date", { withTimezone: true }),
    receivedDate: timestamp("received_date", { withTimezone: true }),
    direction: text("direction").notNull().default("incoming"),
    storageKey: text("storage_key").notNull().default(""),
    originalFilename: text("original_filename").notNull().default(""),
    contentType: text("content_type").notNull().default("application/pdf"),
    byteSize: integer("byte_size").notNull().default(0),
    checksum: text("checksum"),
    contentEtag: text("content_etag"),
    extractedText: text("extracted_text"),
    /** Document this letter PDF was exported from (Firm Save as letter). */
    sourceDocumentId: text("source_document_id").references(() => documents.id, {
      onDelete: "set null",
    }),
    sourceContentVersion: integer("source_content_version"),
    /** Frozen PDF export prefs (recipient, locale, chrome) for this letter. */
    exportSettings: jsonb("export_settings").$type<Record<string, unknown> | null>(),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("letters_workspace_id_idx").on(table.workspaceId),
    index("letters_workspace_number_idx").on(table.workspaceId, table.number),
    index("letters_project_id_idx").on(table.projectId),
    index("letters_status_idx").on(table.workspaceId, table.status),
    index("letters_organization_id_idx").on(table.organizationId),
    index("letters_contact_id_idx").on(table.contactId),
    index("letters_received_date_idx").on(table.workspaceId, table.receivedDate),
    index("letters_source_document_id_idx").on(table.sourceDocumentId),
  ],
);

/**
 * Document activity timeline (OS-202).
 * Types: rename | front_matter_change | text_content_change | pdf_creation
 */
export const documentActivities = pgTable(
  "document_activities",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    documentId: text("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    type: text("type").notNull(),
    actorKind: text("actor_kind").notNull().default("user"),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    actorContactId: text("actor_contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    actorApiKeyId: text("actor_api_key_id"),
    actorName: text("actor_name"),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    data: jsonb("data")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    clientEventId: text("client_event_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("document_activities_document_occurred_idx").on(
      table.documentId,
      table.occurredAt,
    ),
    index("document_activities_project_occurred_idx").on(
      table.projectId,
      table.occurredAt,
    ),
    index("document_activities_workspace_type_occurred_idx").on(
      table.workspaceId,
      table.type,
      table.occurredAt,
    ),
    index("document_activities_actor_contact_id_idx").on(table.actorContactId),
    index("document_activities_deleted_at_idx").on(table.deletedAt),
    index("document_activities_updated_at_id_idx").on(
      table.updatedAt,
      table.id,
    ),
  ],
);

/**
 * Full-text document versions (OS-204).
 * One row per (document_id, content_version); Firm diffs on read.
 */
export const documentVersions = pgTable(
  "document_versions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    documentId: text("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    contentVersion: integer("content_version").notNull(),
    content: text("content").notNull(),
    actorKind: text("actor_kind").notNull().default("system"),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    actorContactId: text("actor_contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    actorName: text("actor_name"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("document_versions_document_content_version_uidx").on(
      table.documentId,
      table.contentVersion,
    ),
    index("document_versions_document_version_idx").on(
      table.documentId,
      table.contentVersion,
    ),
    index("document_versions_workspace_id_idx").on(table.workspaceId),
    index("document_versions_deleted_at_idx").on(table.deletedAt),
    index("document_versions_updated_at_id_idx").on(table.updatedAt, table.id),
  ],
);

/** Project/space PDF brand only (rdv | lemo-design). */
export const pdfExportBrands = pgTable(
  "pdf_export_brands",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** project | space */
    scopeType: text("scope_type").notNull(),
    scopeId: text("scope_id").notNull(),
    brand: text("brand").notNull(),
    version: integer("version").notNull().default(1),
    updatedByUserId: text("updated_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedByContactId: text("updated_by_contact_id").references(
      () => contacts.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("pdf_export_brands_workspace_id_idx").on(table.workspaceId),
  ],
);

/** Per-document PDF export settings (toggles + field values). */
export const pdfExportDocumentSettings = pgTable(
  "pdf_export_document_settings",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    documentId: text("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    settings: jsonb("settings")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    version: integer("version").notNull().default(1),
    updatedByUserId: text("updated_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedByContactId: text("updated_by_contact_id").references(
      () => contacts.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("pdf_export_document_settings_project_id_idx").on(table.projectId),
  ],
);

export const letterAttachments = pgTable(
  "letter_attachments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    letterId: text("letter_id")
      .notNull()
      .references(() => letters.id, { onDelete: "cascade" }),
    storageKey: text("storage_key").notNull(),
    originalFilename: text("original_filename").notNull().default(""),
    contentType: text("content_type").notNull().default("application/pdf"),
    byteSize: integer("byte_size").notNull().default(0),
    checksum: text("checksum"),
    contentEtag: text("content_etag"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("letter_attachments_workspace_id_idx").on(table.workspaceId),
    index("letter_attachments_letter_id_idx").on(table.letterId),
    index("letter_attachments_letter_sort_idx").on(table.letterId, table.sortOrder),
  ],
);

/** Project Updates tab posts (update / incident / maintenance). */
export const projectUpdates = pgTable(
  "project_updates",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** update | incident | maintenance */
    kind: text("kind").notNull().default("update"),
    /** internal | published */
    status: text("status").notNull().default("internal"),
    /** high_risk | degraded | low_risk — incidents only */
    severity: text("severity"),
    /** Tasks linked from this update (Related UI on the Updates tab). */
    relatedTaskIds: jsonb("related_task_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("project_updates_workspace_id_idx").on(table.workspaceId),
    index("project_updates_project_id_idx").on(table.projectId),
    index("project_updates_project_created_idx").on(
      table.projectId,
      table.createdAt,
    ),
    index("project_updates_kind_idx").on(table.workspaceId, table.kind),
    index("project_updates_deleted_at_idx").on(table.deletedAt),
  ],
);

/** Inline images pasted into task descriptions/comments (Tier B metadata + Tier D blob). */
export const taskImages = pgTable(
  "task_images",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    /** Optional comment this image was uploaded for (OS-90); still scoped by taskId. */
    commentId: text("comment_id").references(() => taskComments.id, {
      onDelete: "set null",
    }),
    storageKey: text("storage_key").notNull(),
    originalFilename: text("original_filename").notNull().default(""),
    contentType: text("content_type").notNull(),
    byteSize: integer("byte_size").notNull().default(0),
    checksum: text("checksum"),
    contentEtag: text("content_etag"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("task_images_workspace_id_idx").on(table.workspaceId),
    index("task_images_task_id_idx").on(table.taskId),
    index("task_images_comment_id_idx").on(table.commentId),
  ],
);

/** Task PDF file attachments (Tier B metadata + Tier D blob; REST list, not PowerSync). */
export const taskAttachments = pgTable(
  "task_attachments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    storageKey: text("storage_key").notNull(),
    originalFilename: text("original_filename").notNull().default(""),
    contentType: text("content_type").notNull().default("application/pdf"),
    byteSize: integer("byte_size").notNull().default(0),
    checksum: text("checksum"),
    contentEtag: text("content_etag"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("task_attachments_workspace_id_idx").on(table.workspaceId),
    index("task_attachments_task_id_idx").on(table.taskId),
    index("task_attachments_task_sort_idx").on(table.taskId, table.sortOrder),
  ],
);

export const avatars = pgTable(
  "avatars",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    storageKey: text("storage_key").notNull(),
    contentType: text("content_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    checksum: text("checksum").notNull(),
    contentEtag: text("content_etag"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("avatars_workspace_entity_unique").on(
      table.workspaceId,
      table.entityType,
      table.entityId,
    ),
    index("avatars_workspace_id_idx").on(table.workspaceId),
  ],
);

export const mentions = pgTable(
  "mentions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    excerpt: text("excerpt"),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("mentions_workspace_user_idx").on(table.workspaceId, table.userId),
    index("mentions_source_idx").on(table.workspaceId, table.sourceType, table.sourceId),
  ],
);

export const syncEvents = pgTable(
  "sync_events",
  {
    cursor: serial("cursor").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    mutationId: text("mutation_id").notNull(),
    deviceId: text("device_id"),
    entity: text("entity").notNull(),
    entityId: text("entity_id").notNull(),
    operation: text("operation").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("sync_events_workspace_mutation_unique").on(
      table.workspaceId,
      table.mutationId,
    ),
    index("sync_events_workspace_cursor_idx").on(table.workspaceId, table.cursor),
    index("sync_events_device_id_idx").on(table.deviceId),
    index("sync_events_created_at_idx").on(table.createdAt),
    index("sync_events_workspace_created_at_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
  ],
);

/**
 * Owner-managed templates that spawn tasks on a UTC cron schedule.
 * Managed from backsteros-admin; runner ticks inside the API process.
 */
export const recurringTasks = pgTable(
  "recurring_tasks",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    inbox: boolean("inbox").notNull().default(true),
    /** 5-field UTC cron: minute hour day-of-month month day-of-week */
    cronExpression: text("cron_expression").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastTaskId: text("last_task_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("recurring_tasks_workspace_id_idx").on(table.workspaceId),
    index("recurring_tasks_due_idx").on(table.enabled, table.nextRunAt),
    index("recurring_tasks_deleted_at_idx").on(table.deletedAt),
  ],
);

export const entityCounters = pgTable(
  "entity_counters",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    entity: text("entity").notNull(),
    scopeId: text("scope_id").notNull(),
    nextValue: integer("next_value").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "entity_counters_workspace_entity_scope_pk",
      columns: [table.workspaceId, table.entity, table.scopeId],
    }),
  ],
);

export const mutationReceipts = pgTable(
  "mutation_receipts",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    mutationId: text("mutation_id").notNull(),
    deviceId: text("device_id"),
    result: jsonb("result").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "mutation_receipts_workspace_mutation_pk",
      columns: [table.workspaceId, table.mutationId],
    }),
    index("mutation_receipts_created_at_idx").on(table.createdAt),
  ],
);

export const bankAccounts = pgTable(
  "bank_accounts",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    ibanOrMask: text("iban_or_mask"),
    currency: text("currency").notNull().default("EUR"),
    type: text("type").notNull().default("bank_account"),
    avatarStorageKey: text("avatar_storage_key"),
    avatarContentType: text("avatar_content_type"),
    /** Optional chart / accent color (#RRGGBB). */
    color: text("color"),
    /** Moneybird financial account id when this ledger is synced from Moneybird. */
    moneybirdFinancialAccountId: text("moneybird_financial_account_id"),
    moneybirdLastSyncedAt: timestamp("moneybird_last_synced_at", {
      withTimezone: true,
    }),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("bank_accounts_workspace_key_unique").on(
      table.workspaceId,
      table.key,
    ),
    uniqueIndex("bank_accounts_workspace_moneybird_financial_account_uidx")
      .on(table.workspaceId, table.moneybirdFinancialAccountId)
      .where(
        sql`${table.moneybirdFinancialAccountId} IS NOT NULL AND ${table.deletedAt} IS NULL`,
      ),
    index("bank_accounts_workspace_id_idx").on(table.workspaceId),
    index("bank_accounts_deleted_at_idx").on(table.deletedAt),
  ],
);

export const financialCategories = pgTable(
  "financial_categories",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    parentId: text("parent_id"),
    kind: text("kind").notNull().default("expense"),
    listing: text("listing").notNull().default("regular"),
    icon: text("icon"),
    budgetCents: bigint("budget_cents", { mode: "number" }),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("financial_categories_workspace_id_idx").on(table.workspaceId),
    index("financial_categories_parent_id_idx").on(table.parentId),
    index("financial_categories_deleted_at_idx").on(table.deletedAt),
    foreignKey({
      name: "financial_categories_parent_id_fk",
      columns: [table.parentId],
      foreignColumns: [table.id],
    }).onDelete("set null"),
  ],
);

export const financialGoals = pgTable(
  "financial_goals",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    listing: text("listing").notNull().default("active"),
    icon: text("icon"),
    goalAmountCents: bigint("goal_amount_cents", { mode: "number" }),
    startDate: date("start_date", { mode: "string" }),
    endDate: date("end_date", { mode: "string" }),
    contributionCents: bigint("contribution_cents", { mode: "number" }),
    savingMode: text("saving_mode").notNull().default("monthly"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("financial_goals_workspace_id_idx").on(table.workspaceId),
    index("financial_goals_deleted_at_idx").on(table.deletedAt),
  ],
);

/**
 * Client proposal + estimate posts (portal Financials → Estimates).
 * Tier C: REST only; markdown bodies stay server-side (not PowerSync).
 */
export const clientEstimates = pgTable(
  "client_estimates",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Workspace-scoped display number for ES-{n}. */
    number: integer("number"),
    organizationId: text("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    subtitle: text("subtitle"),
    clientLabel: text("client_label"),
    authorContactId: text("author_contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    authorName: text("author_name"),
    /** Portal recipients ("To") — who may see this estimate in the client portal. */
    toContactIds: jsonb("to_contact_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    versionLabel: text("version_label"),
    /** Display / due date label (e.g. "oktober 2026"), not necessarily ISO. */
    documentDate: text("document_date"),
    status: text("status").notNull().default("concept"),
    /** Quoted total in cents (EUR). */
    totalAmountCents: bigint("total_amount_cents", { mode: "number" }),
    proposalMarkdown: text("proposal_markdown").notNull().default(""),
    estimateMarkdown: text("estimate_markdown").notNull().default(""),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("client_estimates_workspace_id_idx").on(table.workspaceId),
    index("client_estimates_organization_id_idx").on(table.organizationId),
    index("client_estimates_deleted_at_idx").on(table.deletedAt),
    index("client_estimates_status_idx").on(table.workspaceId, table.status),
    index("client_estimates_author_contact_id_idx").on(table.authorContactId),
    uniqueIndex("client_estimates_workspace_number_uidx")
      .on(table.workspaceId, table.number)
      .where(sql`${table.number} is not null and ${table.deletedAt} is null`),
  ],
);

export const financialRecurrings = pgTable(
  "financial_recurrings",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    icon: text("icon"),
    categoryId: text("category_id").references(() => financialCategories.id, {
      onDelete: "set null",
    }),
    amountCents: bigint("amount_cents", { mode: "number" }),
    nextDate: date("next_date", { mode: "string" }),
    archived: boolean("archived").notNull().default(false),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("financial_recurrings_workspace_id_idx").on(table.workspaceId),
    index("financial_recurrings_category_id_idx").on(table.categoryId),
    index("financial_recurrings_deleted_at_idx").on(table.deletedAt),
  ],
);

/** Hand-typed Cash Flow planning scratchpad — not linked to imports/recurrings. */
export const cashflowPlannerEntries = pgTable(
  "cashflow_planner_entries",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    entryType: text("entry_type").notNull().default("expense"),
    name: text("name").notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull().default(0),
    dueDate: date("due_date", { mode: "string" }).notNull(),
    groupLabel: text("group_label"),
    sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("cashflow_planner_entries_workspace_id_idx").on(table.workspaceId),
    index("cashflow_planner_entries_deleted_at_idx").on(table.deletedAt),
    index("cashflow_planner_entries_due_date_idx").on(table.dueDate),
  ],
);

export const financialImportBatches = pgTable(
  "financial_import_batches",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    bankAccountId: text("bank_account_id")
      .notNull()
      .references(() => bankAccounts.id, { onDelete: "cascade" }),
    originalFilename: text("original_filename").notNull().default(""),
    storageKey: text("storage_key").notNull().default(""),
    dialect: text("dialect").notNull().default("unknown"),
    rowCount: integer("row_count").notNull().default(0),
    insertedCount: integer("inserted_count").notNull().default(0),
    duplicateCount: integer("duplicate_count").notNull().default(0),
    errorCount: integer("error_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("financial_import_batches_workspace_id_idx").on(table.workspaceId),
    index("financial_import_batches_bank_account_id_idx").on(table.bankAccountId),
  ],
);

export const financialTransactions = pgTable(
  "financial_transactions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    bankAccountId: text("bank_account_id")
      .notNull()
      .references(() => bankAccounts.id, { onDelete: "cascade" }),
    importBatchId: text("import_batch_id").references(
      () => financialImportBatches.id,
      { onDelete: "set null" },
    ),
    bookedOn: date("booked_on", { mode: "string" }).notNull(),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("EUR"),
    payee: text("payee").notNull().default(""),
    counterparty: text("counterparty"),
    memo: text("memo"),
    /**
     * Optional user-facing label. Original payee/memo/raw stay untouched for
     * bank matching; when set, clients prefer this for list/detail titles.
     */
    displayName: text("display_name"),
    balanceAfterCents: integer("balance_after_cents"),
    externalId: text("external_id"),
    fingerprint: text("fingerprint").notNull(),
    sourceCode: text("source_code"),
    sourceType: text("source_type"),
    /**
     * Moneybird settlement_state (refused / cancelled / settled / …).
     * Null for CSV imports — treated as settled for balance math.
     */
    settlementState: text("settlement_state"),
    raw: jsonb("raw").notNull().default(sql`'{}'::jsonb`),

    organizationId: text("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    categoryId: text("category_id").references(() => financialCategories.id, {
      onDelete: "set null",
    }),
    goalId: text("goal_id").references(() => financialGoals.id, {
      onDelete: "set null",
    }),
    recurringId: text("recurring_id").references(() => financialRecurrings.id, {
      onDelete: "set null",
    }),
    notes: text("notes"),
    /**
     * Fields the user changed through PATCH. Sync refreshes leave these alone.
     */
    userEditedFields: jsonb("user_edited_fields").notNull().default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("financial_transactions_account_booked_idx").on(
      table.workspaceId,
      table.bankAccountId,
      table.bookedOn,
    ),
    uniqueIndex("financial_transactions_account_fingerprint_unique").on(
      table.bankAccountId,
      table.fingerprint,
    ),
    uniqueIndex("financial_transactions_account_external_id_unique")
      .on(table.bankAccountId, table.externalId)
      .where(sql`${table.externalId} IS NOT NULL`),
    index("financial_transactions_organization_id_idx").on(table.organizationId),
    index("financial_transactions_project_id_idx").on(table.projectId),
    index("financial_transactions_category_id_idx").on(table.categoryId),
    index("financial_transactions_goal_id_idx").on(table.goalId),
    index("financial_transactions_recurring_id_idx").on(table.recurringId),
  ],
);

export type EmailThreadMessageParty = {
  contactId: string | null;
  organizationId: string | null;
};

export const emailThreads = pgTable(
  "email_threads",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    inboxId: text("inbox_id").notNull(),
    threadKey: text("thread_key").notNull(),
    number: integer("number").notNull(),
    organizationId: text("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    contactId: text("contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    assigneeId: text("assignee_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    /**
     * Per AgentMail messageId → linked contact/org for that message in the
     * thread (Communication Chat party rail).
     */
    messageParties: jsonb("message_parties")
      .$type<Record<string, EmailThreadMessageParty>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Workspace task label ids (`task_labels.id`). Same catalog as tasks. */
    labelIds: jsonb("label_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Contacts chosen as Related. Null = never chosen; use message parties. */
    relatedContactIds: jsonb("related_contact_ids").$type<string[]>(),
    status: text("status").notNull().default("backlog"),
    priority: integer("priority").notNull().default(0),
    dueDate: timestamp("due_date", { withTimezone: true }),
    inboxUpdatedAt: timestamp("inbox_updated_at", { withTimezone: true }),
    /**
     * Last AgentMail inbound message id already considered for Triage retriage
     * (webhook + list ingest). Same id must not bounce a Waiting thread back.
     */
    lastProcessedInboundMessageId: text("last_processed_inbound_message_id"),
    /**
     * Timestamp of the last inbound message considered for retriage. Compare by
     * time so a lagging list cannot move the cursor backwards (OS-188).
     */
    lastProcessedInboundAt: timestamp("last_processed_inbound_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("email_threads_workspace_inbox_thread_key_idx").on(
      table.workspaceId,
      table.inboxId,
      table.threadKey,
    ),
    uniqueIndex("email_threads_workspace_number_idx").on(
      table.workspaceId,
      table.number,
    ),
    index("email_threads_workspace_id_idx").on(table.workspaceId),
    index("email_threads_organization_id_idx").on(table.organizationId),
    index("email_threads_contact_id_idx").on(table.contactId),
    index("email_threads_assignee_id_idx").on(table.assigneeId),
    index("email_threads_project_id_idx").on(table.projectId),
    index("email_threads_workspace_due_date_idx").on(table.workspaceId, table.dueDate),
  ],
);

/**
 * Per-draft footer override. AgentMail drafts have no metadata slot, so the
 * chosen sign-off lives here: a contact id (team member / agent) or `"none"`.
 * No row = the inbox owner's footer (default).
 */
export const emailDraftSignOffs = pgTable(
  "email_draft_sign_offs",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    draftId: text("draft_id").notNull(),
    inboxId: text("inbox_id").notNull(),
    signOffId: text("sign_off_id").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.draftId] })],
);

export const emailThreadComments = pgTable(
  "email_thread_comments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    emailThreadId: text("email_thread_id")
      .notNull()
      .references(() => emailThreads.id, { onDelete: "cascade" }),
    body: text("body").notNull().default(""),
    author: text("author").notNull().default("user"),
    /** Workspace user who wrote a `user` note — PowerSync edit/delete gate (OS-210). */
    authorUserId: text("author_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("email_thread_comments_email_thread_id_idx").on(table.emailThreadId),
    index("email_thread_comments_workspace_id_idx").on(table.workspaceId),
    index("email_thread_comments_author_user_id_idx").on(table.authorUserId),
    index("email_thread_comments_created_at_idx").on(table.createdAt),
    index("email_thread_comments_deleted_at_idx").on(table.deletedAt),
  ],
);

export type DbUser = typeof users.$inferSelect;
export type DbApiKey = typeof apiKeys.$inferSelect;
export type DbApiKeyAuditLog = typeof apiKeyAuditLogs.$inferSelect;
export type DbTransipAuthCodeRevealLog =
  typeof transipAuthCodeRevealLogs.$inferSelect;
export type DbApiKeyRequestLog = typeof apiKeyRequestLogs.$inferSelect;
export type DbProject = typeof projects.$inferSelect;
export type DbRecurringTask = typeof recurringTasks.$inferSelect;
export type DbTask = typeof tasks.$inferSelect;
export type DbHabit = typeof habits.$inferSelect;
export type DbMeeting = typeof meetings.$inferSelect;
export type DbExternalCalendarEvent = typeof externalCalendarEvents.$inferSelect;
export type DbTaskComment = typeof taskComments.$inferSelect;
export type DbTaskActivity = typeof taskActivities.$inferSelect;
export type DbAutoReviewWebhookDelivery =
  typeof autoReviewWebhookDeliveries.$inferSelect;
export type DbDocument = typeof documents.$inferSelect;
export type DbSpacePublishSettings = typeof spacePublishSettings.$inferSelect;
export type DbSpaceSiteKey = typeof spaceSiteKeys.$inferSelect;
export type DbWorkspace = typeof workspaces.$inferSelect;
export type DbOrganization = typeof organizations.$inferSelect;
export type DbContact = typeof contacts.$inferSelect;
export type DbArea = typeof areas.$inferSelect;
export type DbLetter = typeof letters.$inferSelect;
export type DbAvatar = typeof avatars.$inferSelect;
export type DbTaskImage = typeof taskImages.$inferSelect;
export type DbTaskAttachment = typeof taskAttachments.$inferSelect;
export type DbBankAccount = typeof bankAccounts.$inferSelect;
export type DbFinancialCategory = typeof financialCategories.$inferSelect;
export type DbFinancialGoal = typeof financialGoals.$inferSelect;
export type DbClientEstimate = typeof clientEstimates.$inferSelect;
export type DbFinancialRecurring = typeof financialRecurrings.$inferSelect;
export type DbCashflowPlannerEntry = typeof cashflowPlannerEntries.$inferSelect;
export type DbFinancialImportBatch = typeof financialImportBatches.$inferSelect;
export type DbFinancialTransaction = typeof financialTransactions.$inferSelect;
export type DbEmailThread = typeof emailThreads.$inferSelect;
export type DbEmailThreadComment = typeof emailThreadComments.$inferSelect;

/** Expo / APNs device tokens for inbox triage push (mobile). */
export const devicePushTokens = pgTable(
  "device_push_tokens",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    platform: text("platform").notNull(),
    token: text("token").notNull(),
    deviceName: text("device_name"),
    /** APNs topic for this token's app. Null = APNS_BUNDLE_ID (Firm iPhone). */
    bundleId: text("bundle_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("device_push_tokens_workspace_token_uidx").on(
      table.workspaceId,
      table.token,
    ),
    index("device_push_tokens_workspace_id_idx").on(table.workspaceId),
  ],
);

export type DbDevicePushToken = typeof devicePushTokens.$inferSelect;

/**
 * Cloud-only TTL mailbox for Development → Grok Bot file-task receipts.
 * Not in REPLICATED_TABLES — the public door is cloud-core.
 */
export const fileTaskCallbacks = pgTable(
  "file_task_callbacks",
  {
    requestId: text("request_id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    result: jsonb("result"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("file_task_callbacks_workspace_id_idx").on(table.workspaceId),
    index("file_task_callbacks_expires_at_idx").on(table.expiresAt),
  ],
);

export type DbFileTaskCallback = typeof fileTaskCallbacks.$inferSelect;

/**
 * Cloud-only TTL mailbox for Grok Bot email concept-draft receipts.
 * Not in REPLICATED_TABLES — the public door is cloud-core.
 */
export const emailAgentCallbacks = pgTable(
  "email_agent_callbacks",
  {
    requestId: text("request_id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    inboxId: text("inbox_id").notNull(),
    messageId: text("message_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    result: jsonb("result"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("email_agent_callbacks_workspace_id_idx").on(table.workspaceId),
    index("email_agent_callbacks_expires_at_idx").on(table.expiresAt),
  ],
);

export type DbEmailAgentCallback = typeof emailAgentCallbacks.$inferSelect;

/**
 * Connected / followed social accounts (Tier C metadata for owned accounts).
 * Bodies of posts/comments/messages are also Tier C — no PowerSync bootstrap.
 */
export const socialAccounts = pgTable(
  "social_accounts",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    platform: text("platform").notNull(),
    relation: text("relation").notNull().default("connected"),
    provider: text("provider").notNull(),
    externalId: text("external_id").notNull(),
    handle: text("handle"),
    displayName: text("display_name"),
    url: text("url"),
    /** Provider CDN URL for the connected account’s profile picture. */
    avatarUrl: text("avatar_url"),
    /** Provider about/bio text when the network supplies one. */
    bio: text("bio"),
    /** Provider follower count when the network supplies one. */
    followersCount: integer("followers_count"),
    contactId: text("contact_id"),
    organizationId: text("organization_id"),
    capabilities: jsonb("capabilities")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    disconnected: boolean("disconnected").notNull().default(false),
    needsReconnect: boolean("needs_reconnect").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("social_accounts_workspace_id_idx").on(table.workspaceId),
    uniqueIndex("social_accounts_workspace_provider_external_uidx").on(
      table.workspaceId,
      table.provider,
      table.externalId,
    ),
  ],
);

export type DbSocialAccount = typeof socialAccounts.$inferSelect;

/**
 * Sign-ins for direct (non-Zernio) social providers such as Bluesky: one row
 * per workspace, provider and Personal / Business bundle. Secrets stay in
 * core like the Zernio key; the cached session is refreshed on expiry.
 */
export const socialProviderCredentials = pgTable(
  "social_provider_credentials",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    accountKind: text("account_kind").notNull(),
    /** Login identifier (Bluesky handle or email). */
    identifier: text("identifier").notNull(),
    /** App password or token; never returned to clients. */
    secret: text("secret").notNull(),
    /** Provider session (access/refresh tokens, service URL). */
    session: jsonb("session").$type<Record<string, unknown>>(),
    socialAccountId: text("social_account_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Soft delete so a disconnect replicates to the peer core. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.provider, table.accountKind],
    }),
  ],
);

/** Network "Saved": a post (full copy), a search or an account, per workspace. Id is derived, so both cores write the same row. */
export const socialSavedItems = pgTable(
  "social_saved_items",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    kind: text("kind").notNull(),
    platform: text("platform").notNull(),
    accountKind: text("account_kind").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.id] })],
);

/** Tier C — social post bodies; media URLs are Tier D pointers. */
export const socialPosts = pgTable(
  "social_posts",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Nullable for local multi-platform drafts before a connected account is chosen. */
    accountId: text("account_id").references(() => socialAccounts.id, {
      onDelete: "cascade",
    }),
    platform: text("platform").notNull(),
    provider: text("provider").notNull(),
    externalId: text("external_id").notNull(),
    url: text("url"),
    text: text("text").notNull().default(""),
    /** Provider media pointers and/or local planned uploads (storageKey). */
    media: jsonb("media")
      .$type<
        {
          kind: string;
          url: string;
          id?: string;
          contentType?: string;
          filename?: string | null;
          storageKey?: string;
        }[]
      >()
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text("status").notNull().default("draft"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    postedAt: timestamp("posted_at", { withTimezone: true }),
    engagement: jsonb("engagement").$type<Record<string, unknown> | null>(),
    contactId: text("contact_id"),
    organizationId: text("organization_id"),
    /** Local planned posts — personal | business. */
    accountKind: text("account_kind"),
    /** Local planned posts — target network ids (may be multi-platform). */
    targetPlatforms: jsonb("target_platforms")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("social_posts_workspace_id_idx").on(table.workspaceId),
    index("social_posts_account_id_idx").on(table.accountId),
    uniqueIndex("social_posts_workspace_provider_external_uidx").on(
      table.workspaceId,
      table.provider,
      table.externalId,
    ),
  ],
);

export type DbSocialPost = typeof socialPosts.$inferSelect;

/** Tier C — comments on own posts. */
export const socialComments = pgTable(
  "social_comments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    postId: text("post_id")
      .notNull()
      .references(() => socialPosts.id, { onDelete: "cascade" }),
    accountId: text("account_id").references(() => socialAccounts.id, {
      onDelete: "set null",
    }),
    externalId: text("external_id").notNull(),
    authorHandle: text("author_handle").notNull().default(""),
    authorExternalId: text("author_external_id"),
    text: text("text").notNull().default(""),
    parentCommentId: text("parent_comment_id"),
    hidden: boolean("hidden").notNull().default(false),
    contactId: text("contact_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("social_comments_workspace_id_idx").on(table.workspaceId),
    index("social_comments_post_id_idx").on(table.postId),
    uniqueIndex("social_comments_workspace_external_uidx").on(
      table.workspaceId,
      table.externalId,
    ),
  ],
);

export type DbSocialComment = typeof socialComments.$inferSelect;

/** Tier C — DM / mention threads. */
export const socialConversations = pgTable(
  "social_conversations",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => socialAccounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull().default("dm"),
    participantHandle: text("participant_handle"),
    participantExternalId: text("participant_external_id"),
    contactId: text("contact_id"),
    ticketId: text("ticket_id"),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("social_conversations_workspace_id_idx").on(table.workspaceId),
    uniqueIndex("social_conversations_workspace_provider_external_uidx").on(
      table.workspaceId,
      table.provider,
      table.externalId,
    ),
  ],
);

export type DbSocialConversation = typeof socialConversations.$inferSelect;

/** Tier C — messages inside social conversations. */
export const socialMessages = pgTable(
  "social_messages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => socialConversations.id, { onDelete: "cascade" }),
    externalId: text("external_id"),
    direction: text("direction").notNull(),
    text: text("text").notNull().default(""),
    status: text("status"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("social_messages_workspace_id_idx").on(table.workspaceId),
    index("social_messages_conversation_id_idx").on(table.conversationId),
  ],
);

export type DbSocialMessage = typeof socialMessages.$inferSelect;

/**
 * Provider webhook event-id dedupe store (Zernio retries 7×).
 * Not PowerSynced.
 */
export const socialWebhookEvents = pgTable(
  "social_webhook_events",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type"),
    processedAt: timestamp("processed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("social_webhook_events_provider_event_uidx").on(
      table.provider,
      table.eventId,
    ),
    index("social_webhook_events_workspace_id_idx").on(table.workspaceId),
  ],
);

export type DbSocialWebhookEvent = typeof socialWebhookEvents.$inferSelect;

/** Tier C analytics snapshots — dashboards read our DB, not live Zernio. */
export const socialAnalyticsSnapshots = pgTable(
  "social_analytics_snapshots",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    accountId: text("account_id").references(() => socialAccounts.id, {
      onDelete: "set null",
    }),
    postExternalId: text("post_external_id"),
    platform: text("platform"),
    capturedAt: timestamp("captured_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    metrics: jsonb("metrics")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("social_analytics_snapshots_workspace_id_idx").on(table.workspaceId),
    index("social_analytics_snapshots_account_id_idx").on(table.accountId),
  ],
);

export type DbSocialAnalyticsSnapshot =
  typeof socialAnalyticsSnapshots.$inferSelect;

/**
 * Chatwoot conversation mirror for Communication → Chat (ADR-040).
 * Tier C — not PowerSynced; desktop loads via REST.
 */
export const chatConversations = pgTable(
  "chat_conversations",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    inboxId: text("inbox_id"),
    inboxName: text("inbox_name"),
    channelType: text("channel_type"),
    status: text("status").notNull().default("open"),
    contactName: text("contact_name"),
    contactEmail: text("contact_email"),
    contactPhone: text("contact_phone"),
    /** Channel username (Telegram @handle without @). */
    contactUsername: text("contact_username"),
    contactAvatarUrl: text("contact_avatar_url"),
    /**
     * Durable BacksterOS contact link (Telegram / Messenger visitors often
     * have no email/phone for soft-match).
     */
    contactId: text("contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    /** Durable BacksterOS organization link (manual or via linked contact). */
    organizationId: text("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    lastMessagePreview: text("last_message_preview"),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
    unread: boolean("unread").notNull().default(false),
    /** Local BacksterOS assignee (not Chatwoot agent). */
    assigneeId: text("assignee_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    /** 0 = none … 4 = low (same scale as tasks). */
    priority: integer("priority").notNull().default(0),
    dueDate: timestamp("due_date", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("chat_conversations_workspace_external_uidx").on(
      table.workspaceId,
      table.externalId,
    ),
    index("chat_conversations_workspace_id_idx").on(table.workspaceId),
    index("chat_conversations_workspace_activity_idx").on(
      table.workspaceId,
      table.lastActivityAt,
    ),
    index("chat_conversations_contact_id_idx").on(table.contactId),
    index("chat_conversations_organization_id_idx").on(table.organizationId),
    index("chat_conversations_assignee_id_idx").on(table.assigneeId),
    index("chat_conversations_workspace_due_date_idx").on(
      table.workspaceId,
      table.dueDate,
    ),
  ],
);

export type DbChatConversation = typeof chatConversations.$inferSelect;

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => chatConversations.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    direction: text("direction").notNull(),
    content: text("content").notNull().default(""),
    contentType: text("content_type"),
    senderName: text("sender_name"),
    /** Assignee when a reply was sent; visitors see this person as the sender. */
    senderContactId: text("sender_contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    private: boolean("private").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("chat_messages_workspace_external_uidx").on(
      table.workspaceId,
      table.externalId,
    ),
    index("chat_messages_conversation_id_idx").on(table.conversationId),
    index("chat_messages_workspace_id_idx").on(table.workspaceId),
  ],
);

export type DbChatMessage = typeof chatMessages.$inferSelect;

/**
 * Chat agents (OS-151) — Remon ↔ Grok Bot personas with per-agent webhooks.
 * Webhook secret ciphertext is never returned to clients or PowerSynced.
 */
export const agents = pgTable(
  "agents",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** CRM contact this agent persona maps to (optional). */
    contactId: text("contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    /**
     * Agent's own API key used to POST replies
     * (`POST /api/v1/chat/threads/:id/messages`).
     */
    apiKeyId: text("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    /** Optional avatar URL (or desktop avatar route). */
    avatarUrl: text("avatar_url"),
    /** Short role label shown in settings / chat. */
    role: text("role"),
    enabled: boolean("enabled").notNull().default(true),
    /** Lower first — Settings Agent tab + shell chat peer strip. */
    sortOrder: integer("sort_order").notNull().default(0),
    /** Outbound webhook for human → agent messages. Empty until configured. */
    webhookUrl: text("webhook_url"),
    /** AES-GCM ciphertext — never returned to the frontend or PowerSync. */
    webhookSecretCiphertext: text("webhook_secret_ciphertext"),
    /**
     * Set when Settings → Test succeeds. Cleared when URL/secret change or a
     * test fails. Chat roster reads this instead of desktop localStorage.
     */
    webhookVerifiedAt: timestamp("webhook_verified_at", { withTimezone: true }),
    /**
     * The agent's own id inside Grok Bot. Reported by the agent via
     * `PATCH /api/v1/agents/me`; joins room members to this persona.
     */
    grokbotAgentId: text("grokbot_agent_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("agents_workspace_id_idx").on(table.workspaceId),
    uniqueIndex("agents_workspace_grokbot_agent_id_unique")
      .on(table.workspaceId, table.grokbotAgentId)
      .where(sql`${table.grokbotAgentId} is not null`),
    index("agents_workspace_contact_idx").on(table.workspaceId, table.contactId),
    index("agents_api_key_id_idx").on(table.apiKeyId),
    index("agents_workspace_sort_order_idx").on(
      table.workspaceId,
      table.sortOrder,
    ),
  ],
);

export type DbAgent = typeof agents.$inferSelect;

/**
 * Shell / Grok Bot chat threads (OS-150). Separate from Chatwoot
 * `chat_conversations`. Tier C — REST (+ twin); not PowerSynced.
 */
export const chatThreads = pgTable(
  "chat_threads",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /**
     * Bound agent for DMs and legacy project rooms. Null on the unified
     * Firm global thread and on project threads that are not tied to one bot.
     */
    agentId: text("agent_id").references(() => agents.id, {
      onDelete: "cascade",
    }),
    /**
     * When set, this is a project chat room (one per project). Null = DM with
     * the agent or the unified Firm global thread.
     */
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    /** global | project | agent_dm */
    scope: text("scope").notNull().default("agent_dm"),
    /** production | dev. Each Firm instance only sees its own environment. */
    environment: text("environment").notNull().default("production"),
    title: text("title"),
    /** Claude session kept across Desktop, iPad, and iPhone. */
    claudeSessionId: text("claude_session_id"),
    /**
     * When set, Remon is waiting for an agent reply ("Sander is thinking…").
     * Cleared when an assistant message lands or the webhook is missing/fails.
     */
    pendingReplyAt: timestamp("pending_reply_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("chat_threads_workspace_agent_dm_uidx")
      .on(table.workspaceId, table.agentId, table.environment)
      .where(
        sql`${table.projectId} is null and ${table.agentId} is not null and ${table.scope} = 'agent_dm'`,
      ),
    uniqueIndex("chat_threads_workspace_project_uidx")
      .on(table.workspaceId, table.projectId, table.environment)
      .where(sql`${table.projectId} is not null`),
    uniqueIndex("chat_threads_workspace_global_uidx")
      .on(table.workspaceId, table.environment)
      .where(sql`${table.scope} = 'global' and ${table.projectId} is null`),
    index("chat_threads_workspace_id_idx").on(table.workspaceId),
    index("chat_threads_agent_id_idx").on(table.agentId),
    index("chat_threads_project_id_idx").on(table.projectId),
    index("chat_threads_workspace_scope_idx").on(
      table.workspaceId,
      table.scope,
    ),
  ],
);

export type DbChatThread = typeof chatThreads.$inferSelect;

/**
 * Firm chat handoffs waiting for a bot reply (FIR-6). Stored here so a reply
 * survives a Firm restart or deploy. Only a hash of the one-time token is kept.
 */
export const firmChatHandoffs = pgTable(
  "firm_chat_handoffs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    environment: text("environment").notNull().default("production"),
    threadId: text("thread_id").references(() => chatThreads.id, {
      onDelete: "cascade",
    }),
    agentName: text("agent_name").notNull(),
    authorContactId: text("author_contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    tokenHash: text("token_hash").notNull(),
    /** pending | replied | delivered | persisted | closed | timed_out | not_delivered */
    status: text("status").notNull().default("pending"),
    replyText: text("reply_text"),
    replyCards: jsonb("reply_cards").$type<Record<string, unknown>[] | null>(),
    messageId: text("message_id"),
    /** User message this handoff answers, when known. */
    requestMessageId: text("request_message_id"),
    /** Text delivered to the bot, reused when the turn is retried. */
    requestText: text("request_text"),
    /** Firm webhook endpoint that received the handoff. */
    webhookId: text("webhook_id"),
    /** Stored timeout or delivery-failure notice. */
    noticeMessageId: text("notice_message_id"),
    /** Previous handoff this one retries. */
    retryOfId: text("retry_of_id"),
    /** While in the future, a Firm instance is waiting to collect the reply. */
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("firm_chat_handoffs_status_idx").on(table.status, table.leaseUntil),
    index("firm_chat_handoffs_workspace_environment_idx").on(
      table.workspaceId,
      table.environment,
    ),
  ],
);

export type DbFirmChatHandoff = typeof firmChatHandoffs.$inferSelect;

export const chatThreadMessages = pgTable(
  "chat_thread_messages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /** user | assistant | system */
    role: text("role").notNull(),
    authorContactId: text("author_contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    authorName: text("author_name"),
    body: text("body").notNull().default(""),
    /** pending | streaming | done | error */
    status: text("status").notNull().default("done"),
    /**
     * Assistant-only choice buttons (`{ prompt?, multiSelect, options[] }`).
     * Null on user/system rows and older assistant messages.
     */
    choices: jsonb("choices").$type<Record<string, unknown> | null>(),
    /**
     * Once the owner answers: `{ values: string[], answeredAt }`.
     * Null while unanswered (or when `choices` is null).
     */
    choicesAnswer: jsonb("choices_answer").$type<Record<string, unknown> | null>(),
    /**
     * Assistant-only approve/reject card
     * (`{ title, kind, summary, fields?, details?, … }`).
     * Null on user/system rows and older assistant messages.
     */
    approval: jsonb("approval").$type<Record<string, unknown> | null>(),
    /**
     * Once the owner answers: `{ decision, note?, answeredAt }`.
     * Null while unanswered (or when `approval` is null).
     */
    approvalAnswer: jsonb("approval_answer").$type<Record<string, unknown> | null>(),
    /**
     * Assistant-only small form card
     * (`{ title, description?, submitLabel?, fields[] }`).
     * Null on user/system rows and older assistant messages.
     */
    form: jsonb("form").$type<Record<string, unknown> | null>(),
    /**
     * Once the owner submits: `{ values: Record<string, string|number|boolean>, answeredAt }`.
     * Null while unanswered (or when `form` is null).
     */
    formAnswer: jsonb("form_answer").$type<Record<string, unknown> | null>(),
    /**
     * Assistant-only email draft card (resolved recipients + subject/body).
     * Null on user/system rows and older assistant messages.
     */
    emailDraft: jsonb("email_draft").$type<Record<string, unknown> | null>(),
    /**
     * Once the owner sends or discards: `{ action, sentAt, … }`.
     * Null while unanswered (or when `emailDraft` is null).
     */
    emailDraftResult: jsonb("email_draft_result").$type<
      Record<string, unknown> | null
    >(),
    /**
     * Assistant-only live progress / status card
     * (`{ title, state, steps?, current?, total?, detail? }`).
     * Null on user/system rows and older assistant messages.
     */
    progress: jsonb("progress").$type<Record<string, unknown> | null>(),
    /**
     * Server-fetched Open Graph / HTML link previews for URLs in `body`.
     * Null when skipped or none found.
     */
    linkPreviews: jsonb("link_previews").$type<unknown[] | null>(),
    /** user | claude | agent */
    speakerKind: text("speaker_kind").notNull().default("user"),
    /** Rendered entity display cards; null when the message has none. */
    cards: jsonb("cards").$type<unknown[] | null>(),
    /** Emoji reactions on this message; null when none. */
    reactions: jsonb("reactions").$type<unknown[] | null>(),
    /** Message this one replies to (quoted reply). Null when not a reply. */
    replyToMessageId: text("reply_to_message_id"),
    /** firm_chat | grok_handoff | proactive_routine */
    source: text("source").notNull().default("firm_chat"),
    /**
     * Who this message was sent to. Null on rows written before recipients
     * were stored. claude | webhook | user.
     */
    recipientKind: text("recipient_kind"),
    /** Webhook id when `recipient_kind` is webhook. Null otherwise. */
    recipientId: text("recipient_id"),
    /** Display name of the recipient at send time. */
    recipientName: text("recipient_name"),
    /** Null until the owner reads a proactive wake-up (or other unread row). */
    readAt: timestamp("read_at", { withTimezone: true }),
    /** Soft-delete — excluded from lists / DM last-assistant. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("chat_thread_messages_thread_created_idx").on(
      table.threadId,
      table.createdAt,
    ),
    index("chat_thread_messages_workspace_id_idx").on(table.workspaceId),
    index("chat_thread_messages_thread_unread_idx")
      .on(table.threadId, table.readAt)
      .where(sql`${table.deletedAt} is null and ${table.readAt} is null`),
    index("chat_thread_messages_thread_recipient_idx").on(
      table.threadId,
      table.recipientKind,
      table.recipientId,
    ),
  ],
);

export type DbChatThreadMessage = typeof chatThreadMessages.$inferSelect;

/** Shell chat file attachments (Spaces/R2; REST only — not PowerSync). */
export const chatThreadAttachments = pgTable(
  "chat_thread_attachments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /** Null until the upload is linked to a posted message. */
    messageId: text("message_id").references(() => chatThreadMessages.id, {
      onDelete: "set null",
    }),
    storageKey: text("storage_key").notNull(),
    originalFilename: text("original_filename").notNull().default(""),
    contentType: text("content_type")
      .notNull()
      .default("application/octet-stream"),
    byteSize: integer("byte_size").notNull().default(0),
    checksum: text("checksum"),
    contentEtag: text("content_etag"),
    /** image | pdf | file */
    kind: text("kind").notNull().default("file"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("chat_thread_attachments_workspace_id_idx").on(table.workspaceId),
    index("chat_thread_attachments_thread_id_idx").on(table.threadId),
    index("chat_thread_attachments_message_id_idx").on(table.messageId),
  ],
);

export type DbChatThreadAttachment = typeof chatThreadAttachments.$inferSelect;

export const chatWebhookEvents = pgTable(
  "chat_webhook_events",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    deliveryId: text("delivery_id").notNull(),
    eventType: text("event_type"),
    processedAt: timestamp("processed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("chat_webhook_events_delivery_uidx").on(table.deliveryId),
    index("chat_webhook_events_workspace_id_idx").on(table.workspaceId),
  ],
);

export type DbChatWebhookEvent = typeof chatWebhookEvents.$inferSelect;

/**
 * Moneybird portal invoice reminder ladder (Manual-send eligibility + R1–R3 schedule).
 * Survives cloud-core restarts; in-process Map is a cache hydrated on boot.
 */
export const moneybirdInvoiceReminderTracks = pgTable(
  "moneybird_invoice_reminder_tracks",
  {
    invoiceId: text("invoice_id").primaryKey(),
    eligibleFromManualSend: boolean("eligible_from_manual_send")
      .notNull()
      .default(false),
    lastStep: integer("last_step").notNull().default(0),
    sentAt1: timestamp("sent_at_1", { withTimezone: true }),
    sentAt2: timestamp("sent_at_2", { withTimezone: true }),
    sentAt3: timestamp("sent_at_3", { withTimezone: true }),
    dueAt2: timestamp("due_at_2", { withTimezone: true }),
    dueAt3: timestamp("due_at_3", { withTimezone: true }),
    locale: text("locale"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    /** When the portal invoice email was first sent / eligibility set. */
    portalInvoiceSentAt: timestamp("portal_invoice_sent_at", {
      withTimezone: true,
    }),
    /** AgentMail ids for the portal invoice email (1:1 activity → message). */
    portalInvoiceMessageId: text("portal_invoice_message_id"),
    portalInvoiceInboxId: text("portal_invoice_inbox_id"),
    /** Recipient email for the portal invoice send (activity label). */
    portalInvoiceTo: text("portal_invoice_to"),
    reminderMessageId1: text("reminder_message_id_1"),
    reminderInboxId1: text("reminder_inbox_id_1"),
    reminderTo1: text("reminder_to_1"),
    reminderMessageId2: text("reminder_message_id_2"),
    reminderInboxId2: text("reminder_inbox_id_2"),
    reminderTo2: text("reminder_to_2"),
    reminderMessageId3: text("reminder_message_id_3"),
    reminderInboxId3: text("reminder_inbox_id_3"),
    reminderTo3: text("reminder_to_3"),
    /** Last paid-reconcile Moneybird GET for this open track (fair rotation). */
    paidReconcileCheckedAt: timestamp("paid_reconcile_checked_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("moneybird_invoice_reminder_tracks_due_at_2_idx").on(table.dueAt2),
    index("moneybird_invoice_reminder_tracks_due_at_3_idx").on(table.dueAt3),
  ],
);

export type DbMoneybirdInvoiceReminderTrack =
  typeof moneybirdInvoiceReminderTracks.$inferSelect;

/**
 * Ralph → Remon bunq payment proposals (OS-167).
 * Twin/server-only — never PowerSync. Execute only after Remon chat approval.
 */
export const bunqPaymentProposals = pgTable(
  "bunq_payment_proposals",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    proposedByAgentId: text("proposed_by_agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    proposedByApiKeyId: text("proposed_by_api_key_id").references(
      () => apiKeys.id,
      { onDelete: "set null" },
    ),
    recipientName: text("recipient_name").notNull(),
    recipientIban: text("recipient_iban").notNull(),
    amountValue: text("amount_value").notNull(),
    amountCurrency: text("amount_currency").notNull(),
    memo: text("memo").notNull(),
    sourceMonetaryAccountId: text("source_monetary_account_id").notNull(),
    proposalHash: text("proposal_hash").notNull(),
    status: text("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    chatThreadId: text("chat_thread_id").references(() => chatThreads.id, {
      onDelete: "set null",
    }),
    chatMessageId: text("chat_message_id").references(
      () => chatThreadMessages.id,
      { onDelete: "set null" },
    ),
    approvedByUserId: text("approved_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    approvedAmountValue: text("approved_amount_value"),
    bunqPaymentId: text("bunq_payment_id"),
    executionError: text("execution_error"),
    paymentAttemptedAt: timestamp("payment_attempted_at", {
      withTimezone: true,
    }),
    /** Client create dedupe — not sent to bunq. */
    clientIdempotencyKey: text("client_idempotency_key").notNull(),
    /**
     * Official X-Bunq-Client-Idempotency-Key (UUID). Server-generated once per
     * proposal hash; reused only for the identical payment payload.
     */
    bunqIdempotencyKey: text("bunq_idempotency_key").notNull(),
    /**
     * OS-169 — Remon must explicitly acknowledge unknown outcome via the
     * dedicated ack endpoint before Approve & Pay / retry. Cleared when the
     * proposal re-enters needs_reconciliation.
     */
    unknownOutcomeAcknowledgedAt: timestamp(
      "unknown_outcome_acknowledged_at",
      { withTimezone: true },
    ),
    unknownOutcomeAcknowledgedByUserId: text(
      "unknown_outcome_acknowledged_by_user_id",
    ).references(() => users.id, { onDelete: "set null" }),
    /** Attribution (M2): which Access key approved / rejected. */
    approvedByApiKeyId: text("approved_by_api_key_id"),
    rejectedByUserId: text("rejected_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    rejectedByApiKeyId: text("rejected_by_api_key_id"),
    rejectedAt: timestamp("rejected_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("bunq_payment_proposals_workspace_client_idem_uidx").on(
      table.workspaceId,
      table.clientIdempotencyKey,
    ),
    uniqueIndex("bunq_payment_proposals_workspace_bunq_idem_uidx").on(
      table.workspaceId,
      table.bunqIdempotencyKey,
    ),
    index("bunq_payment_proposals_workspace_status_idx").on(
      table.workspaceId,
      table.status,
    ),
    index("bunq_payment_proposals_workspace_agent_idx").on(
      table.workspaceId,
      table.proposedByAgentId,
    ),
    index("bunq_payment_proposals_workspace_expires_idx").on(
      table.workspaceId,
      table.expiresAt,
    ),
  ],
);

export type DbBunqPaymentProposal = typeof bunqPaymentProposals.$inferSelect;

/**
 * Append-only audit trail of every bunq payment proposal transition (M2).
 * DB trigger blocks UPDATE and direct DELETE (see migration 0203).
 */
export const bunqPaymentProposalEvents = pgTable(
  "bunq_payment_proposal_events",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    proposalId: text("proposal_id").notNull(),
    /** created | approved | rejected | acknowledged | executed | failed | needs_reconciliation | expired | swept */
    eventType: text("event_type").notNull(),
    /** agent | owner_api_key | local_shell | system */
    actorKind: text("actor_kind").notNull(),
    actorUserId: text("actor_user_id"),
    actorApiKeyId: text("actor_api_key_id"),
    proposalHash: text("proposal_hash").notNull(),
    amountValue: text("amount_value").notNull(),
    amountCurrency: text("amount_currency").notNull(),
    statusFrom: text("status_from"),
    statusTo: text("status_to").notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("bunq_payment_proposal_events_proposal_idx").on(
      table.workspaceId,
      table.proposalId,
      table.createdAt,
    ),
  ],
);

export type DbBunqPaymentProposalEvent =
  typeof bunqPaymentProposalEvents.$inferSelect;

export const financialTransactionTombstones = pgTable(
  "financial_transaction_tombstones",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    bankAccountId: text("bank_account_id")
      .notNull()
      .references(() => bankAccounts.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    reason: text("reason").notNull(),
    matchedTransactionId: text("matched_transaction_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("financial_transaction_tombstones_account_fingerprint_unique").on(
      table.bankAccountId,
      table.fingerprint,
    ),
    index("financial_transaction_tombstones_matched_idx").on(
      table.matchedTransactionId,
    ),
  ],
);
