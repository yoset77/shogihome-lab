import fs from "fs";
import path from "path";
import { watch, FSWatcher } from "chokidar";
import { normalizePath } from "@/common/helpers/path";
import {
  BOOK_UPLOAD_EXTENSIONS,
  getServerFileKind,
  isReservedServerEntryName,
  isValidServerEntryName,
  KIFU_UPLOAD_EXTENSIONS,
  POSITION_UPLOAD_EXTENSIONS,
  type ServerFileKind,
} from "@/common/file/upload";

export const SUPPORTED_EXTENSIONS = KIFU_UPLOAD_EXTENSIONS;
export const BOOK_EXTENSIONS = BOOK_UPLOAD_EXTENSIONS;
export const POSITION_EXTENSIONS = POSITION_UPLOAD_EXTENSIONS;
const MAX_DEPTH = 10;
const MAX_FILES = 100000;
const POLLING_INTERVAL_MS = 3000;

export { getServerFileKind, type ServerFileKind };

let cachedKifuList: string[] | null = null;

const isWithinBaseDirectory = (baseDir: string, targetPath: string): boolean => {
  const relative = path.relative(baseDir, targetPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

const findNearestExistingPath = (targetPath: string): string | null => {
  let currentPath = targetPath;
  while (!fs.existsSync(currentPath)) {
    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      return null;
    }
    currentPath = parentPath;
  }
  return currentPath;
};

/**
 * Clears the in-memory kifu list cache.
 */
export const clearKifuListCache = (): void => {
  cachedKifuList = null;
};

/**
 * Recursively lists files under the base directory.
 * @param baseDir Absolute path to the base directory.
 * @param extensions Allowed extensions.
 * @returns Relative paths of files.
 */
const getFileList = async (baseDir: string, extensions: string[]): Promise<string[]> => {
  const result: string[] = [];

  const walk = async (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || result.length >= MAX_FILES) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) {
      console.error(`failed to read directory: ${dir}`, e);
      return;
    }

    for (const entry of entries) {
      if (result.length >= MAX_FILES) {
        break;
      }

      if (entry.isSymbolicLink() || isReservedServerEntryName(entry.name)) {
        continue;
      }

      const res = path.resolve(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(res, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (extensions.includes(ext)) {
          result.push(normalizePath(path.relative(baseDir, res)));
        }
      }
    }
  };

  if (!fs.existsSync(baseDir)) {
    return [];
  }

  await walk(baseDir, 0);
  return result;
};

/**
 * Recursively lists kifu files under the base directory.
 * @param baseDir Absolute path to the base directory.
 * @returns Relative paths of kifu files.
 */
export const getKifuList = async (baseDir: string): Promise<string[]> => {
  if (cachedKifuList !== null) {
    return cachedKifuList;
  }
  cachedKifuList = await getFileList(baseDir, SUPPORTED_EXTENSIONS);
  return cachedKifuList;
};

/**
 * Recursively lists book files under the base directory.
 * @param baseDir Absolute path to the base directory.
 * @returns Relative paths of book files.
 */
export const getBookList = async (baseDir: string): Promise<string[]> => {
  return await getFileList(baseDir, BOOK_EXTENSIONS);
};

/**
 * Recursively lists position files under the base directory.
 * @param baseDir Absolute path to the base directory.
 * @returns Relative paths of position files.
 */
export const getPositionList = async (baseDir: string): Promise<string[]> => {
  return await getFileList(baseDir, POSITION_EXTENSIONS);
};

export interface KifuDirectoryEntry {
  name: string;
  path: string;
}

export type KifuFileEvent = "add" | "change" | "unlink" | "unlinkDir";

/**
 * Returns the on-disk relative path with its canonical directory and file name
 * casing. Uses native realpath so case-insensitive filesystems report the case
 * that the file listing and management APIs use.
 */
export const getCanonicalRelativePath = (baseDir: string, fullPath: string): string | null => {
  try {
    const realBaseDir = fs.realpathSync.native(baseDir);
    const realFullPath = fs.realpathSync.native(fullPath);
    if (!isWithinBaseDirectory(realBaseDir, realFullPath)) return null;
    return normalizePath(path.relative(realBaseDir, realFullPath));
  } catch {
    return null;
  }
};

