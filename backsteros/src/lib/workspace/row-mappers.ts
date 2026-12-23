import type {
  Contact as ApiContact,
  Document as ApiDocument,
  Letter as ApiLetter,
  Organization as ApiOrganization,
  Project as ApiProject,
  Meeting as ApiMeeting,
  Task as ApiTask,
  TaskLink,
} from "@backsteros/contracts";
import {
  coerceContactLanguages,
  normalizeMeetingAttendeePortalEmails,
  normalizeOrganizationEmailsInput,
  normalizeOrganizationPhonesInput,
  projectChannelMemberIds,
} from "@backsteros/contracts";
import type {
  ContactListItem,
  KnowledgeListItem,
  LetterListItem,
  MeetingListItem,
  OrganizationListItem,
  ProjectOverviewRowProject,
  TaskItemRowTask,
} from "@backsteros/ui";
import {
  coerceTaskDisplayNumber,
  normalizeContactSocialAccounts,
} from "@backsteros/ui";

export function parseStringIdArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter(
      (id): id is string => typeof id === "string" && id.trim().length > 0,
    );
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        );
      }
    } catch {
      return [];
    }
  }
  return [];
}

export function parseMeetingAttendeeContactIdsFromRow(
  row: Record<string, unknown>,
): string[] {
  return parseStringIdArray(
    row.attendee_contact_ids ?? row.attendeeContactIds,
  );
}

export function parseMeetingAttendeePortalEmailsFromRow(
  row: Record<string, unknown>,
): MeetingListItem["attendeePortalEmails"] {
  return normalizeMeetingAttendeePortalEmails(
    row.attendee_portal_emails ?? row.attendeePortalEmails,
  );
}

const SQLITE_BOOL_KEYS = new Set([
  "inbox",
  "support",
  "notification",
  "front_matter_valid",
]);

export function snakeRow(row: Record<string, unknown>) {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    output[
      key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
    ] = SQLITE_BOOL_KEYS.has(key) ? Boolean(value) : value;
  }
  return output;
}

export function asEpoch(value: string | null | undefined): number | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

/**
 * Normalize a live/workspace due date (epoch, Date, or ISO) to epoch ms.
 * Explicit `null` stays `null` — callers must not fall back to a stale snapshot.
 */
export function dueDateValueToEpochMs(
  value: number | Date | string | null | undefined,
): number | null {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return asEpoch(value);
}

export function parseTaskLinks(value: unknown): TaskLink[] {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (item): item is TaskLink =>
      item != null &&
      typeof item === "object" &&
      typeof (item as { id?: unknown }).id === "string" &&
      typeof (item as { url?: unknown }).url === "string" &&
      typeof (item as { createdAt?: unknown }).createdAt === "string",
  );
}

const TERMINAL_TASK_STATUSES = new Set([
  "completed",
  "canceled",
  "duplicated",
]);

export function cloneTaskLinksForDuplicate(links: TaskLink[]): TaskLink[] {
  const createdAt = new Date().toISOString();
  return links.map((link) => ({
    id:
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    url: link.url,
    createdAt,
  }));
}

export function resolveDuplicateTaskStatus(source: ApiTask): string {
  if (!TERMINAL_TASK_STATUSES.has(source.status)) {
    return source.status;
  }
  if (source.inbox || (!source.projectId && !source.contactId)) {
    return "triage";
  }
  return "ready_to_start";
}

