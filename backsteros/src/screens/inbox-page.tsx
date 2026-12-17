import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";

import {
  CommunicationChatView,
  HairlineEmptyFigure,
  RegisterEntityDeleteAction,
  RegisterEntityDuplicateAction,
  TASK_SIDE_PANEL_TERMINAL_ID,
  TaskAgentsPanel,
  TaskDetailView,
  TaskLinkedCommitSection,
  buildAssigneeDropdownOptions,
  buildEmailRelatedPropertyOptions,
  buildInboxTaskListItem,
  buildOrganizationDropdownOptions,
  buildProjectDropdownOptions,
  buildTaskRelatedDropdownOptions,
  encodeTaskSlug,
  findInboxItemBySlugOrId,
  getInboxHrefAfterRemovingItem,
  getInboxItemDisplayId,
  getInboxTaskRouteSlugForTask,
  getProjectTaskHref,
  resolveDuplicatedTaskHref,
  resolveSupportParties,
  type InboxListItem,
  type InboxTaskListItem,
} from "@backsteros/ui";

import { DesktopTaskActivityPanel } from "../components/desktop-task-activity-panel";
import { DesktopTaskLayout } from "../components/desktop-task-layout";
import { DesktopTaskSidePanelToggle } from "../components/desktop-task-side-panel-context";
import { TaskShellWorkspace } from "../components/task-shell-workspace";
import { resolveTaskShellCwd } from "../lib/task-shell-cwd";
import { useTaskAgentCandidates } from "../lib/use-task-agent-candidates";
import { navigateToHref } from "../router/navigate-href";
import { useDesktopSectionBreadcrumb } from "../lib/use-desktop-breadcrumb";
import { useTaskFileAttachments } from "../lib/use-task-file-attachments";
import { useDesktopAvatarSrcMap, withOrganizationAvatarSrc } from "../lib/avatar-src";
import { useDesktopApi } from "../lib/api-context";
import { usePostTaskTimerActivity } from "../lib/use-post-task-timer-activity";
import { useTaskDescriptionImages } from "../lib/task-description-images";
import { useDesktopTaskDescription } from "../lib/use-task-description";
import { useTaskLabelDropdownOptions } from "../lib/task-label-options";
import { useEnsureProjectVault } from "../lib/use-ensure-project-vault";
import {
  buildDocumentLinkOptions,
  buildEmailLinkOptions,
  buildLetterLinkOptions,
} from "../lib/task-link-picker-options";
import { useAgentMail } from "../lib/agentmail-context";
import { useInboxListSessionPin } from "../lib/inbox/inbox-list-session-context";
import { useInboxModeModel } from "../lib/inbox/inbox-mode-model";
import { inboxModeEmptyLabel } from "../shell/app-shell-inbox-side-panel";
import { rememberSectionEntryHrefs } from "../lib/section-entry-store";
import {
  useKeepAliveActive,
  useKeepAliveFrozen,
  useShellLocation,
  useShellParams,
} from "../lib/shell-route-keep-alive";
import {
  useDesktopWorkspaceActions,
  useDesktopWorkspaceDocuments,
  useDesktopWorkspacePeople,
  useDesktopWorkspaceProjects,
  useDesktopWorkspaceTasks,
} from "../lib/workspace-data";
import { parseTaskLinks } from "../lib/workspace/row-mappers";

type MovedToProjectNotice = {
  projectKey: string;
  projectName: string;
  taskNumber: number;
};

function resolveInboxTaskFromWorkspace(
  inboxItems: readonly InboxListItem[],
  allTasks: ReturnType<typeof useDesktopWorkspaceTasks>["allTasks"],
  itemId: string): InboxTaskListItem | null {
  const fromList = findInboxItemBySlugOrId(inboxItems, itemId);
  if (fromList?.kind === "task") return fromList;

  const normalized = itemId.trim().toLowerCase();
  const full = allTasks.find((task) => {
    if (task.id === itemId) return true;
    const slug = getInboxTaskRouteSlugForTask({
      number: task.number,
      projectKey: task.projectKey,
    });
    return (
      slug === normalized ||
      slug.toLowerCase() === normalized ||
      encodeTaskSlug(task.projectKey ?? "in", task.number) === normalized
    );
  });
  if (!full) return null;

  return buildInboxTaskListItem({
    id: full.id,
    title: full.title,
    number: full.number ?? 0,
    status: full.status,
    priority: full.priority,
    dueDate:
      typeof full.dueDate === "number"
        ? full.dueDate
        : full.dueDate
          ? full.dueDate.getTime()
          : null,
    updatedAt: full.updatedAt ?? Date.now(),
    // List SQL omits description — useDesktopTaskDescription loads from SQLite.
    description: null,
    projectId: full.projectId,
    projectKey: full.projectKey ?? null,
    projectName: full.projectName ?? null,
    assigneeId: full.assigneeId ?? null,
    inbox: full.inbox ?? false,
    agentCreatedAt: full.agentCreatedAt ?? null,
    agentInboxApprovedAt: full.agentInboxApprovedAt ?? null,
    inboxUpdatedAt: full.inboxUpdatedAt ?? null,
    support: full.support ?? null,
    notification: full.notification ?? null,
  });
}