export const resolveKifuDirectory = (baseDir: string, relPath: string): string | null => {
  const segments = relPath ? normalizePath(relPath).split("/") : [];
  if (
    segments.some(
      (segment) =>
        !segment || segment === "." || segment === ".." || isReservedServerEntryName(segment),
    )
  ) {
    return null;
  }
  if (segments.length > MAX_DEPTH) {
    return null;
  }

  const normalizedBaseDir = path.resolve(baseDir);
  const fullPath = path.resolve(normalizedBaseDir, relPath);
  if (!isWithinBaseDirectory(normalizedBaseDir, fullPath)) {
    return null;
  }

  try {
    if (!fs.statSync(fullPath).isDirectory()) {
      return null;
    }
    let currentPath = normalizedBaseDir;
    for (const segment of segments) {
      currentPath = path.join(currentPath, segment);
      if (fs.lstatSync(currentPath).isSymbolicLink()) {
        return null;
      }
    }
    const realBaseDir = fs.realpathSync(normalizedBaseDir);
    const realFullPath = fs.realpathSync(fullPath);
    return isWithinBaseDirectory(realBaseDir, realFullPath) ? fullPath : null;
  } catch {
    return null;
  }
};

export const getKifuDirectoryList = async (
  baseDir: string,
  relPath: string,
): Promise<KifuDirectoryEntry[] | null> => {
  const fullPath = resolveKifuDirectory(baseDir, relPath);
  if (!fullPath) return null;

  const entries = await fs.promises.readdir(fullPath, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        !entry.name.startsWith(".") &&
        !isReservedServerEntryName(entry.name),
    )
    .map((entry) => ({
      name: entry.name,
      path: normalizePath(path.join(relPath, entry.name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

export const resolveNewKifuDirectory = (
  baseDir: string,
  parentDirectory: string,
  name: string,
): string | null => {
  if (!isValidServerEntryName(name)) return null;
  const parent = resolveKifuDirectory(baseDir, parentDirectory);
  if (!parent || normalizePath(parentDirectory).split("/").filter(Boolean).length >= MAX_DEPTH) {
    return null;
  }
  return path.join(parent, name);
};

/**
 * Sets up a file system watcher to invalidate the cache when files change.
 * @param baseDir Absolute path to the base directory.
 * @param usePolling Whether to use polling instead of native events.
 * @returns The watcher instance or null if failed to start.
 */
export const setupKifuWatcher = (
  baseDir: string,
  usePolling = false,
  onEvent?: (event: KifuFileEvent, relPath: string) => void,
): FSWatcher | null => {
  if (!fs.existsSync(baseDir)) {
    return null;
  }
  try {
    // Follow only the configured root, never symlinks below it.
    const watchRoot = fs.realpathSync(baseDir);
    const watcher = watch(watchRoot, {
      // The dotfile and reserved name checks apply to paths under the watch
      // root only, so a root whose real path contains hidden segments
      // (e.g., a symlink target under ~/.local) is still watched.
      ignored: (p) => {
        const normalized = normalizePath(p);
        if (normalized === normalizePath(watchRoot)) return false;
        const rel = normalizePath(path.relative(watchRoot, p));
        // Only the segments under the watch root are checked, so a root whose
        // real path contains hidden segments (e.g., a symlink target under
        // ~/.local) is still watched.
        if (!rel || rel === ".." || rel.startsWith("../")) return false;
        const segments = rel.split("/");
        return segments.some(
          (segment) => segment.startsWith(".") || isReservedServerEntryName(segment),
        );
      },
      followSymlinks: false,
      persistent: true,
      ignoreInitial: true,
      backend: usePolling ? "polling" : "auto",
      pollingInterval: POLLING_INTERVAL_MS,
      pollingBinaryInterval: POLLING_INTERVAL_MS,
      awaitWriteFinish: {
        stabilityThreshold: 1000,
        pollInterval: 100,
      },
    });

    watcher.on("all", (event, filePath) => {
      const ext = path.extname(filePath).toLowerCase();
      const isKifu = SUPPORTED_EXTENSIONS.includes(ext);
      if (
        isKifu ||
        BOOK_EXTENSIONS.includes(ext) ||
        POSITION_EXTENSIONS.includes(ext) ||
        event === "addDir" ||
        event === "unlinkDir"
      ) {
        clearKifuListCache();
      }
      if (onEvent && isKifu && (event === "add" || event === "change" || event === "unlink")) {
        onEvent(event, normalizePath(path.relative(watchRoot, filePath)));
      } else if (onEvent && event === "unlinkDir") {
        onEvent(event, normalizePath(path.relative(watchRoot, filePath)));
      }
    });

    console.log(
      `Started watching kifu directory with chokidar (polling: ${usePolling}): ${baseDir}`,
    );
    return watcher;
  } catch (e) {
    console.warn("Failed to start kifu directory watcher:", e);
    return null;
  }
};

/**
 * Resolves a relative path to an absolute path and verifies it's within the base directory.
 * @param baseDir Absolute path to the base directory.
 * @param relPath Relative path to resolve.
 * @returns Absolute path or null if invalid or outside base directory.
 */
export const resolveKifuPath = (baseDir: string, relPath: string): string | null => {
  if (!relPath || typeof relPath !== "string") {
    return null;
  }

  // Security: Do not allow traversal or access to the atomic writer's lock directories.
  const segments = normalizePath(relPath).split("/");
  if (segments.some((segment) => segment === ".." || isReservedServerEntryName(segment))) {
    return null;
  }

  // Security: Limit directory depth.
  if (segments.filter(Boolean).length > 11) {
    return null;
  }

  // Security: Basic check for extension.
  const isSupportedExt = getServerFileKind(relPath) !== null;

  // Normalize and resolve the path.
  const fullPath = path.resolve(baseDir, relPath);

  // Security: Use path.sep suffix to prevent prefix-collision attack.
  // e.g. baseDir="/data/kifu" must not match "/data/kifu-evil/..."
  const normalizedBaseDir = path.resolve(baseDir);
  const baseDirWithSep = normalizedBaseDir.endsWith(path.sep)
    ? normalizedBaseDir
    : normalizedBaseDir + path.sep;

  if (!fullPath.startsWith(baseDirWithSep)) {
    return null;
  }

  // Security: Check if it's a supported extension OR it's an existing directory.
  // We allow non-existent paths only if they have a supported extension (for file creation).
  // For paths without a supported extension, we only allow them if they are existing directories.
  if (!isSupportedExt && !(fs.existsSync(fullPath) && fs.lstatSync(fullPath).isDirectory())) {
    return null;
  }

  try {
    const realBaseDir = fs.realpathSync(normalizedBaseDir);
    const existingPath = findNearestExistingPath(fullPath);
    if (!existingPath) {
      return null;
    }
    const realExistingPath = fs.realpathSync(existingPath);
    if (!isWithinBaseDirectory(realBaseDir, realExistingPath)) {
      return null;
    }
    // Internal symlink aliases must not expose the lock namespace either.
    if (
      normalizePath(path.relative(realBaseDir, realExistingPath))
        .split("/")
        .some(isReservedServerEntryName)
    ) {
      return null;
    }
  } catch {
    return null;
  }

  return fullPath;
};

export const statIndexableKifuFile = (
  baseDir: string,
  relPath: string,
): { fullPath: string; stat: fs.Stats } | null => {
  if (typeof relPath !== "string" || getServerFileKind(relPath) !== "kifu") return null;
  const parentRel = normalizePath(path.dirname(relPath));
  const parent = resolveKifuDirectory(baseDir, parentRel === "." ? "" : parentRel);
  if (!parent) return null;
  const fullPath = resolveKifuPath(baseDir, relPath);
  if (!fullPath || path.dirname(fullPath) !== parent) return null;
  try {
    const stat = fs.lstatSync(fullPath);
    return stat.isFile() && !stat.isSymbolicLink() ? { fullPath, stat } : null;
  } catch {
    return null;
  }
};

export const resolveIndexableKifuPath = (baseDir: string, relPath: string): string | null =>
  statIndexableKifuFile(baseDir, relPath)?.fullPath ?? null;

export const resolveWritableKifuPath = (
  baseDir: string,
  kind: ServerFileKind,
  relPath: string,
  extension?: string,
): string | null => {
  if (
    typeof relPath !== "string" ||
    getServerFileKind(relPath) !== kind ||
    (extension && path.extname(relPath).toLowerCase() !== extension)
  )
    return null;
  const segments = normalizePath(relPath).split("/");
  if (segments.some((segment) => !isValidServerEntryName(segment))) return null;
  const parentRel = segments.slice(0, -1).join("/");
  const parent = resolveKifuDirectory(baseDir, parentRel);
  if (!parent) return null;
  const target = resolveKifuPath(baseDir, relPath);
  if (!target || path.dirname(target) !== parent) return null;
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  return target;
};
