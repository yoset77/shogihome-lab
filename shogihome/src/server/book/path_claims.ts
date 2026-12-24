import { canonicalForComparison } from "@/server/file/path";

const claimCounts = new Map<string, number>();
const mutationTokens = new Map<string, symbol>();
const mutationWaiters = new Set<() => void>();

export interface BookPathClaim {
  readonly paths: ReadonlySet<string>;
  release(): void;
}

export type BookMutationAcquisition =
  | { ok: true; release: () => void; paths: string[] }
  | { ok: false; reason: "book-in-use" | "busy"; paths: string[] };

const uniqueNormalized = (paths: readonly string[]): string[] =>
  [...new Set(paths.map(canonicalForComparison))].sort((a, b) => a.localeCompare(b));

function notifyMutationWaiters(): void {
  for (const waiter of [...mutationWaiters]) waiter();
}

function waitForNoMutation(paths: readonly string[]): Promise<void> {
  if (!paths.some((filePath) => mutationTokens.has(filePath))) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const check = () => {
      if (paths.some((filePath) => mutationTokens.has(filePath))) return;
      mutationWaiters.delete(check);
      resolve();
    };
    mutationWaiters.add(check);
  });
}

function addPaths(paths: readonly string[]): void {
  for (const filePath of paths) {
    claimCounts.set(filePath, (claimCounts.get(filePath) ?? 0) + 1);
  }
}

function removePaths(paths: readonly string[]): void {
  for (const filePath of paths) {
    const next = (claimCounts.get(filePath) ?? 0) - 1;
    if (next > 0) {
      claimCounts.set(filePath, next);
    } else {
      claimCounts.delete(filePath);
    }
  }
}

/**
 * Register active use before I/O and keep the same keys until release, even
 * when a save replaces the file or a directory alias later disappears.
 */
export async function claimBookPaths(filePaths: readonly string[]): Promise<BookPathClaim> {
  let normalized = uniqueNormalized(filePaths);
  while (normalized.some((filePath) => mutationTokens.has(filePath))) {
    await waitForNoMutation(normalized);
    normalized = uniqueNormalized(filePaths);
  }
  addPaths(normalized);
  let released = false;
  return {
    paths: new Set(normalized),
    release() {
      if (released) return;
      released = true;
      removePaths(normalized);
    },
  };
}

export const hasActiveBookPathClaim = (filePath: string): boolean =>
  (claimCounts.get(canonicalForComparison(filePath)) ?? 0) > 0;

/**
 * Starts an in-process mutation while rejecting active book sessions and concurrent mutations.
 */
export function tryAcquireBookPathMutation(filePaths: readonly string[]): BookMutationAcquisition {
  const normalized = uniqueNormalized(filePaths);
  const inUse = normalized.filter((filePath) => (claimCounts.get(filePath) ?? 0) > 0);
  if (inUse.length) {
    return { ok: false, reason: "book-in-use", paths: inUse };
  }
  if (normalized.some((filePath) => mutationTokens.has(filePath))) {
    return { ok: false, reason: "busy", paths: [] };
  }
  const token = Symbol();
  for (const filePath of normalized) mutationTokens.set(filePath, token);
  let released = false;
  return {
    ok: true,
    paths: normalized,
    release() {
      if (released) return;
      released = true;
      for (const filePath of normalized) {
        if (mutationTokens.get(filePath) === token) mutationTokens.delete(filePath);
      }
      notifyMutationWaiters();
    },
  };
}
