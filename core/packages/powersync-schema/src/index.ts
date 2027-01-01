import { column, Schema, Table } from "@powersync/common";

/**
 * Shared PowerSync client schema (Tier A/B metadata only).
 * No document bodies or PDF bytes — those are Tier D, fetched on demand.
 * See docs/03-data-model.md and docs/07-performance.md.
 */

const commonDates = {
  created_at: column.text,
  updated_at: column.text,
  deleted_at: column.text,
};

const projects = new Table(
  {
    key: column.text,
    name: column.text,
    summary: column.text,
    description: column.text,
    organization_id: column.text,
    area_id: column.text,
    area: column.text,
    start_date: column.text,
    due_date: column.text,
    icon: column.text,
    color: column.text,
    type: column.text,
    provider: column.text,
    category: column.text,
    github_repository: column.text,
    cloudflare_zone_id: column.text,
    penpot_project_id: column.text,
    local_path: column.text,
    development_path: column.text,
    production_path: column.text,
    local_working_directory: column.text,
    development_location: column.text,
    production_location: column.text,
    development: column.text,
    production: column.text,
    local_location: column.text,
    development_setup_status: column.text,
    development_setup_error: column.text,
    development_setup_updated_at: column.text,
    health_check_mode: column.text,
    health_check_domain: column.text,
    platform: column.text,
    service: column.text,
    hourly_rate_cents: column.integer,
    time_sync_provider: column.text,
    time_sync_project_id: column.text,
    budgets: column.text,
    label_ids: column.text,
    status: column.text,
    priority: column.integer,
    sort_order: column.integer,
    ...commonDates,
  },
  { indexes: { status: ["status"], organization: ["organization_id"], type: ["type"] } },
);

const tasks = new Table(
  {
    project_id: column.text,
    contact_id: column.text,
    assignee_id: column.text,
    related_contact_ids: column.text,
    related_organization_ids: column.text,
    linked_email_ids: column.text,
    label_ids: column.text,
    number: column.integer,
    title: column.text,
    description: column.text,
    status: column.text,
    priority: column.integer,
    sort_order: column.integer,
    due_date: column.text,
    due_end_date: column.text,
    follow_up_date: column.text,
    triaged_at: column.text,
    inbox: column.integer,
    support: column.integer,
    notification: column.integer,
    links: column.text,
    penpot_file_id: column.text,
    penpot_page_id: column.text,
    penpot_object_id: column.text,
    agent_chat_id: column.text,
    execution_location: column.text,
    execution_location_locked_at: column.text,
    agent_working_contact_id: column.text,
    agent_working_started_at: column.text,
    agent_working_label: column.text,
    agent_working_kind: column.text,
    linked_commit_shas: column.text,
    automate_completion: column.integer,
    auto_review_delivery_status: column.text,
    habit_id: column.text,
    completed_at: column.text,
    agent_created_at: column.text,
    agent_inbox_approved_at: column.text,
    inbox_updated_at: column.text,
    tracked_minutes: column.integer,
    tracked_duration_seconds: column.integer,
    ...commonDates,
  },
  {
    indexes: {
      status: ["status"],
      project: ["project_id"],
      contact: ["contact_id"],
      habit: ["habit_id"],
      support: ["support"],
      notification: ["notification"],
      // Hot list/calendar filters (OS-163 / audit #11).
      deleted_at: ["deleted_at"],
      inbox: ["inbox"],
      due_date: ["due_date"],
    },
  },
);

const documents = new Table(
  {
    type: column.text,
    project_id: column.text,
    parent_id: column.text,
    kind: column.text,
    icon: column.text,
    sort_order: column.integer,
    journal_date: column.text,
    path: column.text,
    title: column.text,
    storage_key: column.text,
    content_type: column.text,
    byte_size: column.integer,
    checksum: column.text,
    snippet: column.text,
    content_version: column.integer,
    content_etag: column.text,
    publish_status: column.text,
    publish_slug: column.text,
    seo_title: column.text,
    seo_description: column.text,
    audience: column.text,
    contact_ids: column.text,
    placement_folder_id: column.text,
    cover_storage_key: column.text,
    cover_content_type: column.text,
    tracked_minutes: column.integer,
    tracked_duration_seconds: column.integer,
    last_tracked_at: column.text,
    doc_key: column.text,
    properties: column.text,
    front_matter_valid: column.integer,
    ...commonDates,
  },
  {
    indexes: {
      type: ["type"],
      project: ["project_id"],
      parent: ["parent_id"],
      // Journal / soft-delete filters (OS-163 / audit #11).
      journal_date: ["journal_date"],
      deleted_at: ["deleted_at"],
    },
  },
);

