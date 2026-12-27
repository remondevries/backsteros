"use client";

import { XIcon } from "@primer/octicons-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { MEETING_PROPERTIES_PANEL_WIDTH_KEY } from "../../content/properties-panel.js";
import {
  buildMeetingContentTabOrder,
  isVideoCallMeetingFormat,
  MEETING_DETAILS_TAB,
  type MeetingContentTab,
} from "../../meetings/meeting-content-tab-shortcuts.js";
import { useMeetingContentTabShortcuts } from "../../meetings/use-meeting-content-tab-shortcuts.js";
import { ContentMarkdownDescriptionLayout } from "../content/content-markdown-description-layout.js";
import { useMarkdownDetailEditor } from "../content/content-markdown-view-layout.js";
import { ContentDetailTitleHeader } from "../content/content-detail-title-header.js";
import { DetailWithPropertiesLayout } from "../content/detail-with-properties-layout.js";
import { FloatingPillToggleDock } from "../shared/floating-pill-toggle-dock.js";
import { OverviewNameEditor } from "../content/overview-name-editor.js";
import { PillNav } from "../shared/pill-nav.js";
import { SegmentedPillToggle } from "../list-nav/list-board-view-shell.js";
import type { PropertyDropdownTriggerVariant } from "../dropdowns/property-dropdown.js";
import { deferFocusAfterTitleLeave } from "../../content/use-content-title-editor-navigation.js";
import { CollapseLayoutIcon } from "../icons/collapse-layout-icon.js";
import { ExpandLayoutIcon } from "../icons/expand-layout-icon.js";
import {
  MeetingPropertiesStacked,
} from "./meeting-properties-stacked.js";
import { MeetingPortalEmailActions } from "./meeting-portal-email-actions.js";
import {
  MeetingRoomLinkCopy,
  shouldShowMeetingRoomLinkCopy,
} from "./meeting-room-link-copy.js";
import {
  MeetingPropertiesInlineChips,
  type MeetingPropertiesInlineChipsProps,
} from "./meeting-properties-inline-chips.js";
import { MeetingScheduleDropdown } from "./meeting-schedule-dropdown.js";
import { MeetingFormatToggle } from "./meeting-format-toggle.js";
import { TrackedTimeField } from "../shared/tracked-time-field.js";
import { trackedMinutesFromMeetingSchedule } from "@backsteros/contracts";
import { toPropertyDate } from "../entity/property-rail-options.js";
import {
  DROPDOWN_NO_PROJECT_VALUE,
  resolveDropdownProjectKey,
} from "../dropdowns/dropdown-options.js";
import { PropertyDropdown } from "../dropdowns/property-dropdown.js";
import { DefaultProjectIcon } from "../projects/default-project-icon.js";
import type { MeetingFormat } from "../../meetings/meeting-format.js";
import type { TaskStatus } from "../../tasks/task-status.js";

export type { MeetingContentTab };

const MEETING_CONTENT_TAB_LABELS: Record<MeetingContentTab, string> = {
  summary: "Summary",
  notes: "Notes",
  transcription: "Transcription",
  details: "Details",
};

type MeetingMarkdownTab = Exclude<MeetingContentTab, typeof MEETING_DETAILS_TAB>;

type MeetingContentTabEditorProps = {
  tab: MeetingMarkdownTab;
  value: string;
  ariaLabel: string;
  onSave: (value: string) => void | Promise<void>;
  /** When set, preview/edit toggle is rendered by the host (properties dock). */
  dockToggle?: boolean;
  onToggleDock?: (toggle: ReactNode) => void;
  /**
   * When true, switch the markdown body into edit mode and focus it once
   * (e.g. after Enter on the meeting title).
   */
  enterEdit?: boolean;
  onEnterEditHandled?: () => void;
};

