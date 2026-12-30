/**
 * Thin Kimai API client. Auth: a personal API token as a Bearer header.
 * @see https://www.kimai.org/documentation/rest-api.html
 */

export class KimaiApiError extends Error {
  constructor(
    /** HTTP status, or null when no usable response came back. */
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "KimaiApiError";
  }
}

export type KimaiCredentials = {
  /** Server origin without a trailing slash, e.g. `https://time.example.com`. */
  baseUrl: string;
  apiToken: string;
};

export type KimaiUser = {
  id: number;
  username: string;
  /** Display name, when the user set one. */
  alias: string | null;
};

/**
 * Server origin from whatever address was pasted. Kimai serves its API from
 * `/api` at the root, so a pasted page or `/api` path is dropped. Returns null
 * when the value is not an https address: the token must not travel over http.
 */
export function normalizeKimaiBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return url.origin;
}

function describeKimaiStatus(status: number): string {
  if (status === 401) {
    return "The server rejected this API token. It may be mistyped, expired, or deleted.";
  }
  if (status === 403) {
    return "This account may not use the API. Ask the server's administrator for API access.";
  }
  if (status === 404) {
    return "No Kimai API found at this address. Check the server URL.";
  }
  if (status >= 300 && status < 400) {
    return "The server redirected the request. Use the address it ends up on as the server URL.";
  }
  return `Kimai request failed (${status}).`;
}

export type KimaiTimesheetInput = {
  projectId: number;
  activityId: number;
  begin: Date;
  end: Date;
  description: string;
};

type KimaiRow = Record<string, unknown> & { id: number };

function asRows(body: unknown): KimaiRow[] {
  if (!Array.isArray(body)) {
    throw new KimaiApiError(null, "Kimai returned an unexpected answer.");
  }
  return body as KimaiRow[];
}

/** First message in a Kimai form error, e.g. "begin: The date is invalid." */
function describeRejection(body: unknown): string | null {
  const find = (node: unknown, field: string): string | null => {
    if (!node || typeof node !== "object") return null;
    const { errors, children } = node as { errors?: unknown; children?: unknown };
    if (Array.isArray(errors) && typeof errors[0] === "string") {
      return field ? `${field}: ${errors[0]}` : errors[0];
    }
    for (const [name, child] of Object.entries(
      children && typeof children === "object" ? children : {},
    )) {
      const found = find(child, name);
      if (found) return found;
    }
    return null;
  };
  const reason = find((body as { errors?: unknown } | null)?.errors, "");
  return reason ? `Kimai refused this time entry. ${reason}` : null;
}

export class KimaiClient {
  private timeZone: Promise<string> | null = null;

  constructor(
    private readonly credentials: KimaiCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** The user the token belongs to. */
  async getCurrentUser(): Promise<KimaiUser> {
    const body = (await this.get("/users/me")) as {
      id?: unknown;
      username?: unknown;
      alias?: unknown;
    } | null;
    if (typeof body?.id !== "number" || typeof body.username !== "string") {
      throw new KimaiApiError(
        null,
        "This address did not answer like a Kimai server. Check the server URL.",
      );
    }
    const alias = typeof body.alias === "string" ? body.alias.trim() : "";
    return { id: body.id, username: body.username, alias: alias || null };
  }

  /** Visible projects with their customer. */
  async listProjects() {
    const rows = asRows(await this.get("/projects?visible=1"));
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      customer: typeof row.parentTitle === "string" ? row.parentTitle : null,
    }));
  }

  /** Visible activities; `projectId` is null when every project can use it. */
  async listActivities() {
    const rows = asRows(await this.get("/activities?visible=1"));
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      projectId: row.project == null ? null : String(row.project),
    }));
  }

  async createTimesheet(input: KimaiTimesheetInput): Promise<string> {
    const row = (await this.request(
      "POST",
      "/timesheets",
      await this.timesheetBody(input),
    )) as { id?: unknown } | null;
    if (typeof row?.id !== "number") {
      throw new KimaiApiError(null, "Kimai did not confirm the time entry.");
    }
    return String(row.id);
  }

  /** False when the entry no longer exists there. */
  async updateTimesheet(id: string, input: KimaiTimesheetInput): Promise<boolean> {
    const body = await this.timesheetBody(input);
    return this.unlessMissing(() =>
      this.request("PATCH", `/timesheets/${encodeURIComponent(id)}`, body),
    );
  }

  /** False when the entry was already gone. */
  async deleteTimesheet(id: string): Promise<boolean> {
    return this.unlessMissing(() =>
      this.request("DELETE", `/timesheets/${encodeURIComponent(id)}`),
    );
  }

  /** Id of the user's own entry with the same start and description. */
  async findTimesheet(input: KimaiTimesheetInput): Promise<string | null> {
    const { begin, description } = await this.timesheetBody(input);
    const query = new URLSearchParams({
      begin: await this.localTime(new Date(input.begin.getTime() - 60_000)),
      end: await this.localTime(new Date(input.end.getTime() + 24 * 60 * 60_000)),
      project: String(input.projectId),
      size: "100",
    });
    const rows = asRows(await this.get(`/timesheets?${query}`));
    const match = rows.find(
      (row) =>
        String(row.begin).slice(0, 16) === begin.slice(0, 16) &&
        (row.description ?? "") === description,
    );
    return match ? String(match.id) : null;
  }

  private async timesheetBody(input: KimaiTimesheetInput) {
    return {
      begin: await this.localTime(input.begin),
      end: await this.localTime(input.end),
      project: input.projectId,
      activity: input.activityId,
      description: input.description,
    };
  }

  /** Kimai reads times as wall-clock time in the user's own time zone. */
  private async localTime(date: Date): Promise<string> {
    this.timeZone ??= this.get("/users/me").then((user) => {
      const zone = (user as { timezone?: unknown } | null)?.timezone;
      if (typeof zone !== "string" || !zone) {
        throw new KimaiApiError(null, "Kimai did not return your time zone.");
      }
      return zone;
    });
    return date
      .toLocaleString("sv-SE", { timeZone: await this.timeZone })
      .replace(" ", "T");
  }

  private async unlessMissing(call: () => Promise<unknown>): Promise<boolean> {
    try {
      await call();
      return true;
    } catch (error) {
      if (error instanceof KimaiApiError && error.status === 404) return false;
      throw error;
    }
  }

  private get(path: string): Promise<unknown> {
    return this.request("GET", path);
  }

  private async request(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.credentials.baseUrl}/api${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          Accept: "application/json",
          Authorization: `Bearer ${this.credentials.apiToken}`,
        },
        // Never follow the token to another address.
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new KimaiApiError(
        null,
        error instanceof Error && error.name === "TimeoutError"
          ? "The server did not answer within 20 seconds. Try again."
          : "Could not reach the server. Check the server URL.",
      );
    }
    if (!response.ok) {
      throw new KimaiApiError(
        response.status,
        (response.status === 400 && describeRejection(await response.json().catch(() => null))) ||
          describeKimaiStatus(response.status),
      );
    }
    return response.status === 204 ? null : response.json().catch(() => null);
  }
}
