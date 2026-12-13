/** Thin Google Drive / OAuth HTTP client (no googleapis package). */

import {
  buildGoogleAuthorizeUrl,
  exchangeGoogleAuthorizationCode,
  GoogleCalendarApiError,
  GOOGLE_USERINFO_URL,
  refreshGoogleAccessToken,
  type GoogleTokenResponse,
} from "./google-calendar-client.js";

export {
  buildGoogleAuthorizeUrl,
  exchangeGoogleAuthorizationCode,
  refreshGoogleAccessToken,
  type GoogleTokenResponse,
};

export const GoogleDriveApiError = GoogleCalendarApiError;

/** Read-only Drive access for listing and streaming files. */
export const GOOGLE_DRIVE_READONLY_SCOPE =
  "https://www.googleapis.com/auth/drive.readonly";

export const GOOGLE_DRIVE_OAUTH_SCOPES = GOOGLE_DRIVE_READONLY_SCOPE;

export const GOOGLE_DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";

/** Exact mime types so Drive can use an index. `mimeType contains 'video/'` scans the whole Drive and takes many seconds. */
export const GOOGLE_DRIVE_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-matroska",
  "video/x-msvideo",
  "video/mpeg",
  "application/vnd.google-apps.video",
] as const;

export function googleDriveVideoListQuery(nameQuery?: string): string {
  const videoFilter = `(${GOOGLE_DRIVE_VIDEO_MIME_TYPES.map(
    (type) => `mimeType = '${type}'`,
  ).join(" or ")})`;
  const userQuery = nameQuery?.trim() ?? "";
  if (!userQuery) return `${videoFilter} and trashed = false`;
  const escaped = userQuery.replace(/'/g, "\\'");
  return `${videoFilter} and trashed = false and (name contains '${escaped}')`;
}

export type GoogleDriveFile = {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
  iconLink?: string;
  thumbnailLink?: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const json = JSON.parse(text) as {
      error?: string | { message?: string };
      error_description?: string;
    };
    if (typeof json.error === "string") {
      return json.error_description
        ? `${json.error}: ${json.error_description}`
        : json.error;
    }
    if (json.error && typeof json.error === "object" && json.error.message) {
      return json.error.message;
    }
  } catch {
    // fall through
  }
  return text.trim() || `Google Drive API HTTP ${response.status}`;
}

export function buildGoogleDriveAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  return buildGoogleAuthorizeUrl({
    ...input,
    scope: GOOGLE_DRIVE_OAUTH_SCOPES,
  });
}

export class GoogleDriveClient {
  constructor(private readonly accessToken: string) {}

  private async requestJson<T>(
    path: string,
    query?: Record<string, string | undefined>,
  ): Promise<T> {
    const url = new URL(
      path.startsWith("http") ? path : `${GOOGLE_DRIVE_API_BASE}${path}`,
    );
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== "") {
          url.searchParams.set(key, value);
        }
      }
    }
    const response = await fetch(url, {
      headers: {
        authorization: `Bearer ${this.accessToken}`,
        accept: "application/json",
      },
    });
    if (!response.ok) {
      throw new GoogleDriveApiError(
        await readErrorMessage(response),
        response.status,
        "",
      );
    }
    return (await response.json()) as T;
  }

  async getAccountEmail(): Promise<string | null> {
    try {
      const response = await fetch(GOOGLE_USERINFO_URL, {
        headers: { authorization: `Bearer ${this.accessToken}` },
      });
      if (!response.ok) return null;
      const body = asRecord(await response.json());
      const email = body?.email;
      return typeof email === "string" && email.trim() ? email.trim() : null;
    } catch {
      return null;
    }
  }

  async listFiles(input?: {
    q?: string;
    pageToken?: string;
    pageSize?: number;
  }): Promise<{ files: GoogleDriveFile[]; nextPageToken: string | null }> {
    const page = await this.requestJson<{
      files?: GoogleDriveFile[];
      nextPageToken?: string;
    }>("/files", {
      q: googleDriveVideoListQuery(input?.q),
      pageSize: String(Math.min(Math.max(input?.pageSize ?? 20, 1), 100)),
      pageToken: input?.pageToken,
      corpora: "user",
      orderBy: "modifiedTime desc",
      fields:
        "nextPageToken,files(id,name,mimeType,modifiedTime,size,webViewLink,iconLink,thumbnailLink)",
    });

    const files = (page.files ?? []).filter(
      (file): file is GoogleDriveFile =>
        typeof file.id === "string" &&
        file.id.trim().length > 0 &&
        typeof file.name === "string" &&
        typeof file.mimeType === "string",
    );
    return {
      files,
      nextPageToken: page.nextPageToken?.trim() || null,
    };
  }

  async getFile(fileId: string): Promise<GoogleDriveFile> {
    const id = fileId.trim();
    if (!id) {
      throw new GoogleDriveApiError("Missing Google Drive file id", 400, "");
    }
    return this.requestJson<GoogleDriveFile>(`/files/${encodeURIComponent(id)}`, {
      fields:
        "id,name,mimeType,modifiedTime,size,webViewLink,iconLink,thumbnailLink",
      supportsAllDrives: "true",
    });
  }

  /**
   * Stream file bytes (`alt=media`). Caller must consume or cancel the body.
   * Forwards Range when provided so HTML5 video seeking works.
   */
  async getFileContent(
    fileId: string,
    input?: { range?: string | null },
  ): Promise<Response> {
    const id = fileId.trim();
    if (!id) {
      throw new GoogleDriveApiError("Missing Google Drive file id", 400, "");
    }
    const url = new URL(
      `${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(id)}`,
    );
    url.searchParams.set("alt", "media");
    url.searchParams.set("supportsAllDrives", "true");
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.accessToken}`,
    };
    const range = input?.range?.trim();
    if (range) headers.range = range;

    const response = await fetch(url, { headers });
    if (!response.ok && response.status !== 206) {
      throw new GoogleDriveApiError(
        await readErrorMessage(response),
        response.status,
        "",
      );
    }
    return response;
  }
}
