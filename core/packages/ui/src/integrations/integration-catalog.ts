/** Workspace integrations shown on Settings → Integrations. */
export type WorkspaceIntegrationId =
  | "cursor"
  | "github"
  | "transip"
  | "cloudflare"
  | "moneybird"
  | "stripe"
  | "mapbox"
  | "brandfetch"
  | "chatwoot"
  | "google-calendar"
  | "google-drive"
  | "email"
  | "social"
  | "whoop"
  | "auto-review";

export type WorkspaceIntegrationMeta = {
  id: WorkspaceIntegrationId;
  title: string;
  description: string;
  /** Host used for Google s2 favicon (integrations-03 pattern). */
  faviconHost: string;
};

export const WORKSPACE_INTEGRATIONS: WorkspaceIntegrationMeta[] = [
  {
    id: "cursor",
    title: "Cursor",
    description: "Use Cursor with Backsteros",
    faviconHost: "cursor.com",
  },
  {
    id: "github",
    title: "GitHub",
    description: "Personal access token for commits and pull requests",
    faviconHost: "github.com",
  },
  {
    id: "transip",
    title: "TransIP",
    description: "Access token for Catalog Domains sync",
    faviconHost: "transip.nl",
  },
  {
    id: "cloudflare",
    title: "Cloudflare",
    description: "API token for DNS zone matching on Catalog Domains",
    faviconHost: "cloudflare.com",
  },
  {
    id: "moneybird",
    title: "Moneybird",
    description: "Sales invoices and bookkeeping for Finance",
    faviconHost: "moneybird.com",
  },
  {
    id: "stripe",
    title: "Stripe",
    description: "Balance transactions for Finance",
    faviconHost: "stripe.com",
  },
  {
    id: "mapbox",
    title: "Mapbox",
    description: "Geocode addresses and show location maps",
    faviconHost: "mapbox.com",
  },
  {
    id: "brandfetch",
    title: "Brandfetch",
    description: "Organization logos for CardDAV and company cards",
    faviconHost: "brandfetch.com",
  },
  {
    id: "chatwoot",
    title: "Chatwoot",
    description: "Website chat inbox for Communication → Chat",
    faviconHost: "chatwoot.com",
  },
  {
    id: "google-calendar",
    title: "Google Calendar",
    description: "Read-only sync of Google Calendar events into the agenda",
    faviconHost: "calendar.google.com",
  },
  {
    id: "google-drive",
    title: "Google Drive",
    description: "Pick and stream meeting recordings from Drive",
    faviconHost: "drive.google.com",
  },
  {
    id: "email",
    title: "E-mail",
    description: "AgentMail inboxes for incoming messages in Inbox",
    faviconHost: "agentmail.to",
  },
  {
    id: "social",
    title: "Zernio Social",
    description: "Owned social accounts (publish, comments, DMs) via adapter",
    faviconHost: "zernio.com",
  },
  {
    id: "whoop",
    title: "Whoop",
    description: "Recovery, sleep, and strain data for journal entries",
    faviconHost: "whoop.com",
  },
  {
    id: "auto-review",
    title: "Auto-review webhook",
    description: "Signed webhook to Sander when Automate completion tasks hit In Review",
    faviconHost: "x.ai",
  },
];

const INTEGRATION_IDS = new Set<string>(
  WORKSPACE_INTEGRATIONS.map((entry) => entry.id),
);

export function isWorkspaceIntegrationId(
  value: string,
): value is WorkspaceIntegrationId {
  return INTEGRATION_IDS.has(value);
}

export function getWorkspaceIntegrationMeta(
  id: WorkspaceIntegrationId,
): WorkspaceIntegrationMeta {
  return (
    WORKSPACE_INTEGRATIONS.find((entry) => entry.id === id) ??
    WORKSPACE_INTEGRATIONS[0]!
  );
}

/** Workspace settings key for per-integration enable toggles. */
export const INTEGRATION_ENABLED_SETTINGS_KEY = "integrationEnabled";

export type IntegrationEnabledMap = Partial<
  Record<WorkspaceIntegrationId, boolean>
>;

export function parseIntegrationEnabledMap(
  settings: Record<string, unknown> | null | undefined,
): IntegrationEnabledMap {
  const raw = settings?.[INTEGRATION_ENABLED_SETTINGS_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const next: IntegrationEnabledMap = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isWorkspaceIntegrationId(key) || typeof value !== "boolean") continue;
    next[key] = value;
  }
  return next;
}

export function isIntegrationEnabled(
  map: IntegrationEnabledMap,
  id: WorkspaceIntegrationId,
): boolean {
  return map[id] !== false;
}
