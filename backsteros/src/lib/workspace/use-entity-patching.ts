import { useCallback } from "react";
import type {
  Contact as ApiContact,
  Document as ApiDocument,
  Letter as ApiLetter,
  Organization as ApiOrganization,
  Project as ApiProject,
  Meeting as ApiMeeting,
  Task as ApiTask,
  Area as ApiArea,
} from "@backsteros/contracts";
import type { BacksterosApiClient } from "@backsteros/api-client";

import { nudgeDynamicIslandTasksRefresh } from "../dynamic-island-nudge";
import { reportLocalOnlyRest } from "../cloud-client-notices";
import { getDesktopPublicEnvironment } from "../env";
import { preservePendingApiRows } from "../merge-local-and-api";
import { normalizeTaskPatchForLocalState } from "./inbox-acknowledge-patch";
import {
  shouldSkipRestAfterCrudFlush,
  shouldSkipRestEntityWrite,
  localOnlyRestFailClosed,
  mustDualWriteRestAfterCrudFlush,
  taskPatchRequiresRestWrite,
} from "./powersync-write-path";
import type { ApiRowsSetter, WorkspacePowerSync } from "./workspace-data-types";

/** Scope moves renumber server-side — client must await the new display number. */
function taskPatchChangesTaskScope(values: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(values, "projectId")
    || Object.prototype.hasOwnProperty.call(values, "contactId");
}

/** Title / received-date changes re-file vault PDFs — must hit REST `updateLetter`. */
function letterPatchRequiresVaultRelocate(
  values: Record<string, unknown>,
): boolean {
  return (
    Object.prototype.hasOwnProperty.call(values, "title") ||
    Object.prototype.hasOwnProperty.call(values, "receivedDate")
  );
}

/**
 * Sole REST dual-write while PowerSync is connected — agent inbox approval.
 * See {@link taskPatchRequiresRestWrite}. Do not add further dual-writes here.
 */
function queueSoleRestDualWriteAgentInboxApproval(input: {
  client: BacksterosApiClient;
  path: string;
  table: string;
  values: Record<string, unknown>;
  apiValues: Record<string, unknown>;
  applyTaskServerRow: (row: ApiTask | null | undefined) => Promise<void>;
}): void {
  if (input.table !== "tasks" || !taskPatchRequiresRestWrite(input.values)) {
    return;
  }
  void input.client
    .requestJson<ApiTask>(input.path, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input.apiValues),
    })
    .then((updated) => input.applyTaskServerRow(updated))
    .catch((error) => {
      console.warn(
        "[desktop] background agent inbox approval REST failed",
        error,
      );
    });
}

export type SoftDeletableTable =
  | "tasks"
  | "projects"
  | "areas"
  | "letters"
  | "meetings"
  | "contacts"
  | "organizations"
  | "documents";

/**
 * Optimistic patch / soft-delete pipeline shared by every entity: local
 * PowerSync SQLite first; REST only when PowerSync is not connected.
 */
