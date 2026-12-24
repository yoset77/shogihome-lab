import path from "node:path";
import lockfile, { type LockOptions } from "proper-lockfile";
import type { OperationOptions } from "retry";

export const FILE_LOCK_OPTIONS: LockOptions = {
  stale: 10000,
  realpath: false,
};

export const FILE_LOCK_RETRY_OPTIONS: OperationOptions = {
  retries: 3,
  factor: 1.5,
  minTimeout: 100,
};

export const normalizeLockPath = (filePath: string): string => path.resolve(filePath);

/**
 * Acquires proper-lockfile locks in a deterministic order.
 * If any acquisition fails, locks already acquired are released before rethrowing.
 */
export async function acquireFileLocks(filePaths: readonly string[]): Promise<() => Promise<void>> {
  const paths = [...new Set(filePaths.map(normalizeLockPath))].sort((a, b) => a.localeCompare(b));
  const unlocks: Array<() => Promise<void>> = [];
  try {
    for (const filePath of paths) {
      unlocks.push(
        await lockfile.lock(filePath, {
          ...FILE_LOCK_OPTIONS,
          retries: FILE_LOCK_RETRY_OPTIONS,
        }),
      );
    }
  } catch (error) {
    for (const unlock of unlocks.reverse()) {
      await unlock().catch((releaseError) => {
        console.error("acquireFileLocks: failed to release the file lock", releaseError);
      });
    }
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    let firstError: unknown;
    for (const unlock of unlocks.reverse()) {
      try {
        await unlock();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError) throw firstError;
  };
}
