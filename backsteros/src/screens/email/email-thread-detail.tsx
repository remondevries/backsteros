import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { AgentMailMessageDetail, TaskLink } from "@backsteros/contracts";
import {
  contactMatchesEmailAddress,
  filterProjectsForDefaultPicker,
  getContactEmailAddresses,
  resolveContactEmailForAddress,
} from "@backsteros/contracts";
import {
  EmailDraftActions,
  EmailComposeChrome,
  EmailThreadMessageCard,
  EmailThreadCommentBubble,
  EmailThreadCommentComposer,
  EmailThreadDetailsSpacer,
  EmailAgentActionCards,
  EMAIL_AGENT_ACTION_CARDS,
  EmailThreadMinimap,
  TaskMentionBlockChip,
  MeetingMentionBlockChip,
  EmailPropertiesDisplay,
  EMAIL_PROPERTIES_PANEL_WIDTH_KEY,
  ResizableSidePanel,
  buildAssigneeDropdownOptions,
  buildContactDropdownOptions,
  buildOrganizationDropdownOptions,
  buildProjectDropdownOptions,
  migrateLegacyTaskStatus,
  buildReplyRecipients,
  emailMailboxFromDisplay,
  findLiveEmailThreadDetailsKey,
  groupEmailThreadTimeline,
  parseReplyToAddress,
  replySubject as formatReplySubject,
  useMentionCatalogOptional,
  SegmentedPillToggle,
  emailMessageBody,
  emailMessageHtmlBody,
  firstReceivedEmailAtMs,
  getEmailItemHref,
  getInboxTaskRouteHref,
  getScopedProjectTaskHref,
  getCalendarMeetingHref,
  getTaskDisplayId,
  getProjectTaskHref,
  formatMeetingDisplayId,
  ProjectStatusIcon,
  COMPOSE_NO_PROJECT_VALUE,
  DefaultProjectIcon,
  projectTypeDropdownFilter,
  type EmailAgentActionCardId,
  type EmailComposerMeetingSubmit,
  type EmailComposerTaskSubmit,
  type EmailMailbox,
  type EmailThreadTimelineItem,
  type SearchableDropdownOption,
  TaskStatusIcon,
} from "@backsteros/ui";

import {
  formatEmailAgentTaskCardComment,
  parseEmailAgentTaskCard,
} from "../../lib/email-task-card";
import {
  formatEmailAgentMeetingCardComment,
  parseEmailAgentMeetingCard,
} from "../../lib/email-meeting-card";
import { useDesktopApi } from "../../lib/api-context";
import { useAgentMail } from "../../lib/agentmail-context";
import { useDesktopAvatarSrcMap, withOrganizationAvatarSrc } from "../../lib/avatar-src";
import {
  fetchInlineAttachmentBlob,
  peekInlineAttachmentBlob,
} from "../../lib/email-inline-attachment-cache.js";
import { dispatchEmailListPatch } from "../../lib/use-agentmail-mailboxes";
import {
  useDesktopWorkspaceActions,
  useDesktopWorkspaceMeta,
  useDesktopWorkspacePeople,
  useDesktopWorkspaceProjects,
  useDesktopWorkspaceTasks,
} from "../../lib/workspace-data";

import { resolveAgentTaskMentionChip } from "./email-page-helpers";
import { scheduleEmailThreadScrollRestore } from "./email-thread-scroll-pin";
import type { useEmailDraftActions } from "./use-email-draft-actions";
import type { useEmailMessageActions } from "./use-email-message-actions";
import type { useEmailThreadComments } from "./use-email-thread-comments";
import type { useEmailThreadMetadata } from "./use-email-thread-metadata";
import type { useEmailThreadView } from "./use-email-thread-view";

type EmailThreadDetailProps = {
  inboxId: string | undefined;
  messageId: string | undefined;
  message: AgentMailMessageDetail;
  composeMailboxes: (EmailMailbox & { avatarSrc: string | null })[];
  contactAvatarSrc: Record<string, string>;
  mailboxSignOffAvatarSrc: (
    mailboxInboxId: string | null | undefined,
  ) => string | null;
  conceptDraftActionsDisabled: boolean;
  showDraftWorking: boolean;
  metadataState: ReturnType<typeof useEmailThreadMetadata>;
  drafts: ReturnType<typeof useEmailDraftActions>;
  comments: ReturnType<typeof useEmailThreadComments>;
  actions: ReturnType<typeof useEmailMessageActions>;
  view: ReturnType<typeof useEmailThreadView>;
};