export function mapTask(
  task: ApiTask,
  projectsById: Map<string, ApiProject>,
  contactsById?: Map<string, { name?: string | null }>,
): TaskItemRowTask {
  const project = task.projectId
    ? projectsById.get(task.projectId) ?? null
    : null;
  const workingContactId = task.agentWorkingContactId ?? null;
  return {
    id: task.id,
    number: coerceTaskDisplayNumber(task.number) ?? 0,
    title: task.title,
    status: task.status,
    priority: task.priority,
    dueDate: asEpoch(task.dueDate),
    dueEndDate: asEpoch(task.dueEndDate ?? null),
    followUpDate: asEpoch(task.followUpDate ?? null),
    projectId: task.projectId,
    projectKey: project?.key ?? null,
    projectName: project?.name ?? null,
    contactId: task.contactId,
    assigneeId: task.assigneeId,
    relatedContactIds: parseStringIdArray(task.relatedContactIds),
    relatedOrganizationIds: parseStringIdArray(task.relatedOrganizationIds),
    linkedEmailIds: parseStringIdArray(task.linkedEmailIds),
    labelIds: parseStringIdArray(task.labelIds),
    sortOrder: task.sortOrder,
    updatedAt: asEpoch(task.updatedAt) ?? undefined,
    agentChatId: task.agentChatId ?? null,
    agentWorkingContactId: workingContactId,
    agentWorkingStartedAt: asEpoch(task.agentWorkingStartedAt ?? null),
    agentWorkingLabel: task.agentWorkingLabel ?? null,
    agentWorkingKind:
      task.agentWorkingKind === "working" ||
      task.agentWorkingKind === "reviewing"
        ? task.agentWorkingKind
        : workingContactId
          ? "working"
          : null,
    agentWorkingContactName:
      task.agentWorkingContactName ??
      (workingContactId
        ? (contactsById?.get(workingContactId)?.name ?? null)
        : null),
    linkedCommitShas: parseStringIdArray(task.linkedCommitShas),
    habitId: task.habitId ?? null,
    agentCreatedAt: asEpoch(task.agentCreatedAt),
    agentInboxApprovedAt: asEpoch(task.agentInboxApprovedAt),
    trackedMinutes: task.trackedMinutes ?? null,
    trackedDurationSeconds: task.trackedDurationSeconds ?? null,
    inboxUpdatedAt: asEpoch(task.inboxUpdatedAt),
    support: task.support ?? false,
    notification: task.notification ?? false,
    inbox: task.inbox ?? false,
  };
}

