import type { TaskWriteActor } from "../lib/write-actor.js";

/** Same status inbound ticket email uses when a client reply needs attention. */
export const CLIENT_COMMENT_INBOX_STATUS = "triage" as const;

/**
 * Resolve comment author side for inbox attention.
 * Workspace owner contact is always team (Remon posting as his CRM contact).
 */
export function resolveTaskCommentAuthorSide(input: {
  authorSide?: "client" | "team" | null;
  /** Actor kind when authorSide is omitted. */
  authorKind?: TaskWriteActor["kind"] | null;
  contactId?: string | null;
  ownerContactId?: string | null;
}): "client" | "team" {
  const ownerContactId = input.ownerContactId?.trim() || null;
  const contactId = input.contactId?.trim() || null;
  if (ownerContactId && contactId && ownerContactId === contactId) {
    return "team";
  }
  if (input.authorSide === "client" || input.authorSide === "team") {
    return input.authorSide;
  }
  if (input.authorKind === "contact" || contactId) {
    return "client";
  }
  return "team";
}

/** What to do to the parent task after a comment lands. */
export function taskCommentInboxAttention(input: {
  authorSide: "client" | "team";
  currentStatus: string;
}): {
  stampInboxUpdated: boolean;
  clearInboxUpdated: boolean;
  status?: typeof CLIENT_COMMENT_INBOX_STATUS;
} {
  if (input.authorSide === "client") {
    const alreadyTriage =
      input.currentStatus.trim().toLowerCase() === CLIENT_COMMENT_INBOX_STATUS;
    return {
      stampInboxUpdated: true,
      clearInboxUpdated: false,
      ...(alreadyTriage ? {} : { status: CLIENT_COMMENT_INBOX_STATUS }),
    };
  }
  return { stampInboxUpdated: false, clearInboxUpdated: true };
}
