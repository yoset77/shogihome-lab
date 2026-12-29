import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { FILE_LOCK_OPTIONS, FILE_LOCK_RETRY_OPTIONS } from "./lock";

const CLEANUP_RETRY_DELAYS_MS = [50, 100];

export const requiresClosedRenameTarget = (): boolean => process.platform === "win32";

function getTempFilePath(filePath: string): string {
  return path.join(path.dirname(filePath), `.atomic-${randomUUID()}.tmp`);
}

async function removeTempFile(tempFilePath: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.unlink(tempFilePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return;
      const retryable = code === "EBUSY" || code === "EPERM" || code === "EACCES";
      if (!retryable || attempt >= CLEANUP_RETRY_DELAYS_MS.length) {
        console.error("writeStreamAtomic: failed to remove the temporary file", error);
        return;
      }
      await delay(CLEANUP_RETRY_DELAYS_MS[attempt]);
    }
  }
}

export type WriteStreamAtomicOptions = {
  encoding?: BufferEncoding;
  highWaterMark?: number;
  overwrite?: boolean;
  /**
   * Called after the handler completed and the temporary file is fully written,
   * but before the target file is replaced. The target file is still the old
   * content at this point and the temporary file is complete.
   * If this hook throws, the target file is not modified and the temporary file
   * is cleaned up. Use onPublishFailed to release resources retained by this
   * hook if preparation or publication fails.
   */
  beforePublish?: (tempFilePath: string) => Promise<void>;
  /**
   * Runs on failure under the writer lock, before temporary file cleanup.
   * May run even if preparation never started. The original error is preserved.
   */
  onPublishFailed?: () => Promise<void>;
  /**
   * Called synchronously right after the target file has been replaced.
   * Errors thrown here are logged and do not fail the operation because the
   * file has already been published.
   */
  onPublished?: () => void;
};

/**
 * Execute a function that writes to a stream atomically.
 * The stream is opened to a temporary file and renamed to the target file on success.
 * The process is protected by a file lock.
 */
export async function writeStreamAtomic(
  filePath: string,
  handler: (stream: fs.WriteStream) => Promise<void>,
  options?: WriteStreamAtomicOptions,
): Promise<void> {
  const resolvedPath = path.resolve(filePath);
  const tempFilePath = getTempFilePath(resolvedPath);
  const { overwrite, beforePublish, onPublishFailed, onPublished, ...streamOptions } =
    options ?? {};

  // Lock the target file to prevent concurrent writes from other processes
  const unlock = await lockfile.lock(resolvedPath, {
    ...FILE_LOCK_OPTIONS,
    retries: FILE_LOCK_RETRY_OPTIONS,
  });

  let stream: fs.WriteStream | undefined;
  let streamError: Error | undefined;
  let rejectStreamError: ((error: Error) => void) | undefined;
  const streamErrorPromise = new Promise<never>((_, reject) => {
    rejectStreamError = reject;
  });
  const onStreamError = (error: Error) => {
    streamError ??= error;
    rejectStreamError?.(error);
  };

  let handlerPromise: Promise<void> | undefined;
  let failure: unknown;
  let failed = false;
  let published = false;
  try {
    if (overwrite === false) {
      try {
        await fs.promises.lstat(resolvedPath);
        throw Object.assign(new Error("File already exists"), { code: "EEXIST" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    stream = fs.createWriteStream(tempFilePath, { ...streamOptions, flags: "wx" });
    stream.on("error", onStreamError);
    handlerPromise = handler(stream);
    await Promise.race([handlerPromise, streamErrorPromise]);
    if (streamError) {
      throw streamError;
    }
    // Ensure the temporary file is fully flushed before publishing.
    if (stream) {
      if (!stream.writableEnded && !stream.destroyed) {
        stream.end();
      }
      await finished(stream);
      if (streamError) {
        throw streamError;
      }
    }
    await beforePublish?.(tempFilePath);
    // A stream error observed during publication preparation must not publish the file.
    if (streamError) {
      throw streamError;
    }
    if (overwrite === false) {
      // The early check avoids wasted work; link still protects against racing writers.
      await fs.promises.link(tempFilePath, resolvedPath);
    } else {
      await fs.promises.rename(tempFilePath, resolvedPath);
    }
    published = true;
  } catch (e) {
    failed = true;
    failure = e;
    if (stream && !stream.destroyed) {
      stream.destroy();
    }
    await handlerPromise?.catch(() => undefined);
    if (stream) {
      await finished(stream, { cleanup: true }).catch(() => undefined);
    }
    try {
      await onPublishFailed?.();
    } catch (error) {
      console.error("writeStreamAtomic: failed to roll back before unlocking", error);
    }
  } finally {
    stream?.off("error", onStreamError);
    // A successful rename consumes the temporary name. After link, removing
    // the extra name is cleanup and must never trigger a rollback.
    if (!published || overwrite === false) {
      await removeTempFile(tempFilePath);
    }
  }

  // The file has been published (or the operation already failed). From here on
  // errors must not turn a successful publish into a reported failure.
  if (published) {
    try {
      onPublished?.();
    } catch (e) {
      console.error("writeStreamAtomic: post-publish callback failed", e);
    }
  }
  try {
    await unlock();
  } catch (e) {
    console.error(
      published
        ? "writeStreamAtomic: failed to release the file lock after publishing"
        : "writeStreamAtomic: failed to release the file lock",
      e,
    );
  }
  if (failed) {
    throw failure;
  }
}
