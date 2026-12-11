/**
 * undici / Fetch Headers only accept ByteString values. Putting €, em dashes,
 * or other non-ASCII into `Content-Disposition: filename="…"` throws and
 * surfaces as HTTP 500 (OS-162). Keep the quoted filename ASCII; optionally
 * add RFC 5987 `filename*` for clients that want the original name.
 */
export function asciiFilenameForHeader(
  name: string | null | undefined,
  fallback = "download.bin",
): string {
  const cleaned = (name || fallback)
    .replace(/[^\x20-\x7E]/g, "_")
    .replace(/"/g, "")
    .trim();
  return cleaned || fallback;
}

export function inlineContentDisposition(
  name: string | null | undefined,
  fallback = "download.bin",
): string {
  const ascii = asciiFilenameForHeader(name, fallback);
  const original = (name || fallback).replace(/[\r\n"]/g, "").trim() || fallback;
  if (original === ascii) {
    return `inline; filename="${ascii}"`;
  }
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(original)}`;
}