export function useWorkspaceEntityPatching({
  authenticated,
  client,
  powerSync,
  setApiTasks,
  setApiInboxTasks,
  setApiProjects,
  setApiAreas,
  setApiLetters,
  setApiContacts,
  setApiOrganizations,
  setApiMeetings,
  setApiDocuments,
  setLiveDocumentsById,
  getDocumentById,
  setLiveProjectsById,
  getProjectById,
  setLiveMeetingsById,
  getMeetingById,
  setLiveTasksById,
  getTaskById,
  setLiveContactsById,
  getContactById,
  setLiveOrganizationsById,
  getOrganizationById,
  getLocalTaskStatus,
}: {
  authenticated: boolean;
  client: BacksterosApiClient;
  powerSync: WorkspacePowerSync;
  setApiTasks: ApiRowsSetter<ApiTask>;
  setApiInboxTasks: ApiRowsSetter<ApiTask>;
  setApiProjects: ApiRowsSetter<ApiProject>;
  setApiAreas: ApiRowsSetter<ApiArea>;
  setApiLetters: ApiRowsSetter<ApiLetter>;
  setApiContacts: ApiRowsSetter<ApiContact>;
  setApiOrganizations: ApiRowsSetter<ApiOrganization>;
  setApiMeetings: ApiRowsSetter<ApiMeeting>;
  setApiDocuments: ApiRowsSetter<ApiDocument>;
  setLiveDocumentsById?: (
    updater: (current: Map<string, ApiDocument>) => Map<string, ApiDocument>,
  ) => void;
  getDocumentById?: (id: string) => ApiDocument | null | undefined;
  setLiveProjectsById?: (
    updater: (current: Map<string, ApiProject>) => Map<string, ApiProject>,
  ) => void;
  getProjectById?: (id: string) => ApiProject | null | undefined;
  setLiveMeetingsById?: (
    updater: (current: Map<string, ApiMeeting>) => Map<string, ApiMeeting>,
  ) => void;
  getMeetingById?: (id: string) => ApiMeeting | null | undefined;
  setLiveTasksById?: (
    updater: (current: Map<string, ApiTask>) => Map<string, ApiTask>,
  ) => void;
  getTaskById?: (id: string) => ApiTask | null | undefined;
  setLiveContactsById?: (
    updater: (current: Map<string, ApiContact>) => Map<string, ApiContact>,
  ) => void;
  getContactById?: (id: string) => ApiContact | null | undefined;
  setLiveOrganizationsById?: (
    updater: (
      current: Map<string, ApiOrganization>,
    ) => Map<string, ApiOrganization>,
  ) => void;
  getOrganizationById?: (id: string) => ApiOrganization | null | undefined;
  /**
   * PowerSync-local status for optimistic API cache merges. Due-date (and
   * other non-status) patches must not re-base onto a stale REST row that
   * still says `backlog` while SQLite already has `in_progress` (BOD-62).
   */
  getLocalTaskStatus?: (id: string) => string | null | undefined;
}) {
  const toSnakeFields = useCallback((values: Record<string, unknown>) => {
    const snake: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue;
      const snakeKey = key.replace(
        /[A-Z]/g,
        (letter) => `_${letter.toLowerCase()}`,
      );
      if (value === true) {
        snake[snakeKey] = 1;
      } else if (value === false) {
        snake[snakeKey] = 0;
      } else if (value !== null && typeof value === "object") {
        // PowerSync text columns (e.g. social_accounts) store JSON as text.
        snake[snakeKey] = JSON.stringify(value);
      } else {
        snake[snakeKey] = value;
      }
    }
    return snake;
  }, []);

  const seedDocumentLocal = useCallback(
    async (document: ApiDocument) => {
      if (!powerSync.ready || !powerSync.createMetadata) return;
      try {
        await powerSync.createMetadata(
          "documents",
          toSnakeFields({
            type: document.type,
            projectId: document.projectId ?? null,
            parentId: document.parentId ?? null,
            kind: document.kind ?? "document",
            icon: document.icon ?? null,
            sortOrder: document.sortOrder ?? 0,
            journalDate: document.journalDate ?? null,
            path: document.path,
            title: document.title,
            storageKey: document.storageKey ?? "",
            contentType: document.contentType ?? "text/markdown",
            byteSize: document.byteSize ?? 0,
            checksum: document.checksum ?? null,
            snippet: document.snippet ?? null,
            contentVersion: document.contentVersion ?? 1,
            contentEtag: document.contentEtag ?? null,
          }),
          document.id,
        );
      } catch {
        // Non-fatal: download sync will eventually bring the row in.
      }
    },
    [powerSync, toSnakeFields],
  );

  const entityPatchPath = useCallback((table: string, id: string) => {
    if (table === "tasks") return `/api/v1/tasks/${encodeURIComponent(id)}`;
    if (table === "projects")
      return `/api/v1/projects/${encodeURIComponent(id)}`;
    if (table === "areas") return `/api/v1/areas/${encodeURIComponent(id)}`;
    if (table === "letters")
      return `/api/v1/letters/${encodeURIComponent(id)}`;
    if (table === "meetings")
      return `/api/v1/meetings/${encodeURIComponent(id)}`;
    if (table === "contacts")
      return `/api/v1/contacts/${encodeURIComponent(id)}`;
    if (table === "documents")
      return `/api/v1/documents/${encodeURIComponent(id)}`;
    return `/api/v1/organizations/${encodeURIComponent(id)}`;
  }, []);

  const applyApiTaskPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      const nextUpdatedAt = new Date().toISOString();
      const patchRows = (rows: ApiTask[] | null): ApiTask[] | null => {
        if (!rows) return rows;
        return rows.map((row) =>
          row.id === id
            ? ({ ...row, ...values, updatedAt: nextUpdatedAt } as ApiTask)
            : row,
        );
      };
      setApiTasks(patchRows);
      setApiInboxTasks(patchRows);
    },
    [setApiInboxTasks, setApiTasks],
  );

  /**
   * Optimistic task fields that win over lagging PowerSync via live overlay.
   * Due-date clears must land here immediately — otherwise a stale SSE GET or
   * fill-from-API race can resurrect the previous date before SQLite catches up.
   */
  const applyLiveTaskOptimisticPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      if (!setLiveTasksById) {
        applyApiTaskPatch(id, values);
        return;
      }
      const nextUpdatedAt = new Date().toISOString();
      const base = getTaskById?.(id) ?? null;
      setLiveTasksById((current) => {
        const previous = current.get(id) ?? base;
        if (!previous) return current;
        const next = new Map(current);
        next.set(id, {
          ...previous,
          ...values,
          updatedAt: nextUpdatedAt,
        } as ApiTask);
        return next;
      });
      applyApiTaskPatch(id, values);
    },
    [applyApiTaskPatch, getTaskById, setLiveTasksById],
  );

  const applyApiProjectPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      const nextUpdatedAt = new Date().toISOString();
      setApiProjects((rows) => {
        if (!rows) return rows;
        return rows.map((row) =>
          row.id === id
            ? ({ ...row, ...values, updatedAt: nextUpdatedAt } as ApiProject)
            : row,
        );
      });
    },
    [setApiProjects],
  );

  /** Optimistic project fields that win over lagging PowerSync via live overlay. */
  const applyLiveProjectOptimisticPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      if (!setLiveProjectsById) {
        applyApiProjectPatch(id, values);
        return;
      }
      const nextUpdatedAt = new Date().toISOString();
      const base = getProjectById?.(id) ?? null;
      setLiveProjectsById((current) => {
        const previous = current.get(id) ?? base;
        if (!previous) return current;
        const next = new Map(current);
        next.set(id, {
          ...previous,
          ...values,
          updatedAt: nextUpdatedAt,
        } as ApiProject);
        return next;
      });
      applyApiProjectPatch(id, values);
    },
    [applyApiProjectPatch, getProjectById, setLiveProjectsById],
  );

  const applyApiOrganizationPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      const nextUpdatedAt = new Date().toISOString();
      setApiOrganizations((rows) => {
        if (!rows) return rows;
        return rows.map((row) =>
          row.id === id
            ? ({
                ...row,
                ...values,
                updatedAt: nextUpdatedAt,
              } as ApiOrganization)
            : row,
        );
      });
    },
    [setApiOrganizations],
  );

  /**
   * Optimistic org fields that win over lagging PowerSync via live overlay
   * (emails / phones / address / …). Without this, resolveLocalOrApiRows keeps
   * the pre-patch SQLite row while apiOrganizations is ignored — Communication
   * and Organizations detail edits appear to revert.
   */
  const applyLiveOrganizationOptimisticPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      if (!setLiveOrganizationsById) {
        applyApiOrganizationPatch(id, values);
        return;
      }
      const nextUpdatedAt = new Date().toISOString();
      const base = getOrganizationById?.(id) ?? null;
      setLiveOrganizationsById((current) => {
        const previous = current.get(id) ?? base;
        if (!previous) return current;
        const merged = {
          ...previous,
          ...values,
          updatedAt: nextUpdatedAt,
        } as ApiOrganization;
        if (
          !merged.avatarStorageKey &&
          previous.avatarStorageKey &&
          values.avatarStorageKey === undefined
        ) {
          merged.avatarStorageKey = previous.avatarStorageKey;
          merged.avatarContentType =
            previous.avatarContentType ?? merged.avatarContentType ?? null;
        }
        const next = new Map(current);
        next.set(id, merged);
        return next;
      });
      applyApiOrganizationPatch(id, values);
    },
    [applyApiOrganizationPatch, getOrganizationById, setLiveOrganizationsById],
  );

  const applyApiContactPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      const nextUpdatedAt = new Date().toISOString();
      setApiContacts((rows) => {
        if (!rows) return rows;
        return rows.map((row) =>
          row.id === id
            ? ({ ...row, ...values, updatedAt: nextUpdatedAt } as ApiContact)
            : row,
        );
      });
    },
    [setApiContacts],
  );

  /**
   * Optimistic contact fields that win over lagging PowerSync via live overlay
   * (languages / emails / phones / social / portal). Without this, SQLite watch
   * lag leaves resolveLocalOrApiRows on the pre-patch row while apiContacts is
   * ignored — second language / channel edits appear to revert.
   */
  const applyLiveContactOptimisticPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      if (!setLiveContactsById) {
        applyApiContactPatch(id, values);
        return;
      }
      const nextUpdatedAt = new Date().toISOString();
      const base = getContactById?.(id) ?? null;
      setLiveContactsById((current) => {
        const previous = current.get(id) ?? base;
        if (!previous) return current;
        const merged = {
          ...previous,
          ...values,
          updatedAt: nextUpdatedAt,
        } as ApiContact;
        // Property patches must not blank avatar keys — a sparse live row with
        // a newer updatedAt would hide marks until reload.
        if (
          !merged.avatarStorageKey &&
          previous.avatarStorageKey &&
          values.avatarStorageKey === undefined
        ) {
          merged.avatarStorageKey = previous.avatarStorageKey;
          merged.avatarContentType =
            previous.avatarContentType ?? merged.avatarContentType ?? null;
        }
        if (
          !merged.portalAvatarStorageKey &&
          previous.portalAvatarStorageKey &&
          values.portalAvatarStorageKey === undefined
        ) {
          merged.portalAvatarStorageKey = previous.portalAvatarStorageKey;
          merged.portalAvatarContentType =
            previous.portalAvatarContentType ??
            merged.portalAvatarContentType ??
            null;
        }
        const next = new Map(current);
        next.set(id, merged);
        return next;
      });
      applyApiContactPatch(id, values);
    },
    [applyApiContactPatch, getContactById, setLiveContactsById],
  );

  const applyApiLetterPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      const nextUpdatedAt = new Date().toISOString();
      setApiLetters((rows) => {
        if (!rows) return rows;
        return rows.map((row) =>
          row.id === id
            ? ({ ...row, ...values, updatedAt: nextUpdatedAt } as ApiLetter)
            : row,
        );
      });
    },
    [setApiLetters],
  );

  const applyApiMeetingPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      const nextUpdatedAt = new Date().toISOString();
      setApiMeetings((rows) => {
        if (!rows) return rows;
        return rows.map((row) =>
          row.id === id
            ? ({ ...row, ...values, updatedAt: nextUpdatedAt } as ApiMeeting)
            : row,
        );
      });
    },
    [setApiMeetings],
  );

  /**
   * Optimistic meeting fields that win over lagging PowerSync via live overlay
   * (calendar drag / title / property edits). Without this, SQLite watch lag or
   * a stale SSE GET can make edits appear to revert.
   */
  const applyLiveMeetingOptimisticPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      if (!setLiveMeetingsById) {
        applyApiMeetingPatch(id, values);
        return;
      }
      const nextUpdatedAt = new Date().toISOString();
      const base = getMeetingById?.(id) ?? null;
      setLiveMeetingsById((current) => {
        const previous = current.get(id) ?? base;
        if (!previous) return current;
        const next = new Map(current);
        next.set(id, {
          ...previous,
          ...values,
          updatedAt: nextUpdatedAt,
        } as ApiMeeting);
        return next;
      });
      applyApiMeetingPatch(id, values);
    },
    [applyApiMeetingPatch, getMeetingById, setLiveMeetingsById],
  );

  const applyApiDocumentPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      const nextUpdatedAt = new Date().toISOString();
      setApiDocuments((rows) => {
        if (!rows) return rows;
        return rows.map((row) =>
          row.id === id
            ? ({ ...row, ...values, updatedAt: nextUpdatedAt } as ApiDocument)
            : row,
        );
      });
    },
    [setApiDocuments],
  );

  /**
   * Spaces tree reads SQLite via resolveLocalOrApiRows (apiDocuments ignored).
   * Push title/icon edits into liveDocumentsById so renames stick before watch
   * / upload catch up — same pattern as meetings.
   */
  const applyLiveDocumentOptimisticPatch = useCallback(
    (id: string, values: Record<string, unknown>) => {
      const nextUpdatedAt = new Date().toISOString();
      if (setLiveDocumentsById) {
        const base = getDocumentById?.(id) ?? null;
        setLiveDocumentsById((current) => {
          const previous = current.get(id) ?? base;
          if (!previous) return current;
          const next = new Map(current);
          next.set(id, {
            ...previous,
            ...values,
            updatedAt: nextUpdatedAt,
          } as ApiDocument);
          return next;
        });
      }
      applyApiDocumentPatch(id, values);
    },
    [applyApiDocumentPatch, getDocumentById, setLiveDocumentsById],
  );

  const applyOptimisticEntityPatch = useCallback(
    (table: string, id: string, values: Record<string, unknown>) => {
      const localValues =
        table === "tasks"
          ? normalizeTaskPatchForLocalState(values)
          : values;
      if (table === "organizations") {
        applyLiveOrganizationOptimisticPatch(id, values);
      }
      if (table === "contacts") {
        applyLiveContactOptimisticPatch(id, values);
      }
      if (table === "letters") {
        applyApiLetterPatch(id, values);
      }
      if (table === "meetings") {
        applyLiveMeetingOptimisticPatch(id, values);
      }
      if (table === "projects") {
        applyLiveProjectOptimisticPatch(id, values);
      }
      if (table === "documents") {
        applyLiveDocumentOptimisticPatch(id, values);
      }
      if (table === "tasks") {
        applyLiveTaskOptimisticPatch(id, localValues);
        if (typeof localValues.status === "string") {
          nudgeDynamicIslandTasksRefresh();
        }
      }
    },
    [
      applyLiveContactOptimisticPatch,
      applyLiveDocumentOptimisticPatch,
      applyApiLetterPatch,
      applyLiveMeetingOptimisticPatch,
      applyLiveOrganizationOptimisticPatch,
      applyLiveProjectOptimisticPatch,
      applyLiveTaskOptimisticPatch,
    ],
  );

  const softRefreshApiTasks = useCallback(async () => {
    if (!authenticated || shouldSkipRestEntityWrite(powerSync)) return;
    try {
      const [tasksBody, inboxTasksBody] = await Promise.all([
        client.requestJson<{ tasks: ApiTask[] }>("/api/v1/tasks"),
        client.requestJson<{ tasks: ApiTask[] }>("/api/v1/tasks/inbox"),
      ]);
      setApiTasks(tasksBody.tasks);
      setApiInboxTasks(inboxTasksBody.tasks);
    } catch {
      // PowerSync remains the primary source.
    }
  }, [authenticated, client, powerSync, setApiInboxTasks, setApiTasks]);

  const softRefreshApiProjects = useCallback(async () => {
    if (!authenticated || shouldSkipRestEntityWrite(powerSync)) return;
    try {
      const { fetchAllPaginatedCollection } = await import(
        "../fetch-paginated-collection"
      );
      const projects = await fetchAllPaginatedCollection<ApiProject>(
        client.requestJson.bind(client),
        "/api/v1/projects",
        "projects",
      );
      setApiProjects((current) => preservePendingApiRows(current, projects));
    } catch {
      // PowerSync remains the primary source.
    }
  }, [authenticated, client, powerSync, setApiProjects]);

  /**
   * Soft-pull meetings from REST for gap-fill (agent/CLI / cloud-leader twin
   * creates before PowerSync download). While connected, skip unless
   * `{ force: true }` — same shape as documents Spaces rescue.
   */
  const softRefreshApiMeetings = useCallback(
    async (options?: { force?: boolean }) => {
      if (!authenticated) return;
      if (!options?.force && shouldSkipRestEntityWrite(powerSync)) return;
      try {
        const meetingsBody = await client.requestJson<{
          meetings: ApiMeeting[];
        }>("/api/v1/meetings");
        setApiMeetings((current) =>
          preservePendingApiRows(current, meetingsBody.meetings),
        );
      } catch {
        // PowerSync remains the primary source.
      }
    },
    [authenticated, client, powerSync, setApiMeetings],
  );

  /**
   * Pull document metadata from REST when PowerSync is not connected.
   * While connected, workspace SSE + PowerSync download are the live path —
   * list soft-refresh fought SQLite and reintroduced dual-hydrate flashes.
   * Pass `{ force: true }` for rare gap-fills (e.g. Spaces category roots
   * missing from a stale local SQLite while the stream is connected).
   */
  const softRefreshApiDocuments = useCallback(
    async (options?: { force?: boolean; type?: "knowledge" }) => {
      if (!authenticated) return;
      if (!options?.force && shouldSkipRestEntityWrite(powerSync)) return;
      try {
        const path =
          options?.type === "knowledge"
            ? "/api/v1/documents?type=knowledge"
            : "/api/v1/documents";
        const documentsBody = await client.requestJson<{
          documents: ApiDocument[];
        }>(path);
        setApiDocuments((current) =>
          preservePendingApiRows(current, documentsBody.documents),
        );
      } catch {
        // PowerSync remains the primary source.
      }
    },
    [authenticated, client, powerSync, setApiDocuments],
  );

  const patchViaPowerSyncOrApi = useCallback(
    async (
      table: string,
      id: string,
      values: Record<string, unknown>,
    ): Promise<{ number?: number } | void> => {
      const path = entityPatchPath(table, id);
      const apiValues = values;
      const localValues =
        table === "tasks"
          ? normalizeTaskPatchForLocalState(values)
          : values;

      const applyTaskServerRow = async (row: ApiTask | null | undefined) => {
        if (!row || table !== "tasks") return;
        const serverValues: Record<string, unknown> = {
          ...localValues,
          ...(typeof row.number === "number" ? { number: row.number } : {}),
          ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
          ...(row.agentInboxApprovedAt != null
            ? { agentInboxApprovedAt: row.agentInboxApprovedAt }
            : {}),
        };
        delete serverValues.agentInboxApproved;
        delete serverValues.acknowledgeInboxUpdate;
        applyLiveTaskOptimisticPatch(id, serverValues);
        // Scope moves renumber server-side; keep local SQLite in sync so the
        // display id / route slug match before PowerSync pull catches up.
        if (
          powerSync.ready &&
          powerSync.patchMetadata &&
          typeof row.number === "number" &&
          row.number !== values.number
        ) {
          try {
            await powerSync.patchMetadata("tasks", id, {
              number: row.number,
            });
          } catch (error) {
            console.warn("[desktop] local task number sync failed", error);
          }
        }
      };

      const applyMeetingServerRow = async (row: ApiMeeting | null | undefined) => {
        if (!row || table !== "meetings") return;
        // Full row — title / schedule / notes must land in the live overlay,
        // not only CRM property fields.
        applyLiveMeetingOptimisticPatch(id, {
          number: row.number,
          title: row.title,
          summary: row.summary,
          notes: row.notes,
          transcription: row.transcription,
          status: row.status,
          format: row.format,
          location: row.location,
          locationOrganizationId: row.locationOrganizationId,
          projectId: row.projectId,
          organizationId: row.organizationId,
          attendeeContactIds: row.attendeeContactIds,
          attendeePortalEmails: row.attendeePortalEmails,
          startAt: row.startAt,
          endAt: row.endAt,
          trackedMinutes: row.trackedMinutes,
          trackedDurationSeconds: row.trackedDurationSeconds,
          externalCalendarEventId: row.externalCalendarEventId,
          sortOrder: row.sortOrder,
          updatedAt: row.updatedAt,
        });
        if (powerSync.ready && powerSync.patchMetadata) {
          try {
            await powerSync.patchMetadata(
              "meetings",
              id,
              toSnakeFields({
                title: row.title,
                summary: row.summary ?? null,
                notes: row.notes ?? null,
                transcription: row.transcription ?? null,
                projectId: row.projectId ?? null,
                organizationId: row.organizationId ?? null,
                locationOrganizationId: row.locationOrganizationId ?? null,
                attendeeContactIds: row.attendeeContactIds ?? [],
                status: row.status,
                format: row.format ?? "video_call",
                location: row.location ?? null,
                startAt: row.startAt,
                endAt: row.endAt,
                externalCalendarEventId: row.externalCalendarEventId ?? null,
              }),
            );
          } catch (error) {
            console.warn("[desktop] local meeting property sync failed", error);
          }
        }
      };

      const meetingPatchNeedsApiRefresh =
        table === "meetings" &&
        ("projectId" in values ||
          "organizationId" in values ||
          "locationOrganizationId" in values ||
          "attendeeContactIds" in values ||
          "status" in values ||
          "format" in values);

      // Local SQLite first. Tier A/B UI reads watches; documents still warm api*.
      const persistLocalAndMaybeRest = async (): Promise<
        { number?: number } | void
      > => {
        try {
          await powerSync.patchMetadata!(
            table as
              | "tasks"
              | "projects"
              | "letters"
              | "meetings"
              | "contacts"
              | "organizations"
              | "documents",
            id,
            toSnakeFields(localValues),
          );
        } catch (error) {
          // Local SQLite may lag schema (e.g. new columns). Still hit REST.
          console.warn("[desktop] local metadata patch failed", error);
          if (
            table === "tasks" &&
            ("dueEndDate" in localValues || "followUpDate" in localValues)
          ) {
            const {
              dueEndDate: _dueEndDate,
              followUpDate: _followUpDate,
              ...rest
            } = localValues;
            if (Object.keys(rest).length > 0) {
              try {
                await powerSync.patchMetadata!("tasks", id, toSnakeFields(rest));
              } catch (retryError) {
                console.warn(
                  "[desktop] local task patch retry failed",
                  retryError,
                );
              }
            }
          }
          if (table === "meetings") {
            const {
              projectId: _projectId,
              organizationId: _organizationId,
              attendeeContactIds: _attendeeContactIds,
              status: _status,
              ...rest
            } = values;
            if (Object.keys(rest).length > 0) {
              try {
                await powerSync.patchMetadata!(
                  "meetings",
                  id,
                  toSnakeFields(rest),
                );
              } catch (retryError) {
                console.warn(
                  "[desktop] local meeting patch retry failed",
                  retryError,
                );
              }
            }
          }
        }
        if (!authenticated) return;
        // Cloud client: PowerSync upload is the normal write path. Do not fall
        // through to loopback-only REST (scope move / vault relocate).
        // Exception: patches that must dual-write REST (due-date clears,
        // health-check columns) — PowerSync PATCH opData can omit JSON nulls.
        if (
          shouldSkipRestEntityWrite(powerSync) &&
          localOnlyRestFailClosed(getDesktopPublicEnvironment().apiUrl)
        ) {
          if (table === "tasks" && taskPatchChangesTaskScope(values)) {
            reportLocalOnlyRest("scope");
          }
          if (table === "letters" && letterPatchRequiresVaultRelocate(values)) {
            reportLocalOnlyRest("relocate");
          }
          try {
            await powerSync.flushCrudUpload?.();
          } catch (error) {
            console.warn(
              "[desktop] PowerSync upload flush failed; not falling back to REST",
              error,
            );
          }
          if (!mustDualWriteRestAfterCrudFlush(table, values)) {
            return;
          }
          // Fall through to REST dual-write below.
        } else if (shouldSkipRestEntityWrite(powerSync)) {
          // Local-core / loopback: PowerSync upload is primary; REST only for
          // exceptions (agent inbox, scope move, vault relocate, empty flush,
          // must-dual-write clears).
          queueSoleRestDualWriteAgentInboxApproval({
            client,
            path,
            table,
            values,
            apiValues,
            applyTaskServerRow,
          });
          if (table === "tasks" && taskPatchChangesTaskScope(values)) {
            try {
              const updated = await client.requestJson<ApiTask>(path, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(apiValues),
              });
              await applyTaskServerRow(updated);
              return typeof updated?.number === "number"
                ? { number: updated.number }
                : undefined;
            } catch (error) {
              console.warn("[desktop] task scope move REST failed", error);
              return;
            }
          }
          if (table === "letters" && letterPatchRequiresVaultRelocate(values)) {
            try {
              await client.requestJson(path, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(apiValues),
              });
            } catch (error) {
              console.warn("[desktop] letter vault relocate REST failed", error);
              throw error instanceof Error
                ? error
                : new Error("Could not rename letter PDF on disk.");
            }
            return;
          }
          let uploaded: boolean | void = false;
          try {
            uploaded = await powerSync.flushCrudUpload();
          } catch (error) {
            console.warn(
              `[desktop] PowerSync upload flush failed for ${table}; falling back to REST`,
              error,
            );
          }
          if (
            shouldSkipRestAfterCrudFlush(uploaded) &&
            !mustDualWriteRestAfterCrudFlush(table, values)
          ) {
            return;
          }
        }
        try {
          const updated =
            table === "tasks"
              ? await client.requestJson<ApiTask>(path, {
                  method: "PATCH",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(apiValues),
                })
              : table === "meetings"
                ? await client.requestJson<ApiMeeting>(path, {
                    method: "PATCH",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(apiValues),
                  })
                : table === "projects"
                  ? await client.requestJson<ApiProject>(path, {
                      method: "PATCH",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify(apiValues),
                    })
                : await client.requestJson(path, {
                    method: "PATCH",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(apiValues),
                  });
          if (table === "tasks") {
            await applyTaskServerRow(updated as ApiTask);
            return typeof (updated as ApiTask)?.number === "number"
              ? { number: (updated as ApiTask).number }
              : undefined;
          }
          if (table === "meetings") {
            await applyMeetingServerRow(updated as ApiMeeting);
          }
          if (table === "projects" && updated && typeof updated === "object") {
            applyLiveProjectOptimisticPatch(id, updated as ApiProject);
          }
          if (table === "documents" && updated && typeof updated === "object") {
            applyLiveDocumentOptimisticPatch(id, updated as ApiDocument);
          }
        } catch (error) {
          // Local write + upload queue remain the source of truth if REST fails —
          // except agent chat binding, which must land in Postgres.
          if ("agentChatId" in values) {
            throw error instanceof Error
              ? error
              : new Error("Could not persist agent chat on the task.");
          }
          if ("linkedCommitShas" in values) {
            throw error instanceof Error
              ? error
              : new Error("Could not persist linked commits on the task.");
          }
          if (taskPatchRequiresRestWrite(values)) {
            throw error instanceof Error
              ? error
              : new Error("Could not approve agent-created task.");
          }
          if ("moneybirdContactId" in values) {
            throw error instanceof Error
              ? error
              : new Error("Could not link Moneybird contact on the organization.");
          }
          // Document title REST is a dual-write reinforcement after PowerSync
          // upload — do not fail the rename if the CRUD queue already drained.
          if (
            table === "documents" &&
            Object.prototype.hasOwnProperty.call(values, "title")
          ) {
            console.warn("[desktop] document title REST dual-write failed", error);
          }
        }
      };

      // Optimistic local SQLite is authoritative for Tier A/B lists. Skip
      // bumping the REST api* cache for those tables when PowerSync is ready —
      // resolveLocalOrApiRows ignores newer API overlays. Document renames use
      // liveDocumentsById (same pattern as meetings) plus REST dual-write.
      if (powerSync.ready) {
        // Non-status task patches (due date, priority, …) must not re-base the
        // API cache onto a stale REST row whose status still says backlog while
        // PowerSync already has in_progress — that made due-date edits flip the
        // status label (BOD-62). Inject local status into the optimistic cache
        // only; SQLite / upload still use `values` without a status write.
        let optimisticValues = localValues;
        if (
          table === "tasks" &&
          values.status === undefined &&
          getLocalTaskStatus
        ) {
          const localStatus = getLocalTaskStatus(id);
          if (typeof localStatus === "string" && localStatus.trim()) {
            optimisticValues = { ...localValues, status: localStatus };
          }
        }
        if (table === "documents") {
          applyOptimisticEntityPatch(table, id, optimisticValues);
        } else if (table === "projects") {
          // List rows optimistically update in ProjectsOverviewView; detail
          // panels read workspace.projects. Push a live overlay so both agree
          // before PowerSync watch / upload catch up.
          applyLiveProjectOptimisticPatch(id, optimisticValues);
        } else if (table === "meetings") {
          // Calendar grid + side panels read rawMeetings (SQLite + live overlay).
          // Push live overlay immediately so drag/title/property edits stick
          // before the watch / agent SSE round-trip.
          applyLiveMeetingOptimisticPatch(id, optimisticValues);
        } else if (table === "tasks") {
          // Property clears (due date → null) must win over a lagging SSE GET
          // that still has the old date. Inject local status for BOD-62.
          applyLiveTaskOptimisticPatch(id, optimisticValues);
          if (typeof values.status === "string") {
            nudgeDynamicIslandTasksRefresh();
          }
        } else if (table === "contacts") {
          // Languages / emails / phones / social / portal: live overlay so the
          // detail pane keeps the optimistic row while PowerSync watch lags
          // (resolveLocalOrApiRows ignores newer apiContacts once SQLite has rows).
          applyLiveContactOptimisticPatch(id, optimisticValues);
        } else if (table === "organizations") {
          // Same live-overlay pattern as contacts — apiOrganizations alone is
          // ignored once local SQLite rows exist.
          applyLiveOrganizationOptimisticPatch(id, optimisticValues);
        }
        const mustAwaitRest =
          authenticated &&
          ("agentChatId" in values ||
            "linkedCommitShas" in values ||
            "moneybirdContactId" in values ||
            "healthCheckMode" in values ||
            "healthCheckDomain" in values ||
            "hourlyRateCents" in values ||
            "budgets" in values ||
            (table === "documents" &&
              Object.prototype.hasOwnProperty.call(values, "title")) ||
            (table === "meetings" &&
              (Object.prototype.hasOwnProperty.call(values, "title") ||
                Object.prototype.hasOwnProperty.call(values, "startAt") ||
                Object.prototype.hasOwnProperty.call(values, "endAt") ||
                Object.prototype.hasOwnProperty.call(values, "location"))) ||
            (table === "tasks" && typeof values.status === "string") ||
            (table === "tasks" && taskPatchChangesTaskScope(values)) ||
            (table === "letters" && letterPatchRequiresVaultRelocate(values)));
        if (mustAwaitRest) {
          const result = await persistLocalAndMaybeRest();
          if ("linkedCommitShas" in values) {
            void softRefreshApiTasks();
          }
          if (
            table === "projects" &&
            ("healthCheckMode" in values ||
              "healthCheckDomain" in values ||
              "hourlyRateCents" in values ||
              "budgets" in values)
          ) {
            void softRefreshApiProjects();
          }
          return result;
        }
        void persistLocalAndMaybeRest();
        return;
      }
      if (!authenticated) return;
      if (table === "tasks") {
        const updated = await client.requestJson<ApiTask>(path, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(apiValues),
        });
        await applyTaskServerRow(updated);
        if ("links" in apiValues || "agentChatId" in apiValues || "linkedCommitShas" in apiValues) {
          void softRefreshApiTasks();
        }
        return typeof updated?.number === "number"
          ? { number: updated.number }
          : undefined;
      }
      if (table === "meetings") {
        // Optimistic first — never block the title/schedule UI on Google/REST.
        applyLiveMeetingOptimisticPatch(id, values);
        void client
          .requestJson<ApiMeeting>(path, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(values),
          })
          .then((updated) => {
            void applyMeetingServerRow(updated);
            if (meetingPatchNeedsApiRefresh) {
              void softRefreshApiMeetings();
            }
          })
          .catch((error) => {
            console.warn("[desktop] meeting patch REST failed", error);
          });
        return;
      }
      if (table === "documents") {
        // Same pattern as meetings — tree rename should not wait on REST.
        applyLiveDocumentOptimisticPatch(id, values);
        void client
          .requestJson(path, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(values),
          })
          .catch((error) => {
            console.warn("[desktop] document patch REST failed", error);
          });
        return;
      }
      await client.requestJson(path, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(values),
      });
      if (table === "projects") {
        applyLiveProjectOptimisticPatch(id, values);
        if (
          "type" in values ||
          "githubRepository" in values ||
          "localPath" in values ||
          "developmentPath" in values ||
          "productionPath" in values ||
          "localWorkingDirectory" in values ||
          "developmentLocation" in values ||
          "productionLocation" in values ||
          "development" in values ||
          "production" in values ||
          "channel" in values ||
          "localLocation" in values ||
          "healthCheckMode" in values ||
          "healthCheckDomain" in values ||
          "hourlyRateCents" in values ||
          "budgets" in values
        ) {
          void softRefreshApiProjects();
        }
      }
      if (table === "organizations") {
        applyLiveOrganizationOptimisticPatch(id, values);
      }
      if (table === "contacts") {
        applyLiveContactOptimisticPatch(id, values);
      }
      if (table === "letters") {
        applyApiLetterPatch(id, values);
      }
    },
    [
      applyLiveContactOptimisticPatch,
      applyLiveDocumentOptimisticPatch,
      applyApiLetterPatch,
      applyLiveMeetingOptimisticPatch,
      applyOptimisticEntityPatch,
      applyLiveOrganizationOptimisticPatch,
      applyLiveProjectOptimisticPatch,
      applyLiveTaskOptimisticPatch,
      authenticated,
      client,
      entityPatchPath,
      getLocalTaskStatus,
      powerSync,
      softRefreshApiProjects,
      softRefreshApiMeetings,
      softRefreshApiTasks,
      toSnakeFields,
    ],
  );

  const removeFromApiCache = useCallback((table: SoftDeletableTable, id: string) => {
    if (table === "tasks") {
      setApiTasks((rows) => rows?.filter((row) => row.id !== id) ?? null);
      setApiInboxTasks((rows) => rows?.filter((row) => row.id !== id) ?? null);
      return;
    }
    if (table === "projects") {
      setApiProjects((rows) => rows?.filter((row) => row.id !== id) ?? null);
      return;
    }
    if (table === "areas") {
      setApiAreas((rows) => rows?.filter((row) => row.id !== id) ?? null);
      return;
    }
    if (table === "letters") {
      setApiLetters((rows) => rows?.filter((row) => row.id !== id) ?? null);
      return;
    }
    if (table === "meetings") {
      setApiMeetings((rows) => rows?.filter((row) => row.id !== id) ?? null);
      setLiveMeetingsById?.((current) => {
        if (!current.has(id)) return current;
        const next = new Map(current);
        next.delete(id);
        return next;
      });
      return;
    }
    if (table === "contacts") {
      setApiContacts((rows) => rows?.filter((row) => row.id !== id) ?? null);
      setLiveContactsById?.((current) => {
        if (!current.has(id)) return current;
        const next = new Map(current);
        next.delete(id);
        return next;
      });
      return;
    }
    if (table === "organizations") {
      setApiOrganizations((rows) => rows?.filter((row) => row.id !== id) ?? null);
      return;
    }
    setApiDocuments((rows) => rows?.filter((row) => row.id !== id) ?? null);
  }, [
    setApiAreas,
    setApiContacts,
    setApiDocuments,
    setApiInboxTasks,
    setApiLetters,
    setApiMeetings,
    setApiOrganizations,
    setApiProjects,
    setApiTasks,
    setLiveContactsById,
    setLiveMeetingsById,
  ]);

  const softDeleteViaPowerSyncOrApi = useCallback(
    async (table: SoftDeletableTable, id: string) => {
      const path = entityPatchPath(table, id);
      if (powerSync.ready && powerSync.patchMetadata) {
        await powerSync.patchMetadata(table, id, {
          deleted_at: new Date().toISOString(),
        });
        removeFromApiCache(table, id);
        if (!authenticated) {
          throw new Error("Sign in to delete.");
        }
        if (shouldSkipRestEntityWrite(powerSync)) {
          try {
            const uploaded = await powerSync.flushCrudUpload();
            if (shouldSkipRestAfterCrudFlush(uploaded)) return;
          } catch (error) {
            console.warn(
              `[desktop] PowerSync delete upload flush failed for ${table}; falling back to REST`,
              error,
            );
          }
        }
        try {
          await client.requestJson(path, { method: "DELETE" });
        } catch {
          // Soft-delete remains queued for PowerSync upload.
        }
        return;
      }
      if (!authenticated) {
        throw new Error("Sign in to delete.");
      }
      await client.requestJson(path, { method: "DELETE" });
      removeFromApiCache(table, id);
    },
    [authenticated, client, entityPatchPath, powerSync, removeFromApiCache],
  );

  return {
    toSnakeFields,
    seedDocumentLocal,
    patchViaPowerSyncOrApi,
    mergeMeetingLocalFields: applyLiveMeetingOptimisticPatch,
    softDeleteViaPowerSyncOrApi,
    softRefreshApiTasks,
    softRefreshApiDocuments,
    softRefreshApiMeetings,
  };
}
