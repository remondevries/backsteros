import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, open, rename, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

export type FileInputStream =
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array | string>
  | null;

export class StreamFileError extends Error {
  constructor(
    public readonly code:
      | "empty_body"
      | "payload_too_large"
      | "incomplete_body",
    message: string,
  ) {
    super(message);
  }
}

export type StreamedFile = {
  byteSize: number;
  checksum: string;
};

/** Spool to a sibling temporary file; replace the destination only after success. */
export async function writeStreamToFile(
  absolute: string,
  input: FileInputStream,
  options: {
    maxBytes: number;
    rejectEmpty?: boolean;
    expectedChecksum?: string;
    expectedSize?: number;
    mtimeMs?: number;
    skip?: (file: StreamedFile) => Promise<boolean>;
  },
): Promise<StreamedFile & { skipped: boolean }> {
  const dir = path.dirname(absolute);
  await mkdir(dir, { recursive: true });
  const temp = path.join(dir, "." + randomUUID() + ".upload-tmp");
  const hash = createHash("sha256");
  let byteSize = 0;
  const web =
    input && "getReader" in input ? (input as ReadableStream<Uint8Array>) : null;
  const reader = web ? web.getReader() : null;
  let finished = false;
  try {
    const handle = await open(temp, "wx");
    try {
      const consume = async (value: Uint8Array | string) => {
        const chunk = typeof value === "string" ? Buffer.from(value) : value;
        byteSize += chunk.byteLength;
        if (byteSize > options.maxBytes) {
          throw new StreamFileError(
            "payload_too_large",
            "File exceeds " + Math.round(options.maxBytes / (1024 * 1024)) + " MB limit",
          );
        }
        hash.update(chunk);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(
            chunk,
            offset,
            chunk.byteLength - offset,
          );
          offset += bytesWritten;
        }
      };
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await consume(value);
        }
      } else if (input) {
        for await (const chunk of input as AsyncIterable<Uint8Array | string>) {
          await consume(chunk);
        }
      }
      finished = true;
    } finally {
      await handle.close();
    }
    if (options.rejectEmpty && byteSize === 0) {
      throw new StreamFileError("empty_body", "Empty body");
    }
    const checksum = hash.digest("hex");
    if (options.expectedChecksum && checksum !== options.expectedChecksum) {
      throw new StreamFileError("incomplete_body", "Transferred file checksum mismatch");
    }
    if (options.expectedSize !== undefined && byteSize !== options.expectedSize) {
      throw new StreamFileError("incomplete_body", "Transferred file size mismatch");
    }
    if (options.skip && (await options.skip({ byteSize, checksum }))) {
      return { byteSize, checksum, skipped: true };
    }
    try {
      const existing = await stat(absolute);
      await chmod(temp, existing.mode & 0o777);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (options.mtimeMs !== undefined) {
      const time = options.mtimeMs / 1000;
      await utimes(temp, time, time);
    }
    await rename(temp, absolute);
    return { byteSize, checksum, skipped: false };
  } finally {
    if (reader) {
      if (!finished) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    await rm(temp, { force: true });
  }
}

export async function hashFileStream(absolute: string): Promise<StreamedFile> {
  const hash = createHash("sha256");
  let byteSize = 0;
  for await (const chunk of createReadStream(absolute)) {
    hash.update(chunk);
    byteSize += chunk.length;
  }
  return { byteSize, checksum: hash.digest("hex") };
}

export function fileWebStream(absolute: string): ReadableStream<Uint8Array> {
  return Readable.toWeb(createReadStream(absolute)) as ReadableStream<Uint8Array>;
}