export function mapProject(project: ApiProject): ProjectOverviewRowProject & {
  organizationId?: string | null;
  type?: string;
  localPath?: string | null;
  developmentPath?: string | null;
  productionPath?: string | null;
  localWorkingDirectory?: string | null;
  developmentLocation?: string | null;
  productionLocation?: string | null;
  development?: {
    kind: "local" | "server";
    path: string;
    host?: string | null;
  } | null;
  production?: {
    server?: string | null;
    url?: string | null;
    deployMethod?: string | null;
    branch?: string | null;
    path?: string | null;
  } | null;
  channel?: {
    uri: string;
    name?: string | null;
    /** Grok Bot agent ids in the room. */
    members?: string[];
  } | null;
  leadAgentContactId?: string | null;
  channelStatus?: "inactive" | "connecting" | "needs_details" | "active" | null;
  channelStage?:
    | "looking_for_room"
    | "joining_room"
    | "creating_room"
    | "adding_users"
    | "finishing"
    | null;
  channelPendingLink?: string | null;
  channelRequestedAt?: string | null;
  localLocation?: string | null;
  developmentSetupStatus?: "pending" | "ready" | "failed" | null;
  developmentSetupError?: string | null;
  githubRepository?: string | null;
  cloudflareZoneId?: string | null;
  penpotProjectId?: string | null;
  provider?: string | null;
  category?: string | null;
  healthCheckMode?: "simple" | "advanced" | null;
  healthCheckDomain?: string | null;
  platform?: string | null;
  service?: string | null;
  hourlyRateCents?: number | null;
  budgets?: Array<{
    period: "monthly" | "weekly" | "quarterly";
    amountCents: number;
  }>;
} {
  const budgetsRaw = (project as { budgets?: unknown }).budgets;
  let budgets: Array<{
    period: "monthly" | "weekly" | "quarterly";
    amountCents: number;
  }> = [];
  if (Array.isArray(budgetsRaw)) {
    budgets = budgetsRaw.filter(
      (
        entry,
      ): entry is {
        period: "monthly" | "weekly" | "quarterly";
        amountCents: number;
      } =>
        entry != null &&
        typeof entry === "object" &&
        ((entry as { period?: unknown }).period === "monthly" ||
          (entry as { period?: unknown }).period === "weekly" ||
          (entry as { period?: unknown }).period === "quarterly") &&
        typeof (entry as { amountCents?: unknown }).amountCents === "number" &&
        Number.isFinite((entry as { amountCents: number }).amountCents) &&
        (entry as { amountCents: number }).amountCents > 0,
    );
  } else if (typeof budgetsRaw === "string" && budgetsRaw.trim()) {
    try {
      const parsed = JSON.parse(budgetsRaw) as unknown;
      if (Array.isArray(parsed)) {
        budgets = parsed.filter(
          (
            entry,
          ): entry is {
            period: "monthly" | "weekly" | "quarterly";
            amountCents: number;
          } =>
            entry != null &&
            typeof entry === "object" &&
            ((entry as { period?: unknown }).period === "monthly" ||
              (entry as { period?: unknown }).period === "weekly" ||
              (entry as { period?: unknown }).period === "quarterly") &&
            typeof (entry as { amountCents?: unknown }).amountCents ===
              "number" &&
            Number.isFinite((entry as { amountCents: number }).amountCents) &&
            (entry as { amountCents: number }).amountCents > 0,
        );
      }
    } catch {
      budgets = [];
    }
  }

  const hourlyRaw = (project as { hourlyRateCents?: unknown }).hourlyRateCents;
  let hourlyRateCents: number | null = null;
  if (typeof hourlyRaw === "number" && Number.isFinite(hourlyRaw)) {
    hourlyRateCents = Math.max(0, Math.round(hourlyRaw));
  } else if (typeof hourlyRaw === "string" && hourlyRaw.trim()) {
    const parsed = Number(hourlyRaw);
    if (Number.isFinite(parsed)) {
      hourlyRateCents = Math.max(0, Math.round(parsed));
    }
  }

  const parseLocationObject = (value: unknown): Record<string, unknown> | null => {
    if (value == null) return null;
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    if (typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return null;
  };

  const developmentRaw = parseLocationObject(
    (project as { development?: unknown }).development,
  );
  const development =
    developmentRaw &&
    (developmentRaw.kind === "local" || developmentRaw.kind === "server") &&
    typeof developmentRaw.path === "string" &&
    developmentRaw.path.trim()
      ? {
          kind: developmentRaw.kind as "local" | "server",
          path: developmentRaw.path.trim(),
          host:
            typeof developmentRaw.host === "string" && developmentRaw.host.trim()
              ? developmentRaw.host.trim()
              : null,
        }
      : ((project as { development?: null }).development ?? null);

  const productionRaw = parseLocationObject(
    (project as { production?: unknown }).production,
  );
  const production = productionRaw
    ? {
        server:
          typeof productionRaw.server === "string" ? productionRaw.server : null,
        url: typeof productionRaw.url === "string" ? productionRaw.url : null,
        deployMethod:
          typeof productionRaw.deployMethod === "string"
            ? productionRaw.deployMethod
            : null,
        branch:
          typeof productionRaw.branch === "string" ? productionRaw.branch : null,
        path: typeof productionRaw.path === "string" ? productionRaw.path : null,
      }
    : ((project as { production?: null }).production ?? null);

  return {
    id: project.id,
    key: project.key,
    name: project.name,
    status: project.status,
    priority: project.priority,
    areaId: project.areaId ?? null,
    area: project.area ?? null,
    type: project.type ?? "general",
    icon: project.icon ?? null,
    organizationId: project.organizationId ?? null,
    localPath:
      (project as { localPath?: string | null }).localPath ??
      project.localWorkingDirectory ??
      null,
    developmentPath:
      (project as { developmentPath?: string | null }).developmentPath ?? null,
    productionPath:
      (project as { productionPath?: string | null }).productionPath ??
      project.productionLocation ??
      null,
    localWorkingDirectory:
      (project as { localPath?: string | null }).localPath ??
      project.localWorkingDirectory ??
      null,
    developmentLocation:
      (project as { developmentPath?: string | null }).developmentPath ??
      project.developmentLocation ??
      null,
    productionLocation:
      (project as { productionPath?: string | null }).productionPath ??
      project.productionLocation ??
      null,
    development,
    production,
    leadAgentContactId: (() => {
      const raw =
        (project as { leadAgentContactId?: unknown }).leadAgentContactId ??
        (project as { lead_agent_contact_id?: unknown }).lead_agent_contact_id;
      return typeof raw === "string" && raw.trim() ? raw.trim() : null;
    })(),
    channel: (() => {
      const raw = (project as { channel?: unknown }).channel;
      if (raw == null) return null;
      const fromObject = (obj: {
        uri?: unknown;
        name?: string | null;
        members?: unknown;
      }) => {
        if (typeof obj?.uri !== "string") return null;
        const members = projectChannelMemberIds(obj);
        return {
          uri: obj.uri,
          name: obj.name ?? null,
          ...(members.length > 0 ? { members } : {}),
        };
      };
      if (typeof raw === "string") {
        try {
          return fromObject(JSON.parse(raw));
        } catch {
          return raw.trim() ? { uri: raw.trim(), name: null } : null;
        }
      }
      if (typeof raw === "object" && !Array.isArray(raw)) {
        return fromObject(raw);
      }
      return null;
    })(),
    channelStatus: (() => {
      const raw = (project as { channelStatus?: unknown; channel_status?: unknown })
        .channelStatus ??
        (project as { channel_status?: unknown }).channel_status;
      if (
        raw === "inactive" ||
        raw === "connecting" ||
        raw === "needs_details" ||
        raw === "active"
      ) {
        return raw;
      }
      return "inactive";
    })(),
    channelStage: (() => {
      const raw =
        (project as { channelStage?: unknown; channel_stage?: unknown })
          .channelStage ??
        (project as { channel_stage?: unknown }).channel_stage;
      if (
        raw === "looking_for_room" ||
        raw === "joining_room" ||
        raw === "creating_room" ||
        raw === "adding_users" ||
        raw === "finishing"
      ) {
        return raw;
      }
      return null;
    })(),
    channelPendingLink: (() => {
      const raw =
        (project as { channelPendingLink?: unknown }).channelPendingLink ??
        (project as { channel_pending_link?: unknown }).channel_pending_link;
      return typeof raw === "string" && raw.trim() ? raw.trim() : null;
    })(),
    channelRequestedAt: (() => {
      const raw =
        (project as { channelRequestedAt?: unknown }).channelRequestedAt ??
        (project as { channel_requested_at?: unknown }).channel_requested_at;
      return typeof raw === "string" && raw.trim() ? raw.trim() : null;
    })(),
    localLocation: project.localLocation ?? null,
    developmentSetupStatus: project.developmentSetupStatus ?? null,
    developmentSetupError: project.developmentSetupError ?? null,
    githubRepository: project.githubRepository ?? null,
    cloudflareZoneId: project.cloudflareZoneId ?? null,
    penpotProjectId: project.penpotProjectId ?? null,
    provider: project.provider ?? null,
    category: project.category ?? null,
    healthCheckMode: project.healthCheckMode ?? null,
    healthCheckDomain: project.healthCheckDomain ?? null,
    platform: project.platform ?? null,
    service: project.service ?? null,
    hourlyRateCents,
    budgets,
    startDate: asEpoch(project.startDate),
    dueDate: asEpoch(project.dueDate),
    sortOrder: project.sortOrder,
    taskProgress: { total: 0, completed: 0 },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function parseDocumentProperties(
  value: unknown,
): Record<string, unknown> | null {
  if (isPlainObject(value)) return value;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

export function mapDocument(document: ApiDocument): KnowledgeListItem {
  const contactIdsRaw = (document as { contactIds?: unknown }).contactIds;
  let contactIds: string[] | null = null;
  if (Array.isArray(contactIdsRaw)) {
    contactIds = contactIdsRaw.filter((id): id is string => typeof id === "string");
  } else if (typeof contactIdsRaw === "string" && contactIdsRaw.trim()) {
    try {
      const parsed = JSON.parse(contactIdsRaw) as unknown;
      if (Array.isArray(parsed)) {
        contactIds = parsed.filter((id): id is string => typeof id === "string");
      }
    } catch {
      contactIds = null;
    }
  }

  const contentVersion =
    typeof document.contentVersion === "number" &&
    Number.isFinite(document.contentVersion)
      ? document.contentVersion
      : 1;

  return {
    id: document.id,
    title: document.title,
    path: document.path,
    kind: document.kind,
    parentId: document.parentId,
    sortOrder: document.sortOrder,
    icon: document.icon,
    updatedAt: asEpoch(document.updatedAt),
    projectId: document.projectId,
    publishStatus: document.publishStatus ?? "concept",
    publishSlug: document.publishSlug ?? null,
    seoTitle: document.seoTitle ?? null,
    seoDescription: document.seoDescription ?? null,
    audience: document.audience ?? "group",
    contactIds,
    placementFolderId: document.placementFolderId ?? null,
    coverStorageKey: document.coverStorageKey ?? null,
    coverContentType: document.coverContentType ?? null,
    trackedDurationSeconds: document.trackedDurationSeconds ?? null,
    trackedMinutes: document.trackedMinutes ?? null,
    lastTrackedAt: asEpoch(document.lastTrackedAt ?? null),
    docKey: document.docKey ?? null,
    properties: parseDocumentProperties(document.properties),
    frontMatterValid: document.frontMatterValid ?? true,
    contentVersion,
  };
}

export function mapLetter(
  letter: ApiLetter,
  projectsById: Map<string, ApiProject>,
): LetterListItem {
  const project = letter.projectId
    ? projectsById.get(letter.projectId) ?? null
    : null;
  return {
    id: letter.id,
    title: letter.title,
    number: letter.number ?? 0,
    status: letter.status,
    sortOrder: letter.sortOrder,
    projectId: letter.projectId,
    projectKey: project?.key ?? null,
    organizationId: letter.organizationId,
    contactId: letter.contactId,
    dueDate: letter.dueDate ? new Date(letter.dueDate).getTime() : null,
  };
}

export function mapMeeting(
  meeting: ApiMeeting,
  projectsById: Map<string, ApiProject>,
): MeetingListItem {
  const meetingRow = meeting as unknown as Record<string, unknown>;
  const attendeeContactIds = Array.isArray(meeting.attendeeContactIds)
    ? meeting.attendeeContactIds
    : parseMeetingAttendeeContactIdsFromRow(meetingRow);
  const attendeePortalEmails =
    meeting.attendeePortalEmails !== undefined
      ? normalizeMeetingAttendeePortalEmails(meeting.attendeePortalEmails)
      : parseMeetingAttendeePortalEmailsFromRow(meetingRow);
  const labelIds = Array.isArray(meeting.labelIds)
    ? meeting.labelIds
    : parseStringIdArray(meetingRow.label_ids ?? meetingRow.labelIds);
  const project = meeting.projectId
    ? projectsById.get(meeting.projectId) ?? null
    : null;
  return {
    id: meeting.id,
    number: meeting.number,
    title: meeting.title,
    summary: meeting.summary ?? null,
    notes: meeting.notes ?? null,
    transcription: meeting.transcription ?? null,
    recordingUrl:
      typeof meeting.recordingUrl === "string"
        ? meeting.recordingUrl
        : typeof meetingRow.recording_url === "string"
          ? meetingRow.recording_url
          : null,
    status: meeting.status,
    format: meeting.format ?? "video_call",
    location: meeting.location ?? null,
    locationOrganizationId: meeting.locationOrganizationId ?? null,
    projectId: meeting.projectId ?? null,
    projectName: project?.name ?? null,
    organizationId: meeting.organizationId ?? null,
    attendeeContactIds,
    attendeePortalEmails,
    labelIds,
    startAt: meeting.startAt,
    endAt: meeting.endAt,
    trackedMinutes: meeting.trackedMinutes ?? null,
    trackedDurationSeconds: meeting.trackedDurationSeconds ?? null,
    externalCalendarEventId: meeting.externalCalendarEventId ?? null,
    createdAt: meeting.createdAt ?? null,
  };
}

function normalizeLabeledContactEntries<TField extends string>(
  raw: unknown,
  valueKeys: readonly TField[],
): Array<{ label: "personal" | "work" | "other" } & Record<TField, string>> {
  let entries: unknown = raw ?? [];
  if (typeof entries === "string") {
    try {
      entries = JSON.parse(entries) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(entries)) return [];
  const out: Array<
    { label: "personal" | "work" | "other" } & Record<TField, string>
  > = [];
  for (const entry of entries) {
    let value = "";
    let label: "personal" | "work" | "other" = "other";
    if (typeof entry === "string") {
      value = entry.trim();
    } else if (entry != null && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      for (const key of valueKeys) {
        const candidate = String(record[key] ?? "").trim();
        if (candidate) {
          value = candidate;
          break;
        }
      }
      const rawLabel = String(record.label ?? "")
        .trim()
        .toLowerCase();
      if (
        rawLabel === "personal" ||
        rawLabel === "work" ||
        rawLabel === "other"
      ) {
        label = rawLabel;
      }
    }
    if (!value) continue;
    out.push({
      label,
      [valueKeys[0]!]: value,
    } as { label: "personal" | "work" | "other" } & Record<TField, string>);
  }
  return out;
}

export function mapContact(
  contact: ApiContact,
  organizationsById: Map<string, ApiOrganization>,
): ContactListItem {
  const organization = contact.organizationId
    ? organizationsById.get(contact.organizationId) ?? null
    : null;
  const emails = normalizeLabeledContactEntries(contact.emails as unknown, [
    "address",
    "email",
  ] as const).map((entry) => ({
    label: entry.label,
    address: entry.address,
  }));
  const phones = normalizeLabeledContactEntries(
    (contact as { phones?: unknown }).phones,
    ["number", "phone"] as const,
  ).map((entry) => ({
    label: entry.label,
    number: entry.number,
  }));
  const languagesRaw = (contact as { languages?: unknown }).languages;
  let languagesParsed: unknown = languagesRaw ?? [];
  if (typeof languagesParsed === "string") {
    try {
      languagesParsed = JSON.parse(languagesParsed) as unknown;
    } catch {
      languagesParsed = [];
    }
  }
  const languages = coerceContactLanguages(
    Array.isArray(languagesParsed) ? languagesParsed : [],
  );
  const socialAccounts = normalizeContactSocialAccounts(
    (contact as { socialAccounts?: unknown }).socialAccounts,
  );
  const portalSettingsRaw = (contact as { portalSettings?: unknown }).portalSettings;
  let portalSettingsParsed: unknown = portalSettingsRaw ?? null;
  if (typeof portalSettingsParsed === "string") {
    try {
      portalSettingsParsed = JSON.parse(portalSettingsParsed) as unknown;
    } catch {
      portalSettingsParsed = null;
    }
  }
  return {
    id: contact.id,
    name: contact.name,
    firstName: contact.firstName ?? undefined,
    lastName: contact.lastName ?? undefined,
    number: contact.number ?? undefined,
    key: contact.key ?? undefined,
    organizationId: contact.organizationId ?? undefined,
    organizationName: organization?.name,
    email: contact.email ?? null,
    emails,
    phone: contact.phone ?? null,
    phones,
    title: contact.title ?? null,
    address: contact.address ?? null,
    city: contact.city ?? null,
    postalCode: contact.postalCode ?? null,
    region: (contact as { region?: string | null }).region ?? null,
    timezone: (contact as { timezone?: string | null }).timezone ?? null,
    country: contact.country ?? null,
    avatarStorageKey: contact.avatarStorageKey ?? null,
    portalAvatarStorageKey:
      (contact as { portalAvatarStorageKey?: string | null })
        .portalAvatarStorageKey ?? null,
    avatarUpdatedAt: asEpoch(contact.updatedAt),
    updatedAt: asEpoch(contact.updatedAt),
    birthday: contact.birthday ?? null,
    languages,
    portalUsername:
      (contact as { portalUsername?: string | null }).portalUsername ?? null,
    // Hash never reaches the client; REST exposes portalPasswordSet only.
    portalPasswordSet: Boolean(
      (contact as { portalPasswordSet?: boolean }).portalPasswordSet,
    ),
    portalSettings:
      portalSettingsParsed &&
      typeof portalSettingsParsed === "object" &&
      !Array.isArray(portalSettingsParsed)
        ? (portalSettingsParsed as ContactListItem["portalSettings"])
        : null,
    socialAccounts: socialAccounts.length > 0 ? socialAccounts : null,
    facebookMessengerId:
      (contact as { facebookMessengerId?: string | null })
        .facebookMessengerId ?? null,
    xUserId:
      (contact as { xUserId?: string | null }).xUserId ?? null,
  };
}

export function mapOrganization(org: ApiOrganization): OrganizationListItem {
  const emails = normalizeOrganizationEmailsInput({
    email: org.email,
    emails: org.emails,
  }).emails;
  const phones = normalizeOrganizationPhonesInput({
    phone: org.phone,
    phones: org.phones,
  }).phones;
  return {
    id: org.id,
    name: org.name,
    number: org.number ?? undefined,
    key: org.key ?? undefined,
    avatarStorageKey: org.avatarStorageKey ?? null,
    avatarUpdatedAt: asEpoch(org.updatedAt),
    updatedAt: asEpoch(org.updatedAt),
    moneybirdContactId: org.moneybirdContactId ?? null,
    email: org.email ?? null,
    emails: emails.length > 0 ? emails : null,
    phone: org.phone ?? null,
    phones: phones.length > 0 ? phones : null,
    website: org.website ?? null,
    address: org.address ?? null,
    city: org.city ?? null,
    postalCode: org.postalCode ?? null,
    region: org.region ?? null,
    country: org.country ?? null,
  };
}