export function EmailThreadDetail({
  inboxId,
  messageId,
  message,
  composeMailboxes,
  contactAvatarSrc,
  mailboxSignOffAvatarSrc,
  conceptDraftActionsDisabled,
  showDraftWorking,
  metadataState,
  drafts,
  comments,
  actions,
  view,
}: EmailThreadDetailProps) {
  const { client } = useDesktopApi();
  const agentMail = useAgentMail();
  const { meetings } = useDesktopWorkspaceMeta();
  const { allTasks } = useDesktopWorkspaceTasks();
  const { organizations, contacts } = useDesktopWorkspacePeople();
  const { projects } = useDesktopWorkspaceProjects();
  const workspaceActions = useDesktopWorkspaceActions();
  const mentionCatalog = useMentionCatalogOptional()?.catalog;
  const {
    statusOverride,
    setStatusOverride,
    priorityOverride,
    setPriorityOverride,
    dueDateOverride,
    setDueDateOverride,
    organizationId,
    setOrganizationId,
    contactId,
    assigneeId,
    setAssigneeId,
    projectKey,
    setProjectKey,
    patchThreadMetadata,
    handleContactChange,
  } = metadataState;
  const {
    conceptError,
    setConceptError,
    sendError,
    sending,
    deleting,
    attaching,
    conceptSaving,
    conceptBodySaving,
    conceptBodyDraft,
    setConceptBodyDraft,
    conceptBodyMode,
    handleConceptBodyModeChange,
    draftStageWorking,
    replyComposeOpen,
    setReplyComposeOpen,
    replyInboxId,
    setReplyInboxId,
    replyTo,
    setReplyTo,
    replyCc,
    setReplyCc,
    replySubjectText,
    setReplySubjectText,
    saveConceptDraftBody,
    saveConceptReply,
    attachFilesToActiveDraft,
    removeDraftAttachment,
    sendDraft,
    deleteDraft,
  } = drafts;
  const {
    threadComments,
    commentSending,
    savingCommentId,
    selectedCommentId,
    setSelectedCommentId,
    deleteThreadComment,
    updateThreadComment,
    postThreadComment,
    commentAgentWorking,
    draftAgentWorking,
    handleSubmitThreadNote,
    handleSubmitThreadComment,
  } = comments;
  const {
    loadMessageSource,
    startForward,
    markMessagesUnread,
    handleReportSpamMessage,
    handleDeleteThreadMessage,
  } = actions;
  const {
    threadBodyViewMode,
    handleThreadBodyViewModeChange,
    workingEnter,
    freshCommentIds,
    propertiesRailWidth,
    propertiesRailRef,
    threadScrollShellRef,
    threadScrollportRef,
    emailMinimapItems,
    minimapHasPersistentGutter,
    minimapHitStripWidth,
    minimapInViewIds,
    jumpToEmailMinimapItem,
  } = view;
  const [agentActionMode, setAgentActionMode] =
    useState<EmailAgentActionCardId>("reply_draft");
  const [entityCreateSending, setEntityCreateSending] = useState(false);
  /** User-expanded "View details" runs between emails (agent notes / tasks / meetings). */
  const [expandedThreadDetails, setExpandedThreadDetails] = useState(
    () => new Set<string>(),
  );
  useLayoutEffect(() => {
    setExpandedThreadDetails(new Set());
  }, [inboxId, messageId]);
  // Dock mode changes grow clearance + autofocus — pin until layout settles.
  const pinnedThreadScrollTopRef = useRef<number | null>(null);
  const editingConceptDraft =
    conceptBodyMode === "edit" &&
    Boolean(
      message?.conceptDraft ||
        message?.conceptDraftId ||
        replyComposeOpen,
    );
  // One reply draft per thread: while a draft is open, hide Reply and keep Note.
  const hasOpenDraft = Boolean(
    message?.conceptDraft || message?.conceptDraftId || replyComposeOpen,
  );
  const dockActionCards = useMemo(
    () =>
      hasOpenDraft
        ? EMAIL_AGENT_ACTION_CARDS.filter((card) => card.id === "note")
        : EMAIL_AGENT_ACTION_CARDS,
    [hasOpenDraft],
  );
  const composerActionMode: EmailAgentActionCardId = hasOpenDraft
    ? "note"
    : agentActionMode;

  const handleAgentActionSelect = useCallback(
    (card: { id: EmailAgentActionCardId }) => {
      if (card.id === agentActionMode) return;
      if (hasOpenDraft && card.id !== "note") return;
      pinnedThreadScrollTopRef.current =
        threadScrollportRef.current?.scrollTop ?? null;
      setAgentActionMode(card.id);
    },
    [agentActionMode, hasOpenDraft, threadScrollportRef],
  );

  useLayoutEffect(() => {
    if (!hasOpenDraft || agentActionMode === "note") return;
    setAgentActionMode("note");
  }, [agentActionMode, hasOpenDraft]);

  useLayoutEffect(() => {
    const top = pinnedThreadScrollTopRef.current;
    if (top == null) return;
    const cancel = scheduleEmailThreadScrollRestore(
      () => threadScrollportRef.current,
      top,
    );
    const clearPin = window.setTimeout(() => {
      pinnedThreadScrollTopRef.current = null;
    }, 280);
    return () => {
      cancel();
      window.clearTimeout(clearPin);
    };
  }, [composerActionMode, threadScrollportRef]);

  const fetchInlineAttachment = useCallback(
    (messageInboxId: string, messageRowId: string, attachmentId: string) =>
      fetchInlineAttachmentBlob(
        client,
        messageInboxId,
        messageRowId,
        attachmentId,
      ),
    [client],
  );
  const peekInlineAttachment = useCallback(
    (messageInboxId: string, messageRowId: string, attachmentId: string) =>
      peekInlineAttachmentBlob(messageInboxId, messageRowId, attachmentId),
    [],
  );

  const organizationAvatarSrc = useDesktopAvatarSrcMap(
    "organization",
    organizations,
  );

  const organizationOptions = useMemo(
    () =>
      buildOrganizationDropdownOptions(
        withOrganizationAvatarSrc(organizations, organizationAvatarSrc),
      ),
    [organizationAvatarSrc, organizations],
  );

  const contactOptions = useMemo(
    () =>
      buildContactDropdownOptions(contacts, { avatarSrcById: contactAvatarSrc }),
    [contactAvatarSrc, contacts],
  );

  const assigneeOptions = useMemo(
    () =>
      buildAssigneeDropdownOptions(contacts, { avatarSrcById: contactAvatarSrc }),
    [contactAvatarSrc, contacts],
  );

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
      ),
    [projects],
  );

  const emailThreadId =
    message?.threadMetadata?.id?.trim() ||
    message?.emailThreadId?.trim() ||
    null;

  const linkedTaskOptions = useMemo((): SearchableDropdownOption<string>[] => {
    return allTasks.map((task) => {
      const displayId = getTaskDisplayId({
        number: task.number,
        projectId: task.projectId,
        projectKey: task.projectKey,
        contactId: task.contactId,
      });
      const href =
        task.projectKey && task.number != null
          ? getProjectTaskHref(task.projectKey, task.number)
          : getInboxTaskRouteHref({
              number: task.number,
              projectKey: task.projectKey,
              taskId: task.id,
            });
      const status = migrateLegacyTaskStatus(task.status);
      return {
        value: task.id,
        label: task.title?.trim() || displayId || "Untitled",
        secondaryLabel: displayId ?? undefined,
        searchTerms: [task.title, displayId, task.projectKey]
          .filter(Boolean)
          .join(" "),
        href,
        icon: (
          <TaskStatusIcon
            status={status}
            size={14}
            support={Boolean(task.support)}
            notification={Boolean(task.notification)}
          />
        ),
      };
    });
  }, [allTasks]);

  const linkedTaskIds = useMemo(() => {
    if (!emailThreadId) return [];
    return allTasks
      .filter((task) => task.linkedEmailIds?.includes(emailThreadId))
      .map((task) => task.id);
  }, [allTasks, emailThreadId]);

  const handleLinkedTasksChange = useCallback(
    (nextIds: string[]) => {
      if (!emailThreadId) return;
      const current = new Set(linkedTaskIds);
      const next = new Set(nextIds);
      for (const id of next) {
        if (current.has(id)) continue;
        const task = allTasks.find((entry) => entry.id === id);
        const existing = task?.linkedEmailIds ?? [];
        if (existing.includes(emailThreadId)) continue;
        void workspaceActions.patchTask(id, {
          linkedEmailIds: [...existing, emailThreadId],
        });
      }
      for (const id of current) {
        if (next.has(id)) continue;
        const task = allTasks.find((entry) => entry.id === id);
        const existing = task?.linkedEmailIds ?? [];
        void workspaceActions.patchTask(id, {
          linkedEmailIds: existing.filter((entry) => entry !== emailThreadId),
        });
      }
    },
    [allTasks, emailThreadId, linkedTaskIds, workspaceActions],
  );

  const taskProjectIdOptions = useMemo((): SearchableDropdownOption<string>[] => {
    return [
      {
        value: COMPOSE_NO_PROJECT_VALUE,
        label: "No project",
        searchTerms: "inbox triage none",
        icon: <DefaultProjectIcon size={14} />,
      },
      ...filterProjectsForDefaultPicker(projects).map((project) => {
        const typeFilter = projectTypeDropdownFilter(project.type);
        return {
          value: project.id,
          label: project.name,
          searchTerms: `${project.key} ${project.name} ${typeFilter.filterLabel}`,
          filterValue: typeFilter.filterValue,
          filterLabel: typeFilter.filterLabel,
          icon: <ProjectStatusIcon status={project.status} size={14} />,
        };
      }),
    ];
  }, [projects]);

  const assigneeContacts = useMemo(
    () =>
      contacts.map((contact) => ({
        id: contact.id,
        name: contact.name,
        avatarSrc: contactAvatarSrc[contact.id] ?? null,
      })),
    [contactAvatarSrc, contacts],
  );

  const defaultComposerProjectId = useMemo(() => {
    if (!projectKey) return null;
    return projects.find((entry) => entry.key === projectKey)?.id ?? null;
  }, [projectKey, projects]);

  const handleComposerSubmit = useCallback(
    async (body: string) => {
      if (composerActionMode === "note") {
        await handleSubmitThreadNote(body);
        return;
      }
      if (composerActionMode === "reply_draft") {
        await handleSubmitThreadComment(body, { intent: "reply_draft" });
        return;
      }
      await handleSubmitThreadComment(body);
    },
    [composerActionMode, handleSubmitThreadComment, handleSubmitThreadNote],
  );

  const handleComposerCreateTask = useCallback(
    async (input: EmailComposerTaskSubmit) => {
      if (!inboxId || !messageId) return;
      setEntityCreateSending(true);
      setConceptError(null);
      try {
        const emailLink: TaskLink = {
          id: crypto.randomUUID().replace(/-/g, "").slice(0, 32),
          url: getEmailItemHref(inboxId, messageId),
          createdAt: new Date().toISOString(),
        };
        const relatedContactIds = contactId ? [contactId] : undefined;
        // Related property on the email is driven by task.linkedEmailIds —
        // auto-link so the new task appears without a manual Related pick.
        const linkedEmailIds = emailThreadId ? [emailThreadId] : undefined;
        const created = input.projectId
          ? await workspaceActions.createProjectTask({
              projectId: input.projectId,
              title: input.title,
              description: input.description || undefined,
              status: input.status,
              priority: input.priority,
              dueDate: input.dueDate,
              assigneeId: input.assigneeId,
              relatedContactIds,
              linkedEmailIds,
              links: [emailLink],
            })
          : await workspaceActions.createInboxTask({
              title: input.title,
              description: input.description || undefined,
              status: input.status,
              priority: input.priority,
              dueDate: input.dueDate,
              assigneeId: input.assigneeId,
              relatedContactIds,
              linkedEmailIds,
              links: [emailLink],
            });

        const project = input.projectId
          ? projects.find((entry) => entry.id === input.projectId) ?? null
          : null;
        const href =
          project && created.number != null
            ? getScopedProjectTaskHref(project.key, created.number)
            : created.number != null
              ? getInboxTaskRouteHref({ number: created.number })
              : `/tasks/${created.id}`;
        const displayId =
          project && created.number != null
            ? `${project.key}-${created.number}`
            : created.number != null
              ? `IN-${created.number}`
              : null;

        await postThreadComment(
          formatEmailAgentTaskCardComment({
            taskId: created.id,
            number: created.number,
            title: input.title,
            displayId,
            projectKey: project?.key ?? null,
            projectName: project?.name ?? null,
            projectIcon: project?.icon ?? null,
            dueDate: input.dueDate,
            status: input.status,
            priority: input.priority,
            href,
          }),
          "agent",
        );
      } catch (caught) {
        setConceptError(
          caught instanceof Error
            ? caught.message
            : "Could not create task.",
        );
      } finally {
        setEntityCreateSending(false);
      }
    },
    [
      contactId,
      emailThreadId,
      inboxId,
      messageId,
      postThreadComment,
      projects,
      setConceptError,
      workspaceActions,
    ],
  );

  const handleComposerCreateMeeting = useCallback(
    async (input: EmailComposerMeetingSubmit) => {
      setEntityCreateSending(true);
      setConceptError(null);
      try {
        const project = input.projectKey
          ? projects.find((entry) => entry.key === input.projectKey) ?? null
          : null;
        const created = await workspaceActions.createMeeting({
          title: input.title,
          notes: input.notes || null,
          status: input.status,
          startAt: input.startAt.toISOString(),
          endAt: input.endAt.toISOString(),
          projectId: project?.id ?? null,
          organizationId: input.organizationId,
          attendeeContactIds: input.attendeeContactIds,
        });
        const organization = input.organizationId
          ? organizations.find((entry) => entry.id === input.organizationId) ??
            null
          : null;
        await postThreadComment(
          formatEmailAgentMeetingCardComment({
            meetingId: created.id,
            title: input.title,
            href: getCalendarMeetingHref(created.id),
            displayId:
              created.number != null
                ? formatMeetingDisplayId(created.number)
                : null,
            number: created.number,
            startAt: input.startAt.toISOString(),
            endAt: input.endAt.toISOString(),
            projectName: project?.name ?? null,
            projectIcon: project?.icon ?? null,
            organizationName: organization?.name ?? null,
            status: input.status,
          }),
          "agent",
        );
      } catch (caught) {
        setConceptError(
          caught instanceof Error
            ? caught.message
            : "Could not create meeting.",
        );
      } finally {
        setEntityCreateSending(false);
      }
    },
    [organizations, postThreadComment, projects, setConceptError, workspaceActions],
  );

  const threadMessages =
    message.threadMessages && message.threadMessages.length > 0
      ? message.threadMessages
      : [
          {
            messageId: message.messageId,
            threadId: message.threadId,
            subject: message.subject,
            from: message.from,
            to: message.to ?? (message.inboxEmail ? [message.inboxEmail] : []),
            timestamp: message.timestamp,
            text: message.text,
            html: message.html,
            extractedText: message.extractedText,
            extractedHtml: message.extractedHtml,
            labels: message.labels,
            inReplyTo: message.inReplyToMessageId ?? null,
          },
        ];
  const ourMailboxEmails = new Set(
    [
      message.inboxEmail,
      ...agentMail.mailboxes.map((mailbox) => mailbox.email),
    ]
      .map((email) => email?.trim().toLowerCase())
      .filter((email): email is string => Boolean(email)),
  );
  const firstReceivedAtMs = firstReceivedEmailAtMs(
    threadMessages,
    ourMailboxEmails,
  );
  const status = (
    <>
      {conceptError ? (
        <p className="email-concept-error" role="alert">
          {conceptError}
        </p>
      ) : null}
      {sendError ? (
        <p className="email-send-error" role="alert">
          {sendError}
        </p>
      ) : null}
    </>
  );
  const conceptDraftId =
    message.conceptDraft?.draftId?.trim() || message.conceptDraftId?.trim();
  const draftInboxId = message.conceptDraft?.inboxId?.trim() || inboxId || "";
  const replyActive =
    replyComposeOpen || Boolean(message.conceptDraft);
  // While Grok is working on a first draft, hide the empty From/To/Subject shell
  // so we don't freeze the "Message the agent…" placeholder for the whole wait.
  const replyHasBody = Boolean(conceptBodyDraft.trim());
  const showReplyChrome =
    replyActive && !(showDraftWorking && !replyHasBody);
  const resolvedReplyInboxId =
    replyInboxId || draftInboxId || inboxId || composeMailboxes[0]?.inboxId || "";
  const defaultReplyRecipients = useMemo(
    () =>
      buildReplyRecipients({
        message: {
          from: message.from,
          to: message.to ?? [],
          cc: message.cc ?? [],
        },
        inboxEmail: message.inboxEmail,
        replyAll: false,
        threadMessages: message.threadMessages,
      }),
    [message.cc, message.from, message.inboxEmail, message.to, message.threadMessages],
  );
  const resolvedReplyTo =
    replyTo || defaultReplyRecipients.to.join(", ") || parseReplyToAddress(message.from);
  const resolvedReplyCc = replyCc;
  const resolvedReplySubject =
    replySubjectText || formatReplySubject(message.subject);

  const openReplyCompose = useCallback(
    (
      replyAll: boolean,
      entry?: {
        from: string;
        to?: string[] | null;
        cc?: string[] | null;
        subject: string;
      },
    ) => {
      const source = entry ?? {
        from: message.from,
        to: message.to ?? [],
        cc: message.cc ?? [],
        subject: message.subject,
      };
      const plan = buildReplyRecipients({
        message: {
          from: source.from,
          to: source.to ?? [],
          cc: source.cc ?? [],
        },
        inboxEmail: message.inboxEmail,
        replyAll,
        threadMessages: message.threadMessages,
      });
      setReplyTo(plan.to.join(", "));
      setReplyCc(plan.cc.join(", "));
      setReplySubjectText(
        message.conceptDraft?.subject?.trim() ||
          formatReplySubject(source.subject),
      );
      setReplyComposeOpen(true);
    },
    [
      message.cc,
      message.conceptDraft?.subject,
      message.from,
      message.inboxEmail,
      message.subject,
      message.to,
      message.threadMessages,
      setReplyCc,
      setReplyComposeOpen,
      setReplySubjectText,
      setReplyTo,
    ],
  );
  const linkedContactForFrom = contactId
    ? contacts.find((entry) => entry.id === contactId) ?? null
    : null;
  const linkedAssigneeForComments = assigneeId
    ? contacts.find((entry) => entry.id === assigneeId) ?? null
    : null;
  const assigneeCommentName =
    linkedAssigneeForComments?.name?.trim() ||
    message.threadMetadata?.assigneeName?.trim() ||
    null;
  const assigneeCommentAvatarSrc = assigneeId
    ? contactAvatarSrc[assigneeId] ?? null
    : null;
  const threadContactPicker = {
    contactId,
    contactName:
      linkedContactForFrom?.name?.trim() ||
      message.threadMetadata?.contactName?.trim() ||
      null,
    contactEmail:
      resolveContactEmailForAddress(
        linkedContactForFrom,
        typeof message.from === "string" ? message.from : null,
      ) ??
      linkedContactForFrom?.email?.trim() ??
      null,
    contactAvatarSrc: contactId
      ? contactAvatarSrc[contactId] ?? null
      : null,
    options: contactOptions,
    onContactChange: handleContactChange,
    onCreateContactFromQuery: (query: string) => {
      void workspaceActions
        .createContact({
          name: query,
          organizationId: organizationId ?? undefined,
        })
        .then((created) => {
          handleContactChange(created.id);
        });
    },
  };
  const mailboxChipForEmail = (email: string | null | undefined) => {
    const normalized = email?.trim().toLowerCase() || null;
    if (!normalized) return null;
    const mailbox =
      composeMailboxes.find(
        (entry) => entry.email.trim().toLowerCase() === normalized,
      ) ?? null;
    if (!mailbox) return null;
    return {
      name: emailMailboxFromDisplay(mailbox),
      avatarSrc: mailbox.avatarSrc ?? null,
    };
  };
  const mailboxChipForInbox = (mailboxInboxId: string | null | undefined) => {
    const mailbox =
      composeMailboxes.find((entry) => entry.inboxId === mailboxInboxId) ??
      null;
    if (!mailbox) return null;
    return {
      name: emailMailboxFromDisplay(mailbox),
      avatarSrc: mailbox.avatarSrc ?? null,
    };
  };
  const replyDraftActions = (
    <EmailDraftActions
      onSend={
        conceptDraftId
          ? () => {
              void sendDraft(draftInboxId, conceptDraftId, messageId);
            }
          : undefined
      }
      onSaveDraft={() => {
        if (conceptDraftId) {
          void saveConceptDraftBody(
            draftInboxId,
            conceptDraftId,
            conceptBodyDraft,
          );
          return;
        }
        void saveConceptReply(conceptBodyDraft);
      }}
      onAttachFiles={
        conceptDraftId
          ? (files) => {
              void attachFilesToActiveDraft(files);
            }
          : undefined
      }
      onDelete={
        conceptDraftId
          ? () => {
              void deleteDraft(draftInboxId, conceptDraftId, messageId);
            }
          : () => {
              setReplyComposeOpen(false);
              setConceptBodyDraft("");
            }
      }
      sending={sending}
      savingDraft={conceptSaving}
      deleting={deleting}
      attaching={attaching}
      disabled={conceptDraftActionsDisabled}
      bodyMode={conceptBodyMode}
      onBodyModeChange={(mode) => {
        void handleConceptBodyModeChange(mode);
      }}
      savingBody={conceptBodySaving}
    />
  );
  const replyChrome = showReplyChrome ? (
    <EmailComposeChrome
      variant="reply"
      mailboxes={composeMailboxes}
      inboxId={resolvedReplyInboxId}
      onInboxIdChange={setReplyInboxId}
      to={resolvedReplyTo}
      onToChange={setReplyTo}
      cc={resolvedReplyCc}
      onCcChange={setReplyCc}
      subject={resolvedReplySubject}
      onSubjectChange={setReplySubjectText}
      body={conceptBodyDraft}
      bodyMode={conceptBodyMode}
      onBodyChange={setConceptBodyDraft}
      replyGreeting={message.conceptDraft?.greeting}
      replySignOff={message.conceptDraft?.signOff}
      replySignOffAvatarSrc={mailboxSignOffAvatarSrc(resolvedReplyInboxId)}
      attachments={message.conceptDraft?.attachments ?? null}
      onRemoveAttachment={
        conceptDraftId
          ? (attachmentId) => {
              void removeDraftAttachment(
                draftInboxId,
                conceptDraftId,
                attachmentId,
              );
            }
          : undefined
      }
      attachmentsDisabled={
        conceptDraftActionsDisabled ||
        attaching ||
        conceptSaving ||
        draftStageWorking
      }
      toContact={{
        ...threadContactPicker,
        onContactChange: (next) => {
          handleContactChange(next);
          if (!next) return;
          const selected =
            contacts.find((entry) => entry.id === next) ?? null;
          const email =
            getContactEmailAddresses(selected ?? {})[0]?.trim() || null;
          if (email) setReplyTo(email);
        },
      }}
      fieldsDisabled={
        conceptSaving ||
        conceptBodySaving ||
        draftAgentWorking ||
        draftStageWorking
      }
      agentWorking={showDraftWorking && replyHasBody}
      actions={replyDraftActions}
    />
  ) : null;
  const replyTimestampMs = (() => {
    // Pin the open reply draft to the end of a chronological timeline so it
    // sits just above the composer (chat-style latest-at-bottom).
    if (replyActive) return Number.MAX_SAFE_INTEGER;
    const raw = message.conceptDraft?.updatedAt;
    if (raw) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  })();
  const timelineItems = [
    ...threadMessages.map((entry) => {
      const parsed = Date.parse(entry.timestamp);
      const fromEmail = parseReplyToAddress(entry.from).toLowerCase();
      const linkedContactEmail =
        resolveContactEmailForAddress(linkedContactForFrom, entry.from) ??
        getContactEmailAddresses(linkedContactForFrom ?? {})[0] ??
        null;
      const linkedContactEmailNormalized =
        linkedContactEmail?.trim().toLowerCase() || null;
      const isFromOurMailbox = Boolean(
        fromEmail && ourMailboxEmails.has(fromEmail),
      );
      const rawToList = entry.to.map((address) => address.trim()).filter(Boolean);
      // Prefer real To recipients; if AgentMail omits them on outbound, use the
      // linked contact email — never fall back to our own inbox on outbound To.
      const toList =
        rawToList.length > 0
          ? rawToList
          : isFromOurMailbox && linkedContactEmail
            ? [linkedContactEmail]
            : !isFromOurMailbox && message.inboxEmail
              ? [message.inboxEmail]
              : [];
      const toEmails = toList.map((address) =>
        parseReplyToAddress(address).toLowerCase(),
      );
      // Always put the thread-contact picker on the other-party side:
      // From for inbound, To for our outbound (and when the contact email is there).
      const contactField: "from" | "to" = (() => {
        if (
          linkedContactForFrom &&
          contactMatchesEmailAddress(linkedContactForFrom, entry.from)
        ) {
          return "from";
        }
        if (
          linkedContactForFrom &&
          toList.some((address) =>
            contactMatchesEmailAddress(linkedContactForFrom, address),
          )
        ) {
          return "to";
        }
        if (linkedContactEmailNormalized && fromEmail === linkedContactEmailNormalized) {
          return "from";
        }
        if (
          linkedContactEmailNormalized &&
          toEmails.includes(linkedContactEmailNormalized)
        ) {
          return "to";
        }
        if (isFromOurMailbox) {
          return "to";
        }
        return "from";
      })();
      const ourToEmail =
        toEmails.find((email) => ourMailboxEmails.has(email)) ?? null;
      const fromMailboxChip =
        contactField === "to"
          ? mailboxChipForEmail(fromEmail) ??
            mailboxChipForInbox(inboxId || message.inboxId)
          : null;
      const toMailboxChip =
        contactField === "from"
          ? mailboxChipForEmail(ourToEmail) ??
            mailboxChipForInbox(inboxId || message.inboxId)
          : null;
      const sentMailbox =
        fromMailboxChip ??
        (isFromOurMailbox
          ? mailboxChipForInbox(inboxId || message.inboxId)
          : null);
      const partyAvatar = isFromOurMailbox
        ? {
            direction: "sent" as const,
            src: sentMailbox?.avatarSrc ?? null,
            label: sentMailbox?.name?.trim() || fromEmail || "Sent",
          }
        : {
            direction: "received" as const,
            src: threadContactPicker.contactAvatarSrc,
            label:
              threadContactPicker.contactName?.trim() ||
              entry.from.trim() ||
              "Received",
          };
      return {
        key: `email:${entry.messageId}`,
        kind: "email" as const,
        at: Number.isFinite(parsed) ? parsed : 0,
        node: (
          <EmailThreadMessageCard
            messageId={entry.messageId}
            subject={entry.subject.trim() || "(no subject)"}
            from={entry.from}
            to={toList}
            timestamp={entry.timestamp}
            body={emailMessageBody(entry)}
            bodyHtml={emailMessageHtmlBody(entry)}
            inlineAttachments={(entry.attachments ?? []).map((attachment) => ({
              attachmentId: attachment.attachmentId,
              contentId: attachment.contentId ?? null,
            }))}
            attachments={(entry.attachments ?? []).map((attachment) => ({
              attachmentId: attachment.attachmentId,
              filename: attachment.filename ?? null,
              size: attachment.size ?? null,
              contentType: attachment.contentType ?? null,
              contentDisposition: attachment.contentDisposition ?? null,
              contentId: attachment.contentId ?? null,
            }))}
            fetchInlineAttachment={fetchInlineAttachment}
            peekInlineAttachment={peekInlineAttachment}
            inlineAttachmentInboxId={inboxId || message.inboxId}
            inlineAttachmentMessageId={entry.messageId}
            bodyViewMode={threadBodyViewMode}
            loadSource={() =>
              loadMessageSource(inboxId || message.inboxId, entry.messageId)
            }
            isSent={isFromOurMailbox}
            partyAvatar={partyAvatar}
            fromContact={
              contactField === "from" ? threadContactPicker : null
            }
            toContact={contactField === "to" ? threadContactPicker : null}
            fromMailbox={fromMailboxChip}
            toMailbox={toMailboxChip}
            onReply={() =>
              openReplyCompose(false, {
                from: entry.from,
                to: entry.to ?? [],
                cc: entry.cc ?? [],
                subject: entry.subject,
              })
            }
            onReplyAll={() =>
              openReplyCompose(true, {
                from: entry.from,
                to: entry.to ?? [],
                cc: entry.cc ?? [],
                subject: entry.subject,
              })
            }
            onForward={() =>
              startForward({
                subject: entry.subject,
                from: entry.from,
                to: toList,
                timestamp: entry.timestamp,
                body: emailMessageBody(entry),
              })
            }
            onMarkUnreadFromHere={() => {
              const entryAt = Date.parse(entry.timestamp);
              const ids = threadMessages
                .filter((row) => {
                  if (row.messageId === entry.messageId) return true;
                  const rowAt = Date.parse(row.timestamp);
                  return (
                    Number.isFinite(entryAt) &&
                    Number.isFinite(rowAt) &&
                    rowAt >= entryAt
                  );
                })
                .map((row) => row.messageId);
              markMessagesUnread(ids);
            }}
            onReportSpam={() => handleReportSpamMessage(entry.messageId)}
            deleteEntityLabel={`email from ${parseReplyToAddress(entry.from) || "sender"}`}
            onDelete={() => handleDeleteThreadMessage(entry.messageId)}
          />
        ),
      };
    }),
    ...threadComments.flatMap((comment) => {
      const parsed = Date.parse(comment.createdAt);
      const at = Number.isFinite(parsed) ? parsed : 0;
      const taskCard = parseEmailAgentTaskCard(comment.body);
      const meetingCard = taskCard
        ? null
        : parseEmailAgentMeetingCard(comment.body);
      const bubbleProps = {
        author: comment.author,
        timestamp: comment.createdAt,
        authorName:
          comment.author === "agent" ? assigneeCommentName : null,
        authorAvatarSrc:
          comment.author === "agent" ? assigneeCommentAvatarSrc : null,
        entering: freshCommentIds.has(comment.id),
        selected: selectedCommentId === comment.id,
        onSelect: () => {
          setSelectedCommentId((current) =>
            current === comment.id ? null : comment.id,
          );
        },
        onDelete: () => {
          void deleteThreadComment(comment.id);
        },
        saving: savingCommentId === comment.id,
      } as const;

      if (taskCard) {
        const chip = resolveAgentTaskMentionChip(
          taskCard.card,
          mentionCatalog?.tasks ?? [],
        );
        const note = taskCard.note.trim();
        return [
          {
            key: `comment-task:${comment.id}`,
            kind: "detail" as const,
            at,
            node: (
              <div className="email-thread-agent-task">
                {note ? (
                  <EmailThreadCommentBubble
                    {...bubbleProps}
                    body={note}
                    onSaveEdit={(nextBody) =>
                      updateThreadComment(
                        comment.id,
                        formatEmailAgentTaskCardComment(
                          taskCard.card,
                          nextBody,
                        ),
                      )
                    }
                  />
                ) : null}
                <div className="mention-task-block">
                  <TaskMentionBlockChip
                    task={chip.task}
                    href={chip.href}
                  />
                </div>
              </div>
            ),
          },
        ];
      }

      if (meetingCard) {
        const note = meetingCard.note.trim();
        const live =
          meetings.find((entry) => entry.id === meetingCard.card.meetingId) ??
          null;
        const liveProject = live?.projectId
          ? projects.find((entry) => entry.id === live.projectId) ?? null
          : null;
        const displayId =
          meetingCard.card.displayId?.trim() ||
          (live && live.number > 0
            ? formatMeetingDisplayId(live.number)
            : meetingCard.card.number != null && meetingCard.card.number > 0
              ? formatMeetingDisplayId(meetingCard.card.number)
              : null);
        return [
          {
            key: `comment-meeting:${comment.id}`,
            kind: "detail" as const,
            at,
            node: (
              <div className="email-thread-agent-task">
                {note ? (
                  <EmailThreadCommentBubble
                    {...bubbleProps}
                    body={note}
                    onSaveEdit={(nextBody) =>
                      updateThreadComment(
                        comment.id,
                        formatEmailAgentMeetingCardComment(
                          meetingCard.card,
                          nextBody,
                        ),
                      )
                    }
                  />
                ) : null}
                <div className="mention-task-block">
                  <MeetingMentionBlockChip
                    meeting={{
                      title: live?.title?.trim() || meetingCard.card.title,
                      displayId,
                      startAt: live?.startAt ?? meetingCard.card.startAt,
                      endAt: live?.endAt ?? meetingCard.card.endAt,
                      projectName:
                        live?.projectName ??
                        liveProject?.name ??
                        meetingCard.card.projectName,
                      projectIcon:
                        liveProject?.icon ?? meetingCard.card.projectIcon,
                      organizationName:
                        live?.organizationName ??
                        meetingCard.card.organizationName,
                    }}
                    href={getCalendarMeetingHref(meetingCard.card.meetingId)}
                  />
                </div>
              </div>
            ),
          },
        ];
      }

      return [
        {
          key: `comment:${comment.id}`,
          kind: "detail" as const,
          at,
          node: (
            <EmailThreadCommentBubble
              {...bubbleProps}
              body={comment.body}
              onSaveEdit={(nextBody) =>
                updateThreadComment(comment.id, nextBody)
              }
            />
          ),
        },
      ];
    }),
    ...(replyChrome
      ? [
          {
            key: `reply:${conceptDraftId ?? "draft"}`,
            kind: "reply" as const,
            at: replyTimestampMs,
            node: replyChrome,
          },
        ]
      : []),
  ].sort((a, b) => a.at - b.at) as EmailThreadTimelineItem<ReactNode>[];
  const timelineSegments = groupEmailThreadTimeline(timelineItems);
  const liveDetailsKey = findLiveEmailThreadDetailsKey(timelineSegments);
  const agentBusy =
    commentAgentWorking || draftAgentWorking || showDraftWorking;
  const threadTimeline = (
    <div className="email-thread">
      {status}
      {timelineSegments.map((segment) => {
        if (segment.type === "email") {
          return <Fragment key={segment.key}>{segment.item.node}</Fragment>;
        }
        const forceExpanded = agentBusy && segment.key === liveDetailsKey;
        const detailNodes = segment.items.map((item) => (
          <Fragment key={item.key}>{item.node}</Fragment>
        ));
        // While Judith is working, keep the live conversation visible.
        // Collapse into a spacer once the draft / result is ready.
        if (forceExpanded) {
          return <Fragment key={segment.key}>{detailNodes}</Fragment>;
        }
        const expanded = expandedThreadDetails.has(segment.key);
        return (
          <EmailThreadDetailsSpacer
            key={segment.key}
            count={segment.items.length}
            expanded={expanded}
            onToggle={() => {
              setExpandedThreadDetails((current) => {
                const next = new Set(current);
                if (next.has(segment.key)) next.delete(segment.key);
                else next.add(segment.key);
                return next;
              });
            }}
          >
            {detailNodes}
          </EmailThreadDetailsSpacer>
        );
      })}
      {commentAgentWorking ? (
        <div
          className={`email-thread-working-row${
            workingEnter ? " email-thread-working-row--enter" : ""
          }`}
          role="status"
        >
          <span className="email-thread-working-dots" aria-hidden>
            <span className="email-thread-working-dot" />
            <span className="email-thread-working-dot" />
            <span className="email-thread-working-dot" />
          </span>
          <span className="email-thread-working-copy">Working…</span>
        </div>
      ) : null}
    </div>
  );
  const metadata = message.threadMetadata;
  const linkedOrganization = organizationId
    ? organizations.find((entry) => entry.id === organizationId) ?? null
    : null;
  const linkedContact = contactId
    ? contacts.find((entry) => entry.id === contactId) ?? null
    : null;
  const linkedAssignee = assigneeId
    ? contacts.find((entry) => entry.id === assigneeId) ?? null
    : null;
  const linkedProject = projectKey
    ? projects.find((entry) => entry.key === projectKey) ?? null
    : null;
  return (
    <div
      className="email-detail-split"
      data-content-detail
      data-detail-split=""
      data-agent-composer-mode={composerActionMode}
    >
      <div className="email-detail-scroll-shell" ref={threadScrollShellRef}>
        <EmailThreadMinimap
          items={emailMinimapItems}
          hasPersistentGutter={minimapHasPersistentGutter}
          hitStripWidth={minimapHitStripWidth}
          inViewIds={minimapInViewIds}
          onSelect={jumpToEmailMinimapItem}
        />
        <div
          ref={threadScrollportRef}
          className="email-detail-scrollport email-detail-scrollport--fade"
        >
          <div className="email-detail-scroll-row">
            <div className="email-detail-main">{threadTimeline}</div>
            <ResizableSidePanel
              storageKey={EMAIL_PROPERTIES_PANEL_WIDTH_KEY}
              className="detail-properties-panel email-detail-properties-rail"
              edge="start"
              panelRef={propertiesRailRef}
            >
              <div className="detail-properties-panel__inner">
                <div className="email-detail-view-toggle">
                  <SegmentedPillToggle
                    value={threadBodyViewMode}
                    options={[
                      { value: "plain", label: "Plain text" },
                      { value: "rendered", label: "Rendered" },
                      { value: "source", label: "Source" },
                    ]}
                    onChange={handleThreadBodyViewModeChange}
                    ariaLabel="Email body view mode"
                  />
                </div>
                <EmailPropertiesDisplay
                  thread={{
                    organizationId,
                    organizationName:
                      linkedOrganization?.name ??
                      metadata?.organizationName ??
                      null,
                    contactId,
                    contactName:
                      linkedContact?.name ?? metadata?.contactName ?? null,
                    contactAvatarSrc: contactId
                      ? contactAvatarSrc[contactId] ?? null
                      : null,
                    assigneeId,
                    assigneeName:
                      linkedAssignee?.name ?? metadata?.assigneeName ?? null,
                    projectKey: linkedProject?.key ?? projectKey,
                    projectName:
                      linkedProject?.name ?? metadata?.projectName ?? null,
                    status:
                      statusOverride ??
                      migrateLegacyTaskStatus(metadata?.status ?? "triage"),
                    priority: priorityOverride ?? metadata?.priority ?? 0,
                    dueDate:
                      dueDateOverride !== undefined
                        ? dueDateOverride
                        : metadata?.dueDate
                          ? new Date(metadata.dueDate)
                          : null,
                    receivedDate:
                      firstReceivedAtMs != null
                        ? new Date(firstReceivedAtMs)
                        : null,
                  }}
                  organizationOptions={organizationOptions}
                  contactOptions={contactOptions}
                  assigneeOptions={assigneeOptions}
                  projectOptions={projectOptions}
                  organizationNavigateHref={
                    organizationId ? `/organizations/${organizationId}` : null
                  }
                  contactNavigateHref={
                    contactId ? `/contacts/${contactId}` : null
                  }
                  assigneeNavigateHref={
                    assigneeId ? `/contacts/${assigneeId}` : null
                  }
                  projectNavigateHref={
                    projectKey ? `/projects/${projectKey}` : null
                  }
                  linkedTaskIds={linkedTaskIds}
                  linkedTaskOptions={linkedTaskOptions}
                  onLinkedTasksChange={
                    emailThreadId ? handleLinkedTasksChange : undefined
                  }
                  onStatusChange={(next) => {
                    setStatusOverride(next);
                    if (inboxId && message) {
                      dispatchEmailListPatch({
                        inboxId,
                        messageId: message.messageId,
                        threadId: message.threadId ?? null,
                        status: next,
                      });
                    }
                    void patchThreadMetadata({ status: next });
                  }}
                  onPriorityChange={(next) => {
                    setPriorityOverride(next);
                    if (inboxId && message) {
                      dispatchEmailListPatch({
                        inboxId,
                        messageId: message.messageId,
                        threadId: message.threadId ?? null,
                        priority: next,
                      });
                    }
                    void patchThreadMetadata({ priority: next });
                  }}
                  onDueDateChange={(next) => {
                    setDueDateOverride(next);
                    if (inboxId && message) {
                      dispatchEmailListPatch({
                        inboxId,
                        messageId: message.messageId,
                        threadId: message.threadId ?? null,
                        dueDate: next ? next.toISOString() : null,
                      });
                    }
                    void patchThreadMetadata({
                      dueDate: next ? next.toISOString() : null,
                    });
                  }}
                  onOrganizationChange={(next) => {
                    setOrganizationId(next);
                    const organization = next
                      ? organizations.find((entry) => entry.id === next) ??
                        null
                      : null;
                    if (inboxId && message) {
                      dispatchEmailListPatch({
                        inboxId,
                        messageId: message.messageId,
                        threadId: message.threadId ?? null,
                        organizationId: next,
                        organizationName: organization?.name ?? null,
                      });
                    }
                    void patchThreadMetadata({ organizationId: next });
                  }}
                  onContactChange={handleContactChange}
                  onAssigneeChange={(next) => {
                    setAssigneeId(next);
                    const assignee = next
                      ? contacts.find((entry) => entry.id === next) ?? null
                      : null;
                    if (inboxId && message) {
                      dispatchEmailListPatch({
                        inboxId,
                        messageId: message.messageId,
                        threadId: message.threadId ?? null,
                        assigneeId: next,
                        assigneeName: assignee?.name ?? null,
                      });
                    }
                    void patchThreadMetadata({ assigneeId: next });
                  }}
                  onProjectChange={(nextKey) => {
                    setProjectKey(nextKey);
                    const project = nextKey
                      ? projects.find((entry) => entry.key === nextKey) ??
                        null
                      : null;
                    if (inboxId && message) {
                      dispatchEmailListPatch({
                        inboxId,
                        messageId: message.messageId,
                        threadId: message.threadId ?? null,
                        projectId: project?.id ?? null,
                        projectName: project?.name ?? null,
                        projectKey: project?.key ?? null,
                      });
                    }
                    void patchThreadMetadata({
                      projectId: project?.id ?? null,
                    });
                  }}
                  onCreateOrganizationFromQuery={(query) => {
                    void workspaceActions
                      .createOrganization({ name: query })
                      .then((created) => {
                        setOrganizationId(created.id);
                        if (inboxId && message) {
                          dispatchEmailListPatch({
                            inboxId,
                            messageId: message.messageId,
                            threadId: message.threadId ?? null,
                            organizationId: created.id,
                            organizationName: query.trim() || null,
                          });
                        }
                        void patchThreadMetadata({
                          organizationId: created.id,
                        });
                      });
                  }}
                  onCreateContactFromQuery={(query) => {
                    void workspaceActions
                      .createContact({
                        name: query,
                        organizationId: organizationId ?? undefined,
                      })
                      .then((created) => {
                        handleContactChange(created.id);
                      });
                  }}
                  onCreateAssigneeFromQuery={(query) => {
                    void workspaceActions
                      .createContact({
                        name: query,
                        organizationId: organizationId ?? undefined,
                      })
                      .then((created) => {
                        setAssigneeId(created.id);
                        void patchThreadMetadata({ assigneeId: created.id });
                      });
                  }}
                />
              </div>
            </ResizableSidePanel>
          </div>
        </div>
        <div className="email-thread-composer-dock">
          <div className="email-thread-composer-dock__main">
            <div className="email-thread-composer-dock__inner">
              <EmailAgentActionCards
                cards={dockActionCards}
                selectedId={composerActionMode}
                disabled={
                  conceptSaving ||
                  conceptBodySaving ||
                  commentSending ||
                  entityCreateSending
                }
                onSelect={handleAgentActionSelect}
              />
              <EmailThreadCommentComposer
                mode={composerActionMode}
                onSubmit={handleComposerSubmit}
                onSubmitTask={handleComposerCreateTask}
                onSubmitMeeting={handleComposerCreateMeeting}
                disabled={conceptSaving || conceptBodySaving}
                sending={
                  commentSending ||
                  commentAgentWorking ||
                  draftStageWorking ||
                  draftAgentWorking ||
                  entityCreateSending
                }
                contacts={assigneeContacts}
                projectIdOptions={taskProjectIdOptions}
                projectKeyOptions={projectOptions}
                organizationOptions={organizationOptions}
                contactOptions={contactOptions}
                defaultProjectId={defaultComposerProjectId}
                defaultProjectKey={projectKey}
                defaultAssigneeId={assigneeId}
                defaultOrganizationId={organizationId}
                defaultAttendeeContactIds={contactId ? [contactId] : []}
                contextLabel={editingConceptDraft ? "Concept draft" : null}
                placeholder={
                  composerActionMode === "note"
                    ? "Add a note on this email…"
                    : composerActionMode === "task"
                      ? "Add a description…"
                      : composerActionMode === "calendar"
                        ? "Add notes…"
                        : "Ask AI to draft a reply…"
                }
              />
            </div>
          </div>
          <div
            className="email-thread-composer-dock__rail-spacer"
            style={{ width: propertiesRailWidth, flex: `0 0 ${propertiesRailWidth}px` }}
            aria-hidden="true"
          />
        </div>
      </div>
    </div>
  );
}
