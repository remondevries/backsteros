/**
 * Images attached to a direct-provider post (Bluesky, Facebook, Instagram):
 * checked and decoded once, then handed to the platform as bytes. Instagram
 * only takes a link, so it gets a short-lived R2 URL.
 */

import { newId } from "../../lib/crypto.js";
import { isR2Configured, presignR2GetObject, putR2Object } from "../../lib/r2-object-store.js";
import { decodeTaskImageBase64 } from "../../lib/task-image-content-type.js";

export const MAX_POST_IMAGES = 4;
/** Facebook and Instagram take up to 8 MB per photo. */
export const MAX_POST_IMAGE_BYTES = 8 * 1024 * 1024;

const TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

export type PostImage = {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
  alt: string;
};

export class PostImageError extends Error {
  readonly status = 400;
  readonly code = "bad_image";
}

export type PostImageUpload = { data: string; contentType?: string; filename?: string; alt?: string };

function sniff(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

/** Decode uploads; the bytes decide the type, not the declared one. */
export function decodePostImages(uploads: readonly PostImageUpload[] | null | undefined): PostImage[] {
  if (!uploads?.length) return [];
  if (uploads.length > MAX_POST_IMAGES) {
    throw new PostImageError(`Add at most ${MAX_POST_IMAGES} images`);
  }
  return uploads.map((upload, index) => {
    const bytes = decodeTaskImageBase64(upload.data);
    if (!bytes?.byteLength) throw new PostImageError("An image couldn't be read. Pick it again.");
    if (bytes.byteLength > MAX_POST_IMAGE_BYTES) throw new PostImageError("Images must be 8 MB or smaller");
    const contentType = sniff(bytes);
    if (!contentType) throw new PostImageError("Images must be JPEG, PNG, WebP, or GIF");
    return {
      bytes,
      contentType,
      filename: upload.filename?.trim() || `image-${index + 1}.${TYPES[contentType]}`,
      alt: upload.alt?.trim() ?? "",
    };
  });
}

/** Store the image in R2 and return a link Instagram can download for an hour. */
export async function publicImageUrl(workspaceId: string, image: PostImage): Promise<string> {
  if (!isR2Configured()) {
    throw new PostImageError(
      "Instagram downloads images from a link, and this core has no R2 storage. Use an image link instead.",
    );
  }
  const key = `social-publish/${workspaceId}/${newId()}.${TYPES[image.contentType] ?? "jpg"}`;
  await putR2Object(key, image.bytes, image.contentType);
  return presignR2GetObject(key, 3600);
}
