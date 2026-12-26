import type { PublishSocialPostResult } from "@backsteros/contracts";

import type { PostImage } from "../publish-images.js";
import { escapeLinkedInText, LinkedInApiError, linkedInRequest, linkedInUpload } from "./client.js";
import { linkedInTargetFor, type AccountKind, type LinkedInTargetContext } from "./store.js";

/** LinkedIn's commentary limit. */
export const LINKEDIN_MAX_CHARS = 3000;
/** Feed post ids for direct LinkedIn posts: `linkedin:urn:li:share:…`. */
const PREFIX = "linkedin:";

export const linkedInPostId = (urn: string) => `${PREFIX}${urn}`;

export function linkedInUrnOf(postId: string): string | null {
  const urn = postId.startsWith(PREFIX) ? postId.slice(PREFIX.length) : postId;
  return /^urn:li:(share|ugcPost):[\w-]+$/.test(urn) ? urn : null;
}

/** Post body for /rest/posts (exported for tests). */
export function linkedInPostBody(input: { authorUrn: string; text: string; imageUrns: readonly string[]; alts?: readonly string[] }) {
  const content =
    input.imageUrns.length === 1
      ? { media: { id: input.imageUrns[0], ...(input.alts?.[0] ? { altText: input.alts[0] } : {}) } }
      : input.imageUrns.length > 1
        ? {
            multiImage: {
              images: input.imageUrns.map((id, index) => ({ id, ...(input.alts?.[index] ? { altText: input.alts[index] } : {}) })),
            },
          }
        : undefined;
  return {
    author: input.authorUrn,
    commentary: escapeLinkedInText(input.text),
    visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
    ...(content ? { content } : {}),
  };
}

async function uploadImage(target: LinkedInTargetContext, image: PostImage): Promise<string> {
  const init = await linkedInRequest<{ value?: { uploadUrl?: string; image?: string } }>(
    target.token,
    "POST",
    "/rest/images?action=initializeUpload",
    { initializeUploadRequest: { owner: target.authorUrn } },
  );
  const { uploadUrl, image: urn } = init.body.value ?? {};
  if (!uploadUrl || !urn) throw new LinkedInApiError(502, "LinkedIn didn't return an image upload link", "linkedin_upload");
  await linkedInUpload(target.token, uploadUrl, image.bytes, image.contentType);
  return urn;
}

async function requireTarget(workspaceId: string, accountKind: AccountKind) {
  const target = await linkedInTargetFor(workspaceId, accountKind);
  if (!target) {
    throw new LinkedInApiError(400, "LinkedIn isn't connected directly for this account", "not_connected");
  }
  return target;
}

export async function publishLinkedInPost(
  workspaceId: string,
  input: { accountKind: AccountKind; body: string; firstComment?: string | null; images?: readonly PostImage[] },
): Promise<PublishSocialPostResult> {
  const target = await requireTarget(workspaceId, input.accountKind);
  const text = input.body.trim();
  const images = input.images ?? [];
  if (!text && !images.length) throw new LinkedInApiError(400, "Write something to post", "bad_request");
  if ([...text].length > LINKEDIN_MAX_CHARS) {
    throw new LinkedInApiError(400, `LinkedIn posts are at most ${LINKEDIN_MAX_CHARS} characters`, "too_long");
  }
  const imageUrns: string[] = [];
  for (const image of images) imageUrns.push(await uploadImage(target, image));
  const created = await linkedInRequest<{ id?: string }>(
    target.token,
    "POST",
    "/rest/posts",
    linkedInPostBody({ authorUrn: target.authorUrn, text, imageUrns, alts: images.map(image => image.alt) }),
  );
  const urn = created.headers.get("x-restli-id") ?? created.body.id;
  if (!urn) throw new LinkedInApiError(502, "LinkedIn didn't return the new post's id", "linkedin_post_id");
  const firstComment = input.firstComment?.trim();
  if (firstComment) {
    await linkedInRequest(target.token, "POST", `/rest/socialActions/${encodeURIComponent(urn)}/comments`, {
      actor: target.authorUrn,
      object: urn,
      message: { text: escapeLinkedInText(firstComment) },
    });
  }
  return {
    posts: [
      {
        id: linkedInPostId(urn),
        platform: "linkedin",
        accountId: target.account.id,
        status: "published",
        text,
        postedAt: new Date().toISOString(),
      },
    ],
  };
}

export async function deleteLinkedInPost(workspaceId: string, input: { accountKind: AccountKind; postId: string }) {
  const target = await requireTarget(workspaceId, input.accountKind);
  const urn = linkedInUrnOf(input.postId);
  if (!urn) throw new LinkedInApiError(400, "Not a LinkedIn post id", "bad_request");
  await linkedInRequest(target.token, "DELETE", `/rest/posts/${encodeURIComponent(urn)}`);
  return { deleted: true as const };
}
