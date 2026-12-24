/**
 * Meetings are hosted in the separate Meet app (~/BacksterOS/Projects/BMT/Codebase).
 * The desktop shell only links to it: lemo-meet://meeting/<id> opens Meet on
 * that meeting, and guests join on the client portal.
 */
export const MEET_APP_SCHEME = "lemo-meet";

export function meetAppMeetingLink(meetingId: string): string {
  return `${MEET_APP_SCHEME}://meeting/${encodeURIComponent(meetingId.trim())}`;
}

/** Guest join link on the client portal (shared in invites). */
export function guestMeetUrl(meetingId: string): string {
  let base = "https://client.lemo-design.com";
  try {
    const fromEnv = (
      import.meta as ImportMeta & { env?: { VITE_GUEST_PORTAL_URL?: string } }
    ).env?.VITE_GUEST_PORTAL_URL?.trim();
    if (fromEnv) base = fromEnv.replace(/\/+$/, "");
  } catch {
    /* Node tests / non-Vite runners */
  }
  return `${base}/meet/${encodeURIComponent(meetingId.trim())}`;
}

/** Opens Meet on this meeting (Meet must be installed; macOS routes the link). */
export async function openMeetingInMeetApp(meetingId: string): Promise<void> {
  const id = meetingId.trim();
  if (!id) return;
  const link = meetAppMeetingLink(id);
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(link);
  } catch (error) {
    console.warn("[meet] could not open Meet:", error);
    window.location.href = link;
  }
}