function MeetingContentTabEditor({
  tab,
  value: initialValue,
  ariaLabel,
  onSave,
  dockToggle = false,
  onToggleDock,
  enterEdit = false,
  onEnterEditHandled,
}: MeetingContentTabEditorProps) {
  const {
    value,
    mode,
    editorActivated,
    editorFocusRequest,
    error,
    handleChange,
    handleBlurSave,
    requestEditorFocus,
    activateEditMode,
    setViewMode,
    toggleViewMode,
  } = useMarkdownDetailEditor({
    initialValue,
    save: (next) => {
      void onSave(next);
      return { ok: true as const };
    },
  });

  useEffect(() => {
    if (!enterEdit) return;
    activateEditMode({ focusEditor: false });
    deferFocusAfterTitleLeave(requestEditorFocus);
    onEnterEditHandled?.();
  }, [
    activateEditMode,
    enterEdit,
    onEnterEditHandled,
    requestEditorFocus,
  ]);

  const handleToggleViewMode = () => {
    toggleViewMode();
  };

  // Keyed on `mode` only: a new element per render would make the dock effect
  // below hand the parent a fresh node (and re-render it) on every render.
  const setViewModeRef = useRef(setViewMode);
  setViewModeRef.current = setViewMode;
  const viewModeToggle = useMemo(
    () => (
      <SegmentedPillToggle
        value={mode}
        options={[
          { value: "preview", label: "Preview" },
          { value: "edit", label: "Edit" },
        ]}
        onChange={(next) => {
          setViewModeRef.current(next);
        }}
        ariaLabel="Content view mode"
      />
    ),
    [mode],
  );

  useLayoutEffect(() => {
    if (!dockToggle || !onToggleDock) return;
    onToggleDock(viewModeToggle);
  }, [dockToggle, onToggleDock, viewModeToggle]);

  const emptyLabel =
    tab === "summary"
      ? "summary"
      : tab === "notes"
        ? "notes"
        : "transcription";

  return (
    <>
      <ContentMarkdownDescriptionLayout
        mode={mode}
        editorActivated={editorActivated}
        onToggleMode={handleToggleViewMode}
        value={value}
        onChange={handleChange}
        onBlur={handleBlurSave}
        focusRequest={editorFocusRequest}
        ariaLabel={ariaLabel}
        emptyMessage={`No ${emptyLabel} yet.`}
        emptyClassName="content-markdown-empty-hint"
        // Agenda event panel is a fixed-height shell — fill it and scroll
        // inside CodeMirror instead of sizing to content (which left a gap
        // under short summaries and let edit mode scroll into empty padding).
        scrollWithContent={false}
        toggle={
          dockToggle ? null : (
            <FloatingPillToggleDock>{viewModeToggle}</FloatingPillToggleDock>
          )
        }
      />
      {error ? (
        <p className="overview-empty" role="alert">{error}</p>
      ) : null}
    </>
  );
}