const organizations = new Table({
  number: column.integer,
  key: column.text,
  name: column.text,
  summary: column.text,
  phone: column.text,
  email: column.text,
  emails: column.text,
  phones: column.text,
  website: column.text,
  address: column.text,
  city: column.text,
  postal_code: column.text,
  country: column.text,
  region: column.text,
  latitude: column.real,
  longitude: column.real,
  size: column.text,
  social_accounts: column.text,
  chamber_of_commerce: column.text,
  tax_number: column.text,
  avatar_storage_key: column.text,
  avatar_content_type: column.text,
  sort_order: column.integer,
  notes: column.text,
  moneybird_contact_id: column.text,
  ...commonDates,
});

const contacts = new Table(
  {
    number: column.integer,
    key: column.text,
    organization_id: column.text,
    name: column.text,
    first_name: column.text,
    last_name: column.text,
    email: column.text,
    emails: column.text,
    title: column.text,
    summary: column.text,
    avatar_storage_key: column.text,
    avatar_content_type: column.text,
    portal_avatar_storage_key: column.text,
    portal_avatar_content_type: column.text,
    sort_order: column.integer,
    phone: column.text,
    phones: column.text,
    role: column.text,
    notes: column.text,
    address: column.text,
    city: column.text,
    postal_code: column.text,
    country: column.text,
    region: column.text,
    timezone: column.text,
    latitude: column.real,
    longitude: column.real,
    social_accounts: column.text,
    facebook_messenger_id: column.text,
    telegram_chat_id: column.text,
    x_user_id: column.text,
    birthday: column.text,
    languages: column.text,
    portal_username: column.text,
    // portal_password_hash stays server-only — never in the client schema.
    portal_settings: column.text,
    ...commonDates,
  },
  { indexes: { organization: ["organization_id"] } },
);

const letters = new Table(
  {
    number: column.integer,
    project_id: column.text,
    organization_id: column.text,
    contact_id: column.text,
    title: column.text,
    icon: column.text,
    context: column.text,
    status: column.text,
    due_date: column.text,
    received_date: column.text,
    direction: column.text,
    storage_key: column.text,
    original_filename: column.text,
    content_type: column.text,
    byte_size: column.integer,
    checksum: column.text,
    content_etag: column.text,
    source_document_id: column.text,
    source_content_version: column.integer,
    export_settings: column.text,
    sort_order: column.integer,
    ...commonDates,
  },
  {
    indexes: {
      project: ["project_id"],
      organization: ["organization_id"],
      contact: ["contact_id"],
    },
  },
);

const workspace_settings = new Table({
  settings: column.text,
  updated_at: column.text,
});

const areas = new Table({
  name: column.text,
  parent: column.text,
  icon: column.text,
  color: column.text,
  sort_order: column.integer,
  ...commonDates,
});

const avatars = new Table({
  entity_type: column.text,
  entity_id: column.text,
  content_type: column.text,
  byte_size: column.integer,
  checksum: column.text,
  content_etag: column.text,
  created_at: column.text,
  updated_at: column.text,
});

const mentions = new Table({
  user_id: column.text,
  source_type: column.text,
  source_id: column.text,
  excerpt: column.text,
  read_at: column.text,
  created_at: column.text,
});

const bank_accounts = new Table({
  key: column.text,
  name: column.text,
  iban_or_mask: column.text,
  currency: column.text,
  type: column.text,
  avatar_storage_key: column.text,
  avatar_content_type: column.text,
  color: column.text,
  moneybird_financial_account_id: column.text,
  moneybird_last_synced_at: column.text,
  sort_order: column.integer,
  ...commonDates,
});

const financial_categories = new Table(
  {
    name: column.text,
    parent_id: column.text,
    kind: column.text,
    listing: column.text,
    icon: column.text,
    budget_cents: column.integer,
    sort_order: column.integer,
    ...commonDates,
  },
  { indexes: { parent: ["parent_id"] } },
);

const financial_goals = new Table({
  name: column.text,
  listing: column.text,
  icon: column.text,
  goal_amount_cents: column.integer,
  start_date: column.text,
  end_date: column.text,
  contribution_cents: column.integer,
  saving_mode: column.text,
  sort_order: column.integer,
  ...commonDates,
});

const financial_recurrings = new Table({
  name: column.text,
  icon: column.text,
  category_id: column.text,
  amount_cents: column.integer,
  next_date: column.text,
  archived: column.integer,
  sort_order: column.integer,
  ...commonDates,
});

const cashflow_planner_entries = new Table({
  entry_type: column.text,
  name: column.text,
  amount_cents: column.integer,
  due_date: column.text,
  group_label: column.text,
  sort_order: column.integer,
  ...commonDates,
});

