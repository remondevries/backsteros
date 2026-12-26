import { isR2Configured, presignR2GetObject } from "../../lib/r2-object-store.js";

/** Largest video Firm accepts (Bluesky's limit; the others allow more). */
export const MAX_POST_VIDEO_BYTES = 100 * 1024 * 1024;

export type PostVideo = {
  bytes: Uint8Array;
  contentType: "video/mp4" | "video/quicktime";
  filename: string;
  /** Storage key of the stored copy (presigned for platforms that download). */
  storageKey: string;
};

export class PostVideoError extends Error {
  readonly status = 400;
  readonly code = "bad_video";
}

/** MP4 or QuickTime by the `ftyp` box; null for anything else. */
export function sniffVideo(bytes: Uint8Array): PostVideo["contentType"] | null {
  if (bytes.byteLength < 12) return null;
  const box = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
  if (box !== "ftyp") return null;
  const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
  return brand === "qt  " ? "video/quicktime" : "video/mp4";
}

/** A link Instagram, Threads and Facebook can download the video from for an hour. */
export async function publicVideoUrl(video: PostVideo, platformLabel: string): Promise<string> {
  if (!isR2Configured()) {
    throw new PostVideoError(
      `${platformLabel} downloads videos from a link, and this core has no R2 storage. Post videos from the cloud.`,
    );
  }
  return presignR2GetObject(video.storageKey.replace(/\\/g, "/"), 3600);
}

/** Wait between status checks while a platform processes a video. */
export const VIDEO_POLL_MS = 5000;
/** Give up after this long (Instagram Reels can take a few minutes). */
export const VIDEO_PROCESS_TIMEOUT_MS = 10 * 60 * 1000;