export type MeetingDetailViewProps = {
  displayId: string;
  title: string;
  /** Empty-create title hint. */
  titlePlaceholder?: string;
  /** Open directly in title editing mode. */
  titleAutoEdit?: boolean;
  /** Discard an unsaved meeting whose title is still empty. */
  onEmptyTitleDiscard?: () => void;
  summary: string;
  notes: string;
  transcription: string;
  format?: MeetingFormat | string | null;
  meeting: MeetingPropertiesInlineChipsProps["meeting"];
  onTitleChange: (title: string) => void | Promise<void>;
  onFormatChange?: (format: MeetingFormat) => void;
  /** Extra action(s) rendered to the left of the close button (e.g. ⋯ menu). */
  headerMoreAction?: ReactNode;
  /** Open the in-app Director room for this meeting (new product tab). */
  onStartRoom?: () => void;
  /**
   * Guest portal lobby URL for video-call meetings. When set, Details shows
   * a copy-to-clipboard control for the shareable room link.
   */
  roomGuestUrl?: string | null;
  onSummaryChange: (summary: string) => void;
  onNotesChange: (notes: string) => void;
  onTranscriptionChange: (transcription: string) => void;
  onStatusChange?: (status: TaskStatus) => void;
  onStartChange?: (value: Date | null) => void;
  onEndChange?: (value: Date | null) => void;
  onProjectChange?: (projectKey: string | null) => void;
  onOrganizationChange?: (organizationId: string | null) => void;
  onLocationOrganizationChange?: (organizationId: string | null) => void;
  onAttendeeContactIdsChange?: (contactIds: string[]) => void;
  onTrackedDurationSecondsChange?: (seconds: number | null) => void;
  timerSession?: MeetingPropertiesInlineChipsProps["timerSession"];
  onFieldActivate?: (field: string) => void;
  organizationOptions?: MeetingPropertiesInlineChipsProps["organizationOptions"];
  contactOptions?: MeetingPropertiesInlineChipsProps["contactOptions"];
  projectOptions?: MeetingPropertiesInlineChipsProps["projectOptions"];
  onCreateOrganizationFromQuery?: (query: string) => void;
  onCreateContactFromQuery?: (query: string) => void;
  onSendMeetingInvite?: (contactId: string) => void | Promise<void>;
  onSendMeetingReminder?: (contactId: string) => void | Promise<void>;
  resolveContactHref?: (contactId: string) => string | null;
  onNavigateHref?: (href: string) => void;
  layout?: "page" | "panel";
  propertyTriggerVariant?: PropertyDropdownTriggerVariant;
  /**
   * When true, `1` / `2` / `3` switch Summary / Notes / Transcription.
   * Defaults to on for the narrow panel so calendar mode digits yield.
   */
  contentTabShortcutsEnabled?: boolean;
  /**
   * Controlled content tab. When set with `onContentTabChange`, survives
   * remounts (e.g. calendar panel ↔ fullscreen page overlays).
   */
  contentTab?: MeetingContentTab;
  onContentTabChange?: (tab: MeetingContentTab) => void;
  /** Panel overlay — close control beside the title. */
  onClose?: () => void;
  /** Expand narrow calendar panel to full-width page layout. */
  onExpand?: () => void;
  /** Collapse full-width page layout back to the narrow panel. */
  onCollapse?: () => void;
  /** Google Calendar event URL when the meeting is linked. */
  googleCalendarHtmlLink?: string | null;
};

