/**
 * Allowlisted project Documents file types (beyond markdown).
 * Used by storage keys, content-type inference, and vault replication.
 */

import { contentTypeFromFilename } from "./task-attachment-content-type.js";

export const DEFAULT_MARKDOWN_CONTENT_TYPE =
  "text/markdown; charset=utf-8" as const;

/** Extensions kept under Projects/{key}/Documents/ (plus .md everywhere). */
export const PROJECT_DOCUMENT_FILE_EXTENSIONS = [
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "docx",
  "xlsx",
  "doc",
  "xls",
  "pptx",
  "csv",
  "txt",
  "md",
] as const;

export type ProjectDocumentFileExtension =
  (typeof PROJECT_DOCUMENT_FILE_EXTENSIONS)[number];

const PROJECT_DOCUMENT_EXT_SET = new Set<string>(
  PROJECT_DOCUMENT_FILE_EXTENSIONS,
);

const PROJECT_DOCUMENTS_PATH =
  /^Projects\/[^/]+\/Documents(?:\/|$)/i;

export function extensionFromPath(filePath: string): string {
  const base = filePath.trim().split(/[/\\]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function hasFileExtension(filePath: string): boolean {
  return extensionFromPath(filePath).length > 0;
}

export function isProjectDocumentFileExtension(ext: string): boolean {
  return PROJECT_DOCUMENT_EXT_SET.has(ext.toLowerCase());
}

/** True when path is under Projects/{key}/Documents/. */
export function isProjectDocumentsVaultPath(relativePath: string): boolean {
  return PROJECT_DOCUMENTS_PATH.test(relativePath.replace(/\\/g, "/"));
}

/**
 * Vault twinning: all .md files, plus allowlisted binaries under
 * Projects/{key}/Documents/.
 */
export function isReplicableVaultFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? "";
  const ext = extensionFromPath(base);
  if (!ext) return false;
  if (ext === "md") return true;
  if (!isProjectDocumentsVaultPath(normalized)) return false;
  return isProjectDocumentFileExtension(ext);
}

export function isMarkdownDocumentPath(filePath: string): boolean {
  const ext = extensionFromPath(filePath);
  return !ext || ext === "md";
}

export function isMarkdownContentType(contentType: string | null | undefined): boolean {
  const mime = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    mime === "" ||
    mime === "text/markdown" ||
    mime === "text/x-markdown" ||
    mime === "text/plain"
  );
}

export function contentTypeForDocumentPath(
  filePath: string,
  declared?: string | null,
): string {
  const header = (declared ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    header &&
    header !== "application/octet-stream" &&
    header !== "binary/octet-stream"
  ) {
    if (header === "text/markdown" || header === "text/x-markdown") {
      return DEFAULT_MARKDOWN_CONTENT_TYPE;
    }
    if (header === "image/jpg" || header === "image/pjpeg") {
      return "image/jpeg";
    }
    return header;
  }
  if (isMarkdownDocumentPath(filePath)) {
    return DEFAULT_MARKDOWN_CONTENT_TYPE;
  }
  return contentTypeFromFilename(filePath) ?? "application/octet-stream";
}

export function snippetForBinaryDocument(input: {
  path: string;
  title?: string | null;
  byteSize: number;
}): string {
  const name =
    input.title?.trim() ||
    input.path.trim().split(/[/\\]/).pop() ||
    "file";
  const size =
    input.byteSize < 1024
      ? `${input.byteSize} B`
      : input.byteSize < 1024 * 1024
        ? `${(input.byteSize / 1024).toFixed(1)} KB`
        : `${(input.byteSize / (1024 * 1024)).toFixed(1)} MB`;
  const ext = extensionFromPath(input.path).toUpperCase() || "FILE";
  return `${name} · ${ext} · ${size}`;
}

/** Max bytes for a binary project document, including vault replication. */
export const MAX_DOCUMENT_FILE_BYTES = 500 * 1024 * 1024;

/** Legacy base64 replication stays buffered, so keep its previous upper bound. */
export const MAX_LEGACY_VAULT_FILE_BYTES = 50 * 1024 * 1024;

/** Max bytes for vault twinning of a path (markdown vs binary). */
export function vaultReplicationMaxBytes(relativePath: string): number {
  const ext = extensionFromPath(relativePath);
  if (ext === "md") return 5 * 1024 * 1024;
  return MAX_DOCUMENT_FILE_BYTES;
}