const habits = new Table({
  title: column.text,
  icon: column.text,
  description: column.text,
  project_id: column.text,
  cadence: column.text,
  cadence_anchor_ymd: column.text,
  sort_order: column.integer,
  ...commonDates,
});

/** Email thread metadata — no AgentMail bodies. No soft-delete column. */
const email_threads = new Table(
  {
    inbox_id: column.text,
    thread_key: column.text,
    number: column.integer,
    organization_id: column.text,
    contact_id: column.text,
    assignee_id: column.text,
    project_id: column.text,
    message_parties: column.text,
    label_ids: column.text,
    /** Null = never chosen; fall back to message_parties. */
    related_contact_ids: column.text,
    status: column.text,
    priority: column.integer,
    due_date: column.text,
    inbox_updated_at: column.text,
    last_processed_inbound_message_id: column.text,
    last_processed_inbound_at: column.text,
    created_at: column.text,
    updated_at: column.text,
  },
  {
    indexes: {
      inbox_thread: ["inbox_id", "thread_key"],
      assignee: ["assignee_id"],
      due_date: ["due_date"],
    },
  },
);

/** Internal notes on email threads (not AgentMail). */
const email_thread_comments = new Table(
  {
    email_thread_id: column.text,
    body: column.text,
    author: column.text,
    author_user_id: column.text,
    ...commonDates,
  },
  {
    indexes: {
      thread: ["email_thread_id"],
      author_user: ["author_user_id"],
      deleted_at: ["deleted_at"],
    },
  },
);

const meetings = new Table(
  {
    number: column.integer,
    title: column.text,
    summary: column.text,
    notes: column.text,
    transcription: column.text,
    recording_url: column.text,
    status: column.text,
    format: column.text,
    location: column.text,
    location_organization_id: column.text,
    project_id: column.text,
    organization_id: column.text,
    attendee_contact_ids: column.text,
    attendee_portal_emails: column.text,
    label_ids: column.text,
    start_at: column.text,
    end_at: column.text,
    tracked_minutes: column.integer,
    tracked_duration_seconds: column.integer,
    external_calendar_event_id: column.text,
    inbox_updated_at: column.text,
    sort_order: column.integer,
    ...commonDates,
  },
  {
    indexes: {
      start_at: ["start_at"],
      deleted_at: ["deleted_at"],
    },
  },
);

const task_comments = new Table(
  {
    task_id: column.text,
    parent_comment_id: column.text,
    author_user_id: column.text,
    author_contact_id: column.text,
    author_email: column.text,
    body: column.text,
    visibility: column.text,
    author_side: column.text,
    email_message_id: column.text,
    email_direction: column.text,
    email_sender: column.text,
    occurred_at: column.text,
    imported_at: column.text,
    imported_by_contact_id: column.text,
    imported_by_actor: column.text,
    resolved_at: column.text,
    ...commonDates,
  },
  { indexes: { task: ["task_id"], parent: ["parent_comment_id"] } },
);

/** System activity rows (status/assignee/timer/agent/comment) — Tier A metadata. */
const task_activities = new Table(
  {
    task_id: column.text,
    type: column.text,
    actor_user_id: column.text,
    actor_contact_id: column.text,
    actor_email: column.text,
    actor_name: column.text,
    /** JSON object stored as text (same as tasks.links). */
    data: column.text,
    body: column.text,
    parent_id: column.text,
    resolved_at: column.text,
    created_at: column.text,
    updated_at: column.text,
    deleted_at: column.text,
  },
  { indexes: { task: ["task_id"], type: ["type"], parent: ["parent_id"] } },
);

/** Polymorphic tracked-time ledger — Tier A metadata (download-only). */
const time_entries = new Table(
  {
    entity_type: column.text,
    entity_id: column.text,
    actor_user_id: column.text,
    actor_contact_id: column.text,
    started_at: column.text,
    ended_at: column.text,
    duration_seconds: column.integer,
    source: column.text,
    note: column.text,
    project_id: column.text,
    organization_id: column.text,
    label_ids: column.text,
    legacy_start_activity_id: column.text,
    ...commonDates,
  },
  {
    indexes: {
      entity: ["entity_type", "entity_id"],
      project: ["project_id"],
      started: ["started_at"],
    },
  },
);

/** Document activity timeline (OS-202). */
const document_activities = new Table(
  {
    document_id: column.text,
    project_id: column.text,
    type: column.text,
    actor_kind: column.text,
    actor_user_id: column.text,
    actor_contact_id: column.text,
    actor_api_key_id: column.text,
    actor_name: column.text,
    occurred_at: column.text,
    data: column.text,
    client_event_id: column.text,
    created_at: column.text,
    updated_at: column.text,
    deleted_at: column.text,
  },
  { indexes: { document: ["document_id"], type: ["type"] } },
);