export function MeetingDetailView({
  displayId,
  title,
  titlePlaceholder,
  titleAutoEdit,
  onEmptyTitleDiscard,
  summary,
  notes,
  transcription,
  format,
  meeting,
  onTitleChange,
  onFormatChange,
  onSummaryChange,
  onNotesChange,
  onTranscriptionChange,
  onStatusChange,
  onStartChange,
  onEndChange,
  onProjectChange,
  onOrganizationChange,
  onLocationOrganizationChange,
  onAttendeeContactIdsChange,
  onTrackedDurationSecondsChange,
  timerSession = null,
  onFieldActivate,
  organizationOptions,
  contactOptions,
  projectOptions,
  onCreateOrganizationFromQuery,
  onCreateContactFromQuery,
  onSendMeetingInvite,
  onSendMeetingReminder,
  resolveContactHref,
  onNavigateHref,
  layout = "panel",
  propertyTriggerVariant,
  contentTabShortcutsEnabled,
  contentTab,
  onContentTabChange,
  onClose,
  onExpand,
  onCollapse,
  headerMoreAction: _headerMoreAction,
  onStartRoom,
  roomGuestUrl,
  googleCalendarHtmlLink = null,
}: MeetingDetailViewProps) {
  const [uncontrolledTab, setUncontrolledTab] =
    useState<MeetingContentTab>("summary");
  const activeTab = contentTab ?? uncontrolledTab;
  const setActiveTab = onContentTabChange ?? setUncontrolledTab;
  const [dockToggle, setDockToggle] = useState<ReactNode>(null);
  const [pendingSummaryEdit, setPendingSummaryEdit] = useState(false);
  const tabShortcutsEnabled =
    contentTabShortcutsEnabled ?? layout === "panel";
  const meetingFormat = format ?? meeting?.format ?? "video_call";
  const isVideoCall = isVideoCallMeetingFormat(meetingFormat);
  const visibleTabOrder = useMemo(
    () => buildMeetingContentTabOrder({ isVideoCall }),
    [isVideoCall],
  );
  const contentTabs = useMemo(
    (): { id: MeetingContentTab; label: string }[] =>
      visibleTabOrder.map((id) => ({
        id,
        label: MEETING_CONTENT_TAB_LABELS[id],
      })),
    [visibleTabOrder],
  );

  useMeetingContentTabShortcuts({
    enabled: tabShortcutsEnabled,
    activeTab,
    onTabChange: setActiveTab,
    visibleTabs: visibleTabOrder,
  });

  useEffect(() => {
    if (!visibleTabOrder.includes(activeTab)) {
      setActiveTab("summary");
    }
  }, [activeTab, setActiveTab, visibleTabOrder]);

  const handleLeaveTitleForSummary = useCallback(() => {
    setActiveTab("summary");
    setPendingSummaryEdit(true);
  }, [setActiveTab]);

  const handleSummaryEnterEditHandled = useCallback(() => {
    setPendingSummaryEdit(false);
  }, []);

  const isMarkdownTab = activeTab !== MEETING_DETAILS_TAB;

  const tabValue =
    activeTab === "summary"
      ? summary
      : activeTab === "notes"
        ? notes
        : activeTab === "transcription"
          ? transcription
          : "";

  const onTabSave =
    activeTab === "summary"
      ? onSummaryChange
      : activeTab === "notes"
        ? onNotesChange
        : onTranscriptionChange;

  const tabAriaLabel =
    activeTab === "summary"
      ? "Meeting summary"
      : activeTab === "notes"
        ? "Meeting notes"
        : activeTab === "transcription"
          ? "Meeting transcription"
          : "Meeting details";

  const triggerVariant =
    propertyTriggerVariant ?? (layout === "panel" ? "inlineChip" : "default");

  const propertiesProps = {
    meeting: meeting
      ? {
          ...meeting,
          // Keep in sync with the header format toggle (same source of truth).
          format: format ?? meeting.format,
        }
      : null,
    onStatusChange,
    onStartChange,
    onEndChange,
    onTrackedDurationSecondsChange,
    onProjectChange,
    onOrganizationChange,
    onAttendeeContactIdsChange,
    onFieldActivate,
    organizationOptions,
    contactOptions,
    projectOptions,
    onCreateOrganizationFromQuery,
    onCreateContactFromQuery,
    timerSession,
  };
  const googleLink = googleCalendarHtmlLink?.trim() || null;
  const scheduleStartAt = toPropertyDate(meeting?.startAt ?? null);
  const scheduleEndAt = toPropertyDate(meeting?.endAt ?? null);
  const scheduleDisabled = meeting == null;

  const titleEditor = (
    <OverviewNameEditor
      value={title}
      entityLabel="Meeting"
      placeholder={titlePlaceholder}
      autoEdit={titleAutoEdit ?? title === "New meeting"}
      allowEmpty={onEmptyTitleDiscard != null}
      onEmptyDiscard={onEmptyTitleDiscard}
      onLeaveTitle={(reason) => {
        if (reason === "enter" || reason === "tab") {
          handleLeaveTitleForSummary();
        }
      }}
      onSave={async (next) => {
        try {
          await onTitleChange(next);
          return { ok: true as const };
        } catch (error) {
          return {
            ok: false as const,
            error:
              error instanceof Error
                ? error.message
                : "Unable to save meeting.",
          };
        }
      }}
    />
  );

  const contentTabNav = (
    <div className="meeting-detail-view__tabs">
      <PillNav
        className="meeting-detail-view__tabs-nav"
        ariaLabel="Meeting content"
        items={contentTabs.map((tab) => ({
          value: tab.id,
          label: tab.label,
        }))}
        value={activeTab}
        onChange={setActiveTab}
      />
    </div>
  );

  const formatToggle = (
    <MeetingFormatToggle
      value={format}
      onChange={onFormatChange}
      disabled={meeting == null}
      locationOrganizationId={meeting?.locationOrganizationId}
      locationOrganizationAddress={meeting?.locationOrganizationAddress}
      onLocationOrganizationChange={onLocationOrganizationChange}
      organizationOptions={organizationOptions}
      onCreateOrganizationFromQuery={onCreateOrganizationFromQuery}
    />
  );

  const canEditProject =
    Boolean(onProjectChange) && (projectOptions?.length ?? 0) > 0;

  const projectDropdown = canEditProject ? (
    <PropertyDropdown
      value={meeting?.projectKey ?? DROPDOWN_NO_PROJECT_VALUE}
      options={projectOptions ?? []}
      onChange={(next) => onProjectChange?.(resolveDropdownProjectKey(next))}
      disabled={meeting == null}
      searchPlaceholder="Change project…"
      searchShortcutLabel="⇧P"
      ariaLabel="Project"
      taskPropertyDropdownId="project"
      fallbackIcon={<DefaultProjectIcon size={14} />}
      fallbackLabel="No project"
      mutedFallback
      triggerVariant="inlineChip"
      panelAlign="start"
    />
  ) : (
    <button
      type="button"
      className={[
        "property-dropdown-trigger",
        "property-dropdown-trigger--inline-chip",
        meeting?.projectName?.trim() ? null : "is-muted",
      ]
        .filter(Boolean)
        .join(" ")}
      data-task-property-dropdown="project"
      disabled={meeting == null}
      onClick={() => onFieldActivate?.("project")}
    >
      <span className="property-dropdown-trigger__icon" aria-hidden="true">
        <DefaultProjectIcon size={14} />
      </span>
      <span className="property-dropdown-trigger__label">
        {meeting?.projectName?.trim() || "No project"}
      </span>
    </button>
  );

  const startRoomAction =
    onStartRoom != null && isVideoCall ? (
      <button
        type="button"
        className="meeting-detail-view__start-room"
        onClick={onStartRoom}
        title="Host this meeting in the Meet app"
      >
        Open in Meet
      </button>
    ) : null;

  const layoutAction =
    onExpand != null ? (
      <button
        type="button"
        className="meeting-detail-view__layout-action"
        onClick={onExpand}
        aria-label="Expand meeting"
        title="Expand"
      >
        <ExpandLayoutIcon size={14} />
      </button>
    ) : onCollapse != null ? (
      <button
        type="button"
        className="meeting-detail-view__layout-action"
        onClick={onCollapse}
        aria-label="Collapse meeting"
        title="Collapse"
      >
        <CollapseLayoutIcon size={14} />
      </button>
    ) : null;

  useEffect(() => {
    if (!isMarkdownTab) {
      setDockToggle(null);
    }
  }, [isMarkdownTab]);

  const contentEditor = (
    <div
      className="meeting-detail-view__editor-shell"
      role="region"
      aria-label={tabAriaLabel}
    >
      {activeTab === MEETING_DETAILS_TAB ? (
        <div className="meeting-detail-view__details">
          {shouldShowMeetingRoomLinkCopy(roomGuestUrl) ? (
            <MeetingRoomLinkCopy url={(roomGuestUrl ?? "").trim()} />
          ) : null}
          <MeetingPortalEmailActions
            attendeeContactIds={meeting?.attendeeContactIds ?? []}
            attendeePortalEmails={meeting?.attendeePortalEmails}
            attendeeOptions={contactOptions ?? []}
            onSendInvite={onSendMeetingInvite}
            onSendReminder={onSendMeetingReminder}
            resolveContactHref={resolveContactHref}
            onNavigateHref={onNavigateHref}
          />
        </div>
      ) : (
        <MeetingContentTabEditor
          key={activeTab}
          tab={activeTab}
          value={tabValue}
          ariaLabel={tabAriaLabel}
          onSave={onTabSave}
          dockToggle
          onToggleDock={setDockToggle}
          enterEdit={activeTab === "summary" && pendingSummaryEdit}
          onEnterEditHandled={handleSummaryEnterEditHandled}
        />
      )}
    </div>
  );

  const bottomChrome =
    layoutAction || (layout === "panel" && dockToggle) ? (
      <div
        className={`meeting-detail-view__bottom-chrome${
          layout === "page"
            ? " meeting-detail-view__bottom-chrome--page-main"
            : ""
        }`}
      >
        <div className="meeting-detail-view__bottom-chrome-inner">
          <div className="meeting-detail-view__bottom-chrome-start">
            {layoutAction}
          </div>
          {layout === "panel" && dockToggle ? (
            <div className="meeting-detail-view__bottom-chrome-end">
              <FloatingPillToggleDock className="meeting-detail-view__bottom-chrome-toggle">
                {dockToggle}
              </FloatingPillToggleDock>
            </div>
          ) : null}
        </div>
      </div>
    ) : null;

  const closeAction = onClose ? (
    <button
      type="button"
      className="meeting-detail-view__header-action"
      onClick={onClose}
      aria-label="Close meeting panel"
    >
      <XIcon size={14} />
    </button>
  ) : null;

  if (layout === "page") {
    return (
      <div
        className="meeting-detail-split meeting-detail-page"
        data-content-detail
        data-detail-split=""
        data-meeting-detail-layout="page"
      >
        <DetailWithPropertiesLayout
          storageKey={MEETING_PROPERTIES_PANEL_WIDTH_KEY}
          main={
            <div className="inbox-detail-layout">
              <div className="inbox-detail-body inbox-detail-body--document meeting-detail-page__body">
                {closeAction ? (
                  <div className="meeting-detail-view__overlay-chrome">
                    <div className="meeting-detail-view__header-actions">
                      {closeAction}
                    </div>
                  </div>
                ) : null}
                <ContentDetailTitleHeader>
                  <div className="meeting-detail-view__schedule-above-title">
                    <MeetingScheduleDropdown
                      startAt={scheduleStartAt}
                      endAt={scheduleEndAt}
                      disabled={scheduleDisabled}
                      onStartChange={onStartChange}
                      onEndChange={onEndChange}
                      triggerVariant="inlineChip"
                    />
                    <div className="meeting-detail-view__schedule-above-title-timer">
                      <TrackedTimeField
                        variant="pill"
                        trackedDurationSeconds={
                          meeting?.trackedDurationSeconds ?? null
                        }
                        trackedMinutes={meeting?.trackedMinutes ?? null}
                        scheduleMinutes={trackedMinutesFromMeetingSchedule(
                          scheduleStartAt,
                          scheduleEndAt,
                        )}
                        disabled={scheduleDisabled}
                        onTrackedDurationSecondsChange={
                          onTrackedDurationSecondsChange
                        }
                        timerSession={timerSession}
                      />
                      {startRoomAction}
                    </div>
                  </div>
                  <p className="content-detail-display-id">{displayId}</p>
                  {titleEditor}
                  <div className="meeting-detail-view__meta-below-title">
                    {projectDropdown}
                    {formatToggle}
                  </div>
                </ContentDetailTitleHeader>
                <div className="meeting-detail-view__content meeting-detail-view__content--page">
                  {contentTabNav}
                  {contentEditor}
                </div>
                {bottomChrome}
              </div>
            </div>
          }
          properties={
            <MeetingPropertiesStacked
              {...propertiesProps}
              showTimer={false}
              showSchedule={false}
              showProject={false}
              googleCalendarHtmlLink={googleLink}
            />
          }
          dock={
            dockToggle ? (
              <FloatingPillToggleDock>{dockToggle}</FloatingPillToggleDock>
            ) : null
          }
        />
      </div>
    );
  }

  return (
    <div
      className="meeting-detail-view meeting-detail-view--panel"
      data-meeting-detail-layout="panel"
    >
      <header className="meeting-detail-view__header">
        <div className="meeting-detail-view__format-row">
          {formatToggle}
          {startRoomAction}
        </div>
        <div className="meeting-detail-view__title-row">
          <div className="meeting-detail-view__title">{titleEditor}</div>
          {closeAction ? (
            <div className="meeting-detail-view__header-actions">
              {closeAction}
            </div>
          ) : null}
        </div>
      </header>
      <MeetingPropertiesInlineChips
        {...propertiesProps}
        triggerVariant={triggerVariant}
      />
      {googleLink ? (
        <a
          className="meeting-properties-stacked__google-link meeting-detail-view__google-link"
          href={googleLink}
          target="_blank"
          rel="noopener noreferrer"
        >
          View in Google Calendar
        </a>
      ) : null}
      <div className="meeting-detail-view__content meeting-detail-view__content--page">
        {contentTabNav}
        {contentEditor}
      </div>
      {bottomChrome}
    </div>
  );
}
