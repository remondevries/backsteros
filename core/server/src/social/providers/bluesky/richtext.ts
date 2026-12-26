/**
 * Bluesky rich text: links, @mentions and #hashtags become facets with UTF-8
 * byte ranges (the AT Protocol counts bytes, not characters).
 */

export const BLUESKY_MAX_GRAPHEMES = 300;

export type BlueskyFacet = {
  index: { byteStart: number; byteEnd: number };
  features: (
    | { $type: "app.bsky.richtext.facet#link"; uri: string }
    | { $type: "app.bsky.richtext.facet#mention"; did: string }
    | { $type: "app.bsky.richtext.facet#tag"; tag: string }
  )[];
};

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

export function countGraphemes(text: string): number {
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (!Segmenter) return [...text].length;
  let count = 0;
  for (const _ of new Segmenter("en", { granularity: "grapheme" }).segment(text)) count += 1;
  return count;
}

type Match = { start: number; end: number; kind: "link" | "mention" | "tag"; value: string };

const LINK = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const MENTION = /(^|[\s(])@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)/gi;
const TAG = /(^|\s)#([^\s#.,!?;:()[\]{}"'`]{1,64})/gu;
const TRAILING = /[.,;:!?)\]}'"]+$/;

/** Links, mentions and tags in text order (no overlaps). */
export function findRichTextMatches(text: string): Match[] {
  const matches: Match[] = [];
  for (const found of text.matchAll(LINK)) {
    const raw = found[0].replace(TRAILING, "");
    const start = found.index ?? 0;
    matches.push({ start, end: start + raw.length, kind: "link", value: raw });
  }
  for (const found of text.matchAll(MENTION)) {
    const handle = found[2] ?? "";
    const start = (found.index ?? 0) + (found[1]?.length ?? 0);
    matches.push({ start, end: start + 1 + handle.length, kind: "mention", value: handle.toLowerCase() });
  }
  for (const found of text.matchAll(TAG)) {
    const tag = (found[2] ?? "").replace(TRAILING, "");
    if (!tag || /^\d+$/.test(tag)) continue;
    const start = (found.index ?? 0) + (found[1]?.length ?? 0);
    matches.push({ start, end: start + 1 + tag.length, kind: "tag", value: tag });
  }
  matches.sort((a, b) => a.start - b.start);
  const result: Match[] = [];
  let lastEnd = -1;
  for (const match of matches) {
    if (match.start < lastEnd) continue;
    result.push(match);
    lastEnd = match.end;
  }
  return result;
}

/**
 * Facets for a post. Mentions resolve handle → DID; unknown handles stay
 * plain text rather than failing the post.
 */
export async function buildBlueskyFacets(
  text: string,
  resolveHandle: (handle: string) => Promise<string | null>,
): Promise<BlueskyFacet[]> {
  const facets: BlueskyFacet[] = [];
  for (const match of findRichTextMatches(text)) {
    const index = {
      byteStart: byteLength(text.slice(0, match.start)),
      byteEnd: byteLength(text.slice(0, match.end)),
    };
    if (match.kind === "link") {
      facets.push({ index, features: [{ $type: "app.bsky.richtext.facet#link", uri: match.value }] });
    } else if (match.kind === "tag") {
      facets.push({ index, features: [{ $type: "app.bsky.richtext.facet#tag", tag: match.value }] });
    } else {
      const did = await resolveHandle(match.value).catch(() => null);
      if (did) {
        facets.push({ index, features: [{ $type: "app.bsky.richtext.facet#mention", did }] });
      }
    }
  }
  return facets;
}