export function InboxPage() {
  return <InboxPageBody />;
}

function InboxPageBody() {
  const navigate = useNavigate();
  const location = useShellLocation();
  const { itemId: routeItemId } = useShellParams() as { itemId?: string };
  const keepAliveActive = useKeepAliveActive();
  const keepAliveFrozen = useKeepAliveFrozen();
  // Same model as the side panel — detail and list always agree on which
  // rows belong to Notifications / Messages / Agents.
  const {
    listMode,
    items: inboxItems,
    modeItems: modeInboxItems,
    messages,
    pending: inboxPending,
    chat,
  } = useInboxModeModel();
  const { allTasks, taskDetails } =
    useDesktopWorkspaceTasks();
  const { knowledgeDocuments, projectDocuments } =
    useDesktopWorkspaceDocuments();
  const { contacts, organizations } = useDesktopWorkspacePeople();
  const { projects, letters } = useDesktopWorkspaceProjects();
  const workspace = useDesktopWorkspaceActions();
  const { client } = useDesktopApi();
  const requestJson = useCallback(
    <T,>(path: string, init?: RequestInit) => client.requestJson<T>(path, init),
    [client],
  );
  const agentMail = useAgentMail();
  const { unpinInboxListItem } = useInboxListSessionPin();
  const documentLinkOptions = useMemo(
    () =>
      buildDocumentLinkOptions(
        [...knowledgeDocuments, ...projectDocuments],
        projects,
      ),
    [knowledgeDocuments, projectDocuments, projects]);
  const letterLinkOptions = useMemo(
    () => buildLetterLinkOptions(letters, projects),
    [letters, projects]);
  const emailLinkOptions = useMemo(
    () =>
      keepAliveFrozen ? [] : buildEmailLinkOptions(agentMail.messages),
    [agentMail.messages, keepAliveFrozen]);
  const emailRelatedOptions = useMemo(
    () =>
      keepAliveFrozen
        ? []
        : buildEmailRelatedPropertyOptions(agentMail.messages),
    [agentMail.messages, keepAliveFrozen]);
  const [movedNotice, setMovedNotice] = useState<MovedToProjectNotice | null>(
    null);
  const [activityFeedBump, setActivityFeedBump] = useState(0);
  const [fetchedLinkedCommitShas, setFetchedLinkedCommitShas] = useState<
    string[]
  >([]);
  const [linkedCommitShasOverride, setLinkedCommitShasOverride] = useState<
    string[] | null
  >(null);
  const [activeSideSurfaceId, setActiveSideSurfaceId] = useState<string | null>(
    TASK_SIDE_PANEL_TERMINAL_ID,
  );
  const [terminalSessionKey, setTerminalSessionKey] = useState(0);
  const [openCommitPickerRequest, setOpenCommitPickerRequest] = useState(0);

  // Side panel owns opening the first row at `/inbox`. Detail only follows
  // `itemId` from the keep-alive snapshot / router.
  const itemId = routeItemId;

  const selectedChat = useMemo(() => {
    if (!itemId || listMode !== "messages") return null;
    const id = decodeURIComponent(itemId);
    return (
      messages.conversations.find((row) => row.id === id) ??
      (chat.detail?.id === id ? chat.detail : null)
    );
  }, [chat.detail, itemId, listMode, messages.conversations]);

  const selectedTask = useMemo(() => {
    if (!itemId || selectedChat) return null;
    return resolveInboxTaskFromWorkspace(
      inboxItems,
      allTasks,
      itemId);
  }, [allTasks, inboxItems, itemId, selectedChat]);

  const selectedRowId = selectedChat?.id ?? selectedTask?.id ?? null;
  const inModeList = useMemo(
    () =>
      selectedRowId != null &&
      modeInboxItems.some((item) => item.id === selectedRowId),
    [modeInboxItems, selectedRowId],
  );
  // While the mode's sources are still arriving, trust the route so we don't
  // flash empty / yank the URL before the row appears in modeInboxItems.
  const inList = inModeList || (inboxPending && selectedRowId != null);

  // Open chat rows in the shared Chatwoot hook (detail + SSE + send).
  const selectedChatId = selectedChat?.id ?? null;
  const { selectedId: chatSelectedId, selectConversation } = chat;
  useEffect(() => {
    if (!keepAliveActive) return;
    if (chatSelectedId === selectedChatId) return;
    selectConversation(selectedChatId);
  }, [chatSelectedId, keepAliveActive, selectConversation, selectedChatId]);

  // When the open row leaves the current mode list (approve / complete / mode
  // switch / …), leave the detail too — otherwise allTasks fallback keeps
  // showing a finished or other-mode item while the side panel is empty.
  // Skip while the moved-to-project banner is up, or before inbox is ready.
  const leftInboxNavKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!keepAliveActive || keepAliveFrozen || movedNotice || inboxPending) {
      leftInboxNavKeyRef.current = null;
      return;
    }
    if (!selectedRowId || inModeList) {
      leftInboxNavKeyRef.current = null;
      return;
    }
    const nextHref =
      getInboxHrefAfterRemovingItem(modeInboxItems, selectedRowId) ?? null;
    const target = nextHref ?? "/inbox";
    const navKey = `${selectedRowId}:${listMode}:${target}`;
    // Avoid warm-flip storms when keep-alive still resolves the finished row.
    if (leftInboxNavKeyRef.current === navKey) return;
    leftInboxNavKeyRef.current = navKey;
    // Clear the section-root seed before navigating to `/inbox`, otherwise
    // resolveAppHref expands back to this finished item.
    rememberSectionEntryHrefs({ inbox: nextHref });
    navigateToHref(navigate, target, { replace: true });
  }, [
    keepAliveActive,
    keepAliveFrozen,
    inModeList,
    inboxPending,
    listMode,
    modeInboxItems,
    movedNotice,
    navigate,
    selectedRowId,
  ]);

  // Inbox list items omit assignee; join full task row for detail chrome.
  const selectedTaskRecord = useMemo(
    () =>
      selectedTask
        ? (allTasks.find((entry) => entry.id === selectedTask.id) ?? null)
        : null,
    [allTasks, selectedTask],
  );

  useEnsureProjectVault(
    keepAliveActive ? selectedTaskRecord?.projectId : null);

  const taskAgents = useTaskAgentCandidates(
    selectedTaskRecord?.projectKey ?? null,
  );

  const bumpActivityFeed = useCallback(() => {
    setActivityFeedBump((n) => n + 1);
  }, []);
  const postTimerActivity = usePostTaskTimerActivity(
    selectedTask?.id,
    bumpActivityFeed,
  );

  const {
    description: fetchedDescription,
    rememberDescription,
  } = useDesktopTaskDescription(selectedTask?.id, {
    enabled: keepAliveActive && Boolean(selectedTask?.id),
  });

  const { onUploadImages, resolveImageSrc } = useTaskDescriptionImages(
    selectedTask?.id ?? "");

  const {
    attachments: fileAttachments,
    uploading: fileUploading,
    uploadFile,
    remove: removeFileAttachment,
    open: openFileAttachment,
  } = useTaskFileAttachments(selectedTask?.id, {
    enabled: keepAliveActive && Boolean(selectedTask?.id),
  });

  const displayId = selectedTask ? getInboxItemDisplayId(selectedTask) : null;
  const showDetailChrome = Boolean(
    selectedTask && (inList || movedNotice),
  );
  const chatLabel = selectedChat
    ? selectedChat.contactName?.trim() ||
      selectedChat.contactEmail?.trim() ||
      selectedChat.contactPhone?.trim() ||
      "Chat"
    : null;
  useDesktopSectionBreadcrumb(
    selectedChat && inList && chatLabel
      ? [{ label: "Inbox", href: "/inbox" }, { label: chatLabel }]
      : showDetailChrome && selectedTask
      ? [
          { label: "Inbox", href: "/inbox" },
          {
            label: displayId
              ? `${displayId} ${selectedTask.title}`
              : selectedTask.title,
          },
        ]
      : [{ label: "Inbox" }],
    { enabled: keepAliveActive });

  useEffect(() => {
    setMovedNotice(null);
    setActiveSideSurfaceId(TASK_SIDE_PANEL_TERMINAL_ID);
    setTerminalSessionKey((n) => n + 1);
    setLinkedCommitShasOverride(null);
  }, [itemId]);

  // When PowerSync list lag drops `linkedCommitShas` (e.g. CLI link), hydrate
  // from REST so Changes stay visible — same as task page.
  useEffect(() => {
    if (!selectedTask?.id) {
      setFetchedLinkedCommitShas([]);
      setLinkedCommitShasOverride(null);
      return;
    }
    const taskId = selectedTask.id;
    setLinkedCommitShasOverride(null);
    let cancelled = false;
    void client
      .requestJson<{ linkedCommitShas?: string[] | null }>(
        `/api/v1/tasks/${encodeURIComponent(taskId)}`,
      )
      .then((row) => {
        if (cancelled) return;
        const shas = Array.isArray(row.linkedCommitShas)
          ? row.linkedCommitShas.filter(
              (sha): sha is string =>
                typeof sha === "string" &&
                /^[0-9a-fA-F]{7,64}$/.test(sha.trim()),
            )
          : [];
        setFetchedLinkedCommitShas(shas);
      })
      .catch(() => {
        if (!cancelled) setFetchedLinkedCommitShas([]);
      });
    return () => {
      cancelled = true;
    };
  }, [client, selectedTask?.id]);

  const contactAvatarSrc = useDesktopAvatarSrcMap(
    "contact",
    keepAliveFrozen ? [] : contacts);

  const organizationAvatarSrc = useDesktopAvatarSrcMap(
    "organization",
    keepAliveFrozen ? [] : organizations);

  const assigneeOptions = useMemo(
    () =>
      buildAssigneeDropdownOptions(contacts, { avatarSrcById: contactAvatarSrc }),
    [contactAvatarSrc, contacts]);

  const relatedOptions = useMemo(
    () =>
      buildTaskRelatedDropdownOptions({
        contactOptions: assigneeOptions,
        organizationOptions: buildOrganizationDropdownOptions(
          withOrganizationAvatarSrc(organizations, organizationAvatarSrc),
          { includeNone: false },
        ),
        emailOptions: emailRelatedOptions,
      }),
    [
      assigneeOptions,
      emailRelatedOptions,
      organizationAvatarSrc,
      organizations,
    ],
  );
  const labelOptions = useTaskLabelDropdownOptions();

  const projectOptions = useMemo(
    () =>
      buildProjectDropdownOptions(
        projects.map((project) => ({
          key: project.key,
          name: project.name,
          icon: project.icon,
          type: project.type,
          status: project.status,
        })),
        { includeNone: false }),
    [projects]);

  const handleDeleteTask = useCallback(async () => {
    if (!selectedTask) {
      return { ok: false as const, error: "Task is required." };
    }
    try {
      const nextHref = getInboxHrefAfterRemovingItem(
        modeInboxItems,
        selectedTask.id,
      );
      unpinInboxListItem(selectedTask.id);
      rememberSectionEntryHrefs({ inbox: nextHref ?? null });
      await workspace.softDeleteTask(selectedTask.id);
      navigateToHref(navigate, nextHref ?? "/inbox", { replace: true });
      return { ok: true as const };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof Error ? error.message : "Failed to delete task.",
      };
    }
  }, [
    modeInboxItems,
    navigate,
    selectedTask,
    unpinInboxListItem,
    workspace,
  ]);

  const handleDeleteChatConversation = useCallback(async () => {
    if (!selectedChat) {
      return { ok: false as const, error: "Conversation is required." };
    }
    const nextHref = getInboxHrefAfterRemovingItem(
      modeInboxItems,
      selectedChat.id,
    );
    unpinInboxListItem(selectedChat.id);
    rememberSectionEntryHrefs({ inbox: nextHref ?? null });
    navigateToHref(navigate, nextHref ?? "/inbox", { replace: true });
    return chat.deleteConversation(selectedChat.id);
  }, [
    chat,
    modeInboxItems,
    navigate,
    selectedChat,
    unpinInboxListItem,
  ]);

  const chatDeleteEntityLabel =
    selectedChat?.contactName?.trim() ||
    selectedChat?.contactEmail?.trim() ||
    selectedChat?.contactPhone?.trim() ||
    "this conversation";

  const handleDuplicateTask = useCallback(async () => {
    if (!selectedTask) {
      return { ok: false as const, error: "Task is required." };
    }
    try {
      const created = await workspace.duplicateTask(selectedTask.id);
      const projectKey = selectedTask.projectKey ?? null;
      const project =
        projectKey != null
          ? (projects.find((entry) => entry.key === projectKey) ??
            null)
          : selectedTask.projectId
            ? (projects.find(
                (entry) => entry.id === selectedTask.projectId) ?? null)
            : null;
      navigateToHref(
        navigate,
        resolveDuplicatedTaskHref({
          id: created.id,
          number: created.number,
          projectKey: project?.key ?? projectKey,
        }));
      return { ok: true as const };
    } catch (error) {
      return {
        ok: false as const,
        error:
          error instanceof Error ? error.message : "Failed to duplicate task.",
      };
    }
  }, [navigate, projects, selectedTask, workspace]);

  const handleProjectChange = useCallback(
    (next: string | null) => {
      if (!selectedTask) return;
      const nextProject = next
        ? projects.find((entry) => entry.key === next) ?? null
        : null;
      void workspace
        .patchTask(selectedTask.id, {
          projectId: nextProject?.id ?? null,
          inbox: !nextProject,
          // Keep triage until the user explicitly changes status.
          ...(nextProject ? {} : { status: "triage" }),
        })
        .then((result) => {
          if (!nextProject) {
            setMovedNotice(null);
            return;
          }
          const taskNumber =
            typeof result?.number === "number" && result.number > 0
              ? result.number
              : selectedTask.number != null && selectedTask.number > 0
                ? selectedTask.number
                : null;
          if (taskNumber == null) {
            setMovedNotice(null);
            return;
          }
          setMovedNotice({
            projectKey: nextProject.key,
            projectName: nextProject.name,
            taskNumber,
          });
        });
      if (!nextProject) {
        setMovedNotice(null);
      }
    },
    [projects, selectedTask, workspace]);

  // Hide detail when the URL still points at a row outside this mode's list
  // (e.g. Agents empty while a Notifications task remains in the path).
  // Keep rendering when the moved-to-project banner is up.
  if (selectedChat && inList) {
    return (
      <>
        {keepAliveActive ? (
          <RegisterEntityDeleteAction
            entityLabel={chatDeleteEntityLabel}
            confirmLabel="Delete conversation"
            actionVerb="Delete"
            onDelete={handleDeleteChatConversation}
          />
        ) : null}
        <div className="inbox-detail-layout inbox-chat-detail" data-content-detail>
          <CommunicationChatView
            pane="thread"
            conversations={messages.conversations}
            selectedId={selectedChat.id}
            detail={chat.detail?.id === selectedChat.id ? chat.detail : null}
            detailLoading={chat.detailLoading}
            error={chat.error}
            typingIds={chat.typingIds}
            onSelect={selectConversation}
            onSend={chat.sendMessage}
            onTypingChange={chat.setTyping}
          />
        </div>
      </>
    );
  }

  if (!selectedTask || (!inList && !movedNotice)) {
    // A route row that has not arrived yet is not "not found".
    const notFound = Boolean(!selectedRowId && itemId && !inboxPending);
    const emptyLabel = inboxModeEmptyLabel(listMode);
    return (
      <div className="inbox-detail-layout" data-content-detail>
        <div className="inbox-detail-empty">
          {notFound ? (
            <p>Item not found.</p>
          ) : (
            <HairlineEmptyFigure
              figure="stack"
              size={220}
              label={emptyLabel}
              caption={emptyLabel}
            />
          )}
        </div>
      </div>
    );
  }

  const resolvedProjectKey =
    selectedTask.projectKey ??
    selectedTaskRecord?.projectKey ??
    null;
  const project =
    projects.find((entry) => entry.key === resolvedProjectKey) ??
    (selectedTaskRecord?.projectId
      ? projects.find(
          (entry) => entry.id === selectedTaskRecord.projectId) ?? null
      : null);
  const resolvedAssigneeId = selectedTaskRecord?.assigneeId ?? null;
  const assignee =
    contacts.find((entry) => entry.id === resolvedAssigneeId) ?? null;
  const supportParties = resolveSupportParties({
    task: {
      contactId: selectedTaskRecord?.contactId,
      relatedContactIds: selectedTaskRecord?.relatedContactIds ?? [],
      relatedOrganizationIds:
        selectedTaskRecord?.relatedOrganizationIds ?? [],
    },
    contacts,
    organizations,
    contactAvatarSrc,
    organizationAvatarSrc,
  });
  const deleteEntityLabel = displayId
    ? `task ${displayId}`
    : "task";

  const workingDirectory =
    (project as { localPath?: string | null } | null)?.localPath ??
    project?.localWorkingDirectory ??
    null;
  const hasProject = Boolean(project?.id ?? selectedTask.projectId);
  const statusDisabled = !hasProject;
  const isCodebaseProject =
    project?.type === "codebase" && Boolean(project.id);
  const canLinkCommit =
    Boolean(isCodebaseProject) &&
    Boolean(project?.githubRepository?.trim());
  const shellCwd = resolveTaskShellCwd(
    project as
      | {
          localPath?: string | null;
          development?: {
            kind: "local" | "server";
            path: string;
            host?: string | null;
          } | null;
          developmentLocation?: string | null;
          localWorkingDirectory?: string | null;
        }
      | null,
  );
  const linkedCommitShas = (() => {
    if (linkedCommitShasOverride != null) {
      return linkedCommitShasOverride;
    }
    const fromRecord = Array.isArray(selectedTaskRecord?.linkedCommitShas)
      ? selectedTaskRecord!.linkedCommitShas!
      : [];
    const fromDetails = Array.isArray(taskDetails[selectedTask.id]?.linkedCommitShas)
      ? taskDetails[selectedTask.id]!.linkedCommitShas!
      : [];
    const normalize = (values: string[]) =>
      values
        .filter(
          (sha): sha is string =>
            typeof sha === "string" && /^[0-9a-fA-F]{7,64}$/.test(sha.trim()),
        )
        .map((sha) => sha.trim());
    const recordShas = normalize(fromRecord);
    const detailShas = normalize(fromDetails);
    const fetchedShas = normalize(fetchedLinkedCommitShas);
    if (recordShas.length > 0) return recordShas;
    if (detailShas.length > 0) return detailShas;
    return fetchedShas;
  })();
  const projectTaskHref =
    movedNotice != null
      ? getProjectTaskHref(movedNotice.projectKey, movedNotice.taskNumber)
      : project
        ? getProjectTaskHref(project.key, selectedTask.number)
        : null;

  const sidePanelSurfaces = isCodebaseProject
    ? [
        {
          id: TASK_SIDE_PANEL_TERMINAL_ID,
          label: taskAgents.tabLabel,
          kind: "terminal" as const,
        },
        ...linkedCommitShas.map((sha) => ({
          id: sha,
          label: sha.slice(0, 7),
          kind: "commit" as const,
        })),
      ]
    : [];
  const activeSideSurface =
    sidePanelSurfaces.find((surface) => surface.id === activeSideSurfaceId)
      ?.id ??
    sidePanelSurfaces[0]?.id ??
    null;

  const linkedCommitPanel =
    isCodebaseProject && project
      ? ({
          collapsed,
        }: {
          collapsed: boolean;
        }) => (
          <TaskLinkedCommitSection
            projectId={project.id}
            defaultBranch={null}
            linkedCommitShas={linkedCommitShas}
            activeSurfaceId={activeSideSurface}
            onActiveSurfaceChange={setActiveSideSurfaceId}
            openPickerRequest={openCommitPickerRequest}
            requestJson={requestJson}
            canLinkCommits={canLinkCommit}
            terminalTabVisible
            terminalTabLabel={taskAgents.tabLabel}
            terminalPane={
              <TaskShellWorkspace
                key={`${selectedTask.id}-${terminalSessionKey}`}
                active={
                  !collapsed &&
                  activeSideSurface === TASK_SIDE_PANEL_TERMINAL_ID
                }
                taskId={selectedTask.id}
                cwd={shellCwd ?? workingDirectory}
                assigneeName={assignee?.name ?? null}
                linkedCommitShas={linkedCommitShas}
                agentsPane={() => (
                  <TaskAgentsPanel
                    candidates={taskAgents.candidates}
                    loading={taskAgents.loading}
                    roomKnown={taskAgents.roomKnown}
                  />
                )}
              />
            }
            onLinkCommit={async (sha) => {
              const next = [
                ...linkedCommitShas.filter(
                  (entry) => entry.toLowerCase() !== sha.toLowerCase(),
                ),
                sha,
              ].slice(0, 20);
              setLinkedCommitShasOverride(next);
              setFetchedLinkedCommitShas(next);
              await workspace.patchTask(selectedTask.id, {
                linkedCommitShas: next,
              });
              setActiveSideSurfaceId(sha);
            }}
            onUnlinkCommit={async (sha) => {
              const next = linkedCommitShas.filter(
                (entry) => entry.toLowerCase() !== sha.toLowerCase(),
              );
              setLinkedCommitShasOverride(next);
              setFetchedLinkedCommitShas(next);
              await workspace.patchTask(selectedTask.id, {
                linkedCommitShas: next,
              });
              setActiveSideSurfaceId(
                activeSideSurface === sha
                  ? next[next.length - 1] ?? TASK_SIDE_PANEL_TERMINAL_ID
                  : activeSideSurface,
              );
            }}
          />
        )
      : null;

  return (
    <>
      {keepAliveActive ? (
        <>
          <RegisterEntityDuplicateAction onDuplicate={handleDuplicateTask} />
          <RegisterEntityDeleteAction
            entityLabel={deleteEntityLabel}
            onDelete={handleDeleteTask}
          />
        </>
      ) : null}
      <DesktopTaskLayout
        taskId={selectedTask.id}
        preferWideTaskPanel={!isCodebaseProject}
        sidePanel={linkedCommitPanel}
        sidePanelSurfaces={sidePanelSurfaces}
        sidePanelActiveSurfaceId={activeSideSurface}
        onActivateSidePanelSurface={setActiveSideSurfaceId}
        sidePanelCanAddSurface={canLinkCommit && linkedCommitShas.length < 20}
        onAddSidePanelSurface={() => {
          setOpenCommitPickerRequest((n) => n + 1);
        }}
      >
      <TaskDetailView
        sectionLabel="Inbox"
        copyIdShortcutEnabled={keepAliveActive}
        timerRowEnd={
          isCodebaseProject ? <DesktopTaskSidePanelToggle /> : null
        }
        headerMeta={
          movedNotice && projectTaskHref && !inList ? (
            <div className="inbox-moved-banner" role="status">
              <span>
                Moved into{" "}
                <Link
                  className="inbox-moved-banner__link"
                  to={projectTaskHref}
                >
                  {movedNotice.projectName}
                </Link>
                .
              </span>
            </div>
          ) : null
        }
        task={{
          id: selectedTask.id,
          title: selectedTask.title,
          status: selectedTaskRecord?.status ?? selectedTask.status,
          priority: selectedTaskRecord?.priority ?? selectedTask.priority,
          dueDate:
            selectedTaskRecord?.dueDate ?? selectedTask.dueDate ?? null,
          assigneeId: resolvedAssigneeId,
          assigneeName: assignee?.name ?? null,
          contactId: selectedTaskRecord?.contactId ?? null,
          relatedContactIds: selectedTaskRecord?.relatedContactIds ?? [],
          relatedOrganizationIds:
            selectedTaskRecord?.relatedOrganizationIds ?? [],
          linkedEmailIds: selectedTaskRecord?.linkedEmailIds ?? [],
          projectKey: project?.key ?? resolvedProjectKey,
          projectName: project?.name ?? selectedTask.projectName ?? null,
          agentCreatedAt: selectedTaskRecord?.agentCreatedAt ?? selectedTask.agentCreatedAt ?? null,
          agentInboxApprovedAt:
            selectedTaskRecord?.agentInboxApprovedAt ??
            selectedTask.agentInboxApprovedAt ??
            null,
          trackedMinutes: selectedTaskRecord?.trackedMinutes ?? null,
          trackedDurationSeconds:
            selectedTaskRecord?.trackedDurationSeconds ?? null,
          support: selectedTaskRecord?.support ?? selectedTask.support ?? false,
          description: fetchedDescription,
          links: parseTaskLinks(
            taskDetails[selectedTask.id]?.links),
          displayId: getInboxItemDisplayId(selectedTask),
        }}
        statusDisabled={statusDisabled}
        onStatusChange={
          statusDisabled
            ? undefined
            : (next) => {
                void workspace.patchTask(selectedTask.id, { status: next });
              }
        }
        onPriorityChange={(next) => {
          void workspace.patchTask(selectedTask.id, { priority: next });
        }}
        onTrackedDurationSecondsChange={(seconds) => {
          const trackedMinutes =
            seconds != null && seconds >= 60 ? Math.floor(seconds / 60) : null;
          void workspace.patchTask(selectedTask.id, {
            trackedDurationSeconds: seconds,
            trackedMinutes,
          });
        }}
        onTimerSessionChange={postTimerActivity}
        timerSession={{
          kind: "task",
          entityId: selectedTask.id,
          title: selectedTask.title,
          subtitle: getInboxItemDisplayId(selectedTask),
          statusKey: selectedTaskRecord?.status ?? selectedTask.status,
          href: location.pathname,
        }}
        onDueDateChange={(next) => {
          void workspace.patchTask(selectedTask.id, {
            dueDate: next ? next.toISOString() : null,
          });
        }}
        onAssigneeChange={(next) => {
          void workspace.patchTask(selectedTask.id, { assigneeId: next });
        }}
        onRelatedChange={(related) => {
          void workspace.patchTask(selectedTask.id, {
            relatedContactIds: related.contactIds,
            relatedOrganizationIds: related.organizationIds,
            linkedEmailIds: related.emailIds,
          });
        }}
        onLabelChange={(labelIds) => {
          void workspace.patchTask(selectedTask.id, { labelIds });
        }}
        labelOptions={labelOptions}
        onProjectChange={handleProjectChange}
        onSaveDescription={(description) => {
          rememberDescription(description);
          void workspace.patchTask(selectedTask.id, { description });
        }}
        onUploadImages={onUploadImages}
        resolveImageSrc={resolveImageSrc}
        onChangeLinks={(links) => {
          void workspace.patchTask(selectedTask.id, { links });
        }}
        fileAttachments={fileAttachments}
        fileUploading={fileUploading}
        onUploadFile={async (file) => {
          await uploadFile(file);
        }}
        onRemoveFile={removeFileAttachment}
        onOpenFile={openFileAttachment}
        documentLinkOptions={documentLinkOptions}
        letterLinkOptions={letterLinkOptions}
        emailLinkOptions={emailLinkOptions}
        onNavigateLink={(href) => {
          navigateToHref(navigate, href);
        }}
        onSaveTitle={async (title) => {
          const trimmed = title.trim();
          if (!trimmed) {
            return { ok: false as const, error: "Task title is required." };
          }
          try {
            await workspace.patchTask(selectedTask.id, { title: trimmed });
            return { ok: true as const };
          } catch (error) {
            return {
              ok: false as const,
              error:
                error instanceof Error
                  ? error.message
                  : "Could not rename task.",
            };
          }
        }}
        assigneeOptions={assigneeOptions}
        relatedOptions={relatedOptions}
        projectOptions={projectOptions}
        supportContact={supportParties.contact}
        supportOrganization={supportParties.organization}
        supportContactHref={supportParties.contactHref}
        supportOrganizationHref={supportParties.organizationHref}
        assigneeNavigateHref={
          resolvedAssigneeId ? `/contacts/${resolvedAssigneeId}` : null
        }
        projectNavigateHref={
          project?.key
            ? `/projects/${project.key}`
            : resolvedProjectKey
              ? `/projects/${resolvedProjectKey}`
              : null
        }
        onCreateAssigneeFromQuery={(query) => {
          void workspace.createContact({ name: query }).then((created) => {
            void workspace.patchTask(selectedTask.id, {
              assigneeId: created.id,
            });
          });
        }}
        onCreateRelatedContactFromQuery={(query) => {
          void workspace.createContact({ name: query }).then((created) => {
            const current = selectedTaskRecord?.relatedContactIds ?? [];
            if (current.includes(created.id)) return;
            void workspace.patchTask(selectedTask.id, {
              relatedContactIds: [...current, created.id],
            });
          });
        }}
        onAgentInboxApprove={() => {
          const nextHref = getInboxHrefAfterRemovingItem(
            modeInboxItems,
            selectedTask.id);
          unpinInboxListItem(selectedTask.id);
          void workspace.patchTask(selectedTask.id, {
            agentInboxApproved: true,
          });
          // Seed must update before `/inbox` resolve — otherwise the finished
          // row is expanded back into the detail pane.
          rememberSectionEntryHrefs({ inbox: nextHref ?? null });
          navigateToHref(navigate, nextHref ?? "/inbox", {
            replace: true,
          });
        }}
        belowDescription={
          <DesktopTaskActivityPanel
            taskId={selectedTask.id}
            taskUpdatedAt={selectedTaskRecord?.updatedAt ?? null}
            contacts={contacts}
            contactAvatarSrc={contactAvatarSrc}
            patchTaskValues={async (values) => {
              await workspace.patchTask(selectedTask.id, values);
            }}
            activityFeedBump={activityFeedBump}
            resolveImageSrc={resolveImageSrc}
            onUploadImages={onUploadImages}
            taskSummary={{
              number: selectedTask.number ?? 0,
              title: selectedTask.title,
              description: fetchedDescription || null,
              status: selectedTask.status,
              projectKey: resolvedProjectKey,
              projectId: project?.id ?? null,
              projectName: project?.name ?? selectedTask.projectName ?? null,
              displayId: getInboxItemDisplayId(selectedTask),
              workingDirectory: workingDirectory,
              agentWorkingContactId:
                selectedTaskRecord?.agentWorkingContactId ?? null,
              agentWorkingContactName:
                selectedTaskRecord?.agentWorkingContactName ?? null,
              agentWorkingKind: selectedTaskRecord?.agentWorkingKind ?? null,
            }}
          />
        }
      />
      </DesktopTaskLayout>
    </>
  );
}