/** Full-text document versions for activity diffs (OS-204). */
const document_versions = new Table(
  {
    document_id: column.text,
    content_version: column.integer,
    content: column.text,
    actor_kind: column.text,
    actor_user_id: column.text,
    actor_contact_id: column.text,
    actor_name: column.text,
    created_at: column.text,
    updated_at: column.text,
    deleted_at: column.text,
  },
  { indexes: { document: ["document_id"], version: ["content_version"] } },
);

const pdf_export_brands = new Table(
  {
    scope_type: column.text,
    scope_id: column.text,
    brand: column.text,
    version: column.integer,
    updated_by_user_id: column.text,
    updated_by_contact_id: column.text,
    ...commonDates,
  },
  { indexes: { scope: ["scope_type", "scope_id"] } },
);

const pdf_export_document_settings = new Table(
  {
    document_id: column.text,
    project_id: column.text,
    settings: column.text,
    version: column.integer,
    updated_by_user_id: column.text,
    updated_by_contact_id: column.text,
    ...commonDates,
  },
  { indexes: { document: ["document_id"] } },
);

const contact_relationships = new Table(
  {
    from_contact_id: column.text,
    to_contact_id: column.text,
    type: column.text,
    note: column.text,
    ...commonDates,
  },
  {
    indexes: {
      from_contact: ["from_contact_id"],
      to_contact: ["to_contact_id"],
    },
  },
);

const crm_relationship_labels = new Table({
  side_a_label: column.text,
  side_a_slug: column.text,
  side_b_label: column.text,
  side_b_slug: column.text,
  color: column.text,
  sort_order: column.integer,
  ...commonDates,
});

const task_labels = new Table({
  name: column.text,
  description: column.text,
  color: column.text,
  is_group: column.integer,
  parent_id: column.text,
  time_sync_activity_id: column.text,
  last_used_at: column.text,
  sort_order: column.integer,
  ...commonDates,
});

const crm_groups = new Table({
  name: column.text,
  description: column.text,
  color: column.text,
  icon: column.text,
  sort_order: column.integer,
  ...commonDates,
});

const crm_group_members = new Table(
  {
    group_id: column.text,
    subject_type: column.text,
    subject_id: column.text,
    ...commonDates,
  },
  {
    indexes: {
      group: ["group_id"],
      subject: ["subject_type", "subject_id"],
    },
  },
);

/** Note bodies capped Tier A; meeting rows are pointers only. */
const crm_activities = new Table(
  {
    subject_type: column.text,
    subject_id: column.text,
    kind: column.text,
    body: column.text,
    body_preview: column.text,
    meeting_id: column.text,
    occurred_at: column.text,
    created_by: column.text,
    ...commonDates,
  },
  {
    indexes: {
      subject: ["subject_type", "subject_id"],
      meeting: ["meeting_id"],
    },
  },
);

export const appSchema = new Schema({
  projects,
  tasks,
  task_labels,
  documents,
  organizations,
  contacts,
  letters,
  workspace_settings,
  areas,
  avatars,
  mentions,
  bank_accounts,
  financial_categories,
  financial_goals,
  financial_recurrings,
  cashflow_planner_entries,
  habits,
  email_threads,
  email_thread_comments,
  meetings,
  task_comments,
  task_activities,
  time_entries,
  document_activities,
  document_versions,
  pdf_export_brands,
  pdf_export_document_settings,
  contact_relationships,
  crm_relationship_labels,
  crm_groups,
  crm_group_members,
  crm_activities,
});

export type UploadEntry = {
  table: string;
  op: "PUT" | "PATCH" | "DELETE";
  id: string;
  data?: Record<string, unknown>;
};

export function mapCrudBatch(
  crud: Array<{
    table: string;
    op: "PUT" | "PATCH" | "DELETE";
    id: string;
    opData?: Record<string, unknown>;
  }>,
): UploadEntry[] {
  return crud.map((entry) => {
    let data = entry.opData;
    // Portal password hashes are server-only (not in client schema). Strip any
    // leftover local column from older SQLite DBs so uploads cannot clobber.
    if (entry.table === "contacts" && data && "portal_password_hash" in data) {
      const { portal_password_hash: _hash, ...rest } = data;
      data = rest;
    }
    return {
      table: entry.table,
      op: entry.op,
      id: entry.id,
      ...(data && Object.keys(data).length > 0 ? { data } : {}),
    };
  });
}

export function powerSyncMutationId(
  deviceId: string,
  crud: Array<{ clientId: number }>,
) {
  return `ps:${deviceId}:${crud[0]?.clientId ?? 0}:${crud.at(-1)?.clientId ?? 0}`;
}
