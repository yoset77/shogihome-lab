import fs from "node:fs";
import path from "node:path";
import { normalizePath } from "@/common/helpers/path";
import {
  getServerFileKind,
  isReservedServerEntryName,
  isValidServerEntryName,
  type ServerFileKind,
} from "@/common/file/upload";
import type {
  ServerDirectoryDeleteResult,
  ServerFileDeleteResult,
  ServerFileRenameResult,
  ServerManagedFileEntry,
  ServerManagedFileList,
} from "@/common/file/manage";
import { t } from "@/common/i18n";
import { dataDir } from "@/server/config";
import { HttpError, isMissingFile } from "@/server/errors";
import {
  clearKifuListCache,
  resolveKifuDirectory,
  resolveWritableKifuPath,
} from "@/server/helpers/kifu";
import { acquireFileLocks } from "@/server/file/lock";
import { canonicalForComparison, normalizePathCase } from "@/server/file/path";
import { tryAcquireBookPathMutation } from "@/server/book/path_claims";

const SERVER_INTERNAL_FILE_NAMES = ["analysis.db", "kifu_index.db"];
const FILE_STAT_CONCURRENCY = 32;

export const getServerInternalFilePaths = (root = dataDir): string[] =>
  SERVER_INTERNAL_FILE_NAMES.map((name) => path.join(root, name));

export const isServerInternalFilePath = (
  filePath: string,
  internalPaths: readonly string[] = getServerInternalFilePaths(),
): boolean => {
  const target = canonicalForComparison(filePath);
  return internalPaths.some((internalPath) => canonicalForComparison(internalPath) === target);
};

export const getFileVersion = (stat: fs.Stats): string =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

const hasSameIdentity = (a: fs.Stats, b: fs.Stats): boolean => a.dev === b.dev && a.ino === b.ino;

type ManagedFile = {
  fullPath: string;
  relativePath: string;
  kind: ServerFileKind;
  stat: fs.Stats;
};

const resolveExistingManagedFile = (
  baseDir: string,
  relPath: string,
  internalPaths: readonly string[],
): ManagedFile => {
  const kind = getServerFileKind(relPath);
  if (!kind) throw new HttpError(403, t.serverInvalidDestination);
  const fullPath = resolveWritableKifuPath(baseDir, kind, relPath);
  if (!fullPath) throw new HttpError(403, t.serverInvalidDestination);
  if (isServerInternalFilePath(fullPath, internalPaths)) {
    throw new HttpError(403, t.serverInvalidDestination);
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(fullPath);
  } catch (error) {
    if (isMissingFile(error)) throw new HttpError(404, t.serverFileNotFound);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new HttpError(403, t.serverInvalidDestination);
  }
  return {
    fullPath,
    relativePath: normalizePath(path.relative(baseDir, fullPath)),
    kind,
    stat,
  };
};

export async function listManagedFiles(
  baseDir: string,
  dir = "",
  internalPaths: readonly string[] = getServerInternalFilePaths(),
): Promise<ServerManagedFileList> {
  const normalizedDir = dir ? normalizePath(dir) : "";
  if (normalizedDir && normalizedDir.split("/").some((part) => !isValidServerEntryName(part))) {
    throw new HttpError(404, t.directoryNotFound(dir));
  }
  const fullDir = resolveKifuDirectory(baseDir, normalizedDir);
  if (!fullDir) throw new HttpError(404, t.directoryNotFound(dir));

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(fullDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingFile(error)) throw new HttpError(404, t.directoryNotFound(dir));
    throw error;
  }

  const canonicalInternalPaths = new Set(internalPaths.map(canonicalForComparison));
  const canonicalFullDir = canonicalForComparison(fullDir);
  const directories: ServerManagedFileList["directories"] = [];
  const fileCandidates: Array<{
    name: string;
    fullPath: string;
    kind: ServerFileKind;
  }> = [];
  for (const entry of entries) {
    if (!isValidServerEntryName(entry.name) || entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(fullDir, entry.name);
    if (entry.isDirectory()) {
      directories.push({
        name: entry.name,
        path: normalizePath(path.relative(baseDir, fullPath)),
      });
      continue;
    }
    if (!entry.isFile()) continue;
    const kind = getServerFileKind(entry.name);
    if (
      !kind ||
      canonicalInternalPaths.has(path.join(canonicalFullDir, normalizePathCase(entry.name)))
    ) {
      continue;
    }
    fileCandidates.push({ name: entry.name, fullPath, kind });
  }

  const files: ServerManagedFileEntry[] = [];
  for (let offset = 0; offset < fileCandidates.length; offset += FILE_STAT_CONCURRENCY) {
    const candidates = fileCandidates.slice(offset, offset + FILE_STAT_CONCURRENCY);
    const results = await Promise.all(
      candidates.map(async (candidate): Promise<ServerManagedFileEntry | undefined> => {
        try {
          const stat = await fs.promises.lstat(candidate.fullPath);
          if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
          return {
            name: candidate.name,
            path: normalizePath(path.relative(baseDir, candidate.fullPath)),
            kind: candidate.kind,
            version: getFileVersion(stat),
          };
        } catch (error) {
          if (!isMissingFile(error)) throw error;
          return undefined;
        }
      }),
    );
    for (const result of results) {
      if (result) files.push(result);
    }
  }
  directories.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  return {
    path: normalizedDir,
    directories,
    files,
  };
}

function acquireMutationOrThrow(fullPaths: readonly string[]): () => void {
  const mutation = tryAcquireBookPathMutation(fullPaths);
  if (mutation.ok) return mutation.release;
  if (mutation.reason === "book-in-use") {
    throw new HttpError(409, t.serverBookInUse);
  }
  throw new HttpError(409, t.serverFileLockConflict);
}

const mapWriteError = (error: unknown): unknown => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return new HttpError(404, t.serverFileNotFound);
  if (code === "EEXIST") return new HttpError(409, t.serverFileExists);
  if (code === "ELOCKED" || code === "EBUSY") {
    return new HttpError(409, t.serverFileLockConflict);
  }
  if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
    return new HttpError(409, t.serverFileInUse);
  }
  return error;
};

const rollbackPublishedLink = async (
  sourcePath: string,
  destinationPath: string,
  original: fs.Stats,
): Promise<boolean> => {
  try {
    const [sourceStat, destinationStat] = await Promise.all([
      fs.promises.lstat(sourcePath),
      fs.promises.lstat(destinationPath),
    ]);
    if (
      !sourceStat.isFile() ||
      !destinationStat.isFile() ||
      sourceStat.isSymbolicLink() ||
      destinationStat.isSymbolicLink() ||
      !hasSameIdentity(sourceStat, destinationStat) ||
      !hasSameIdentity(sourceStat, original)
    ) {
      return false;
    }
    await fs.promises.unlink(destinationPath);
    return true;
  } catch {
    return false;
  }
};

const resolveRenameDestination = (
  baseDir: string,
  source: ManagedFile,
  name: string,
  internalPaths: readonly string[],
): { fullPath: string; relativePath: string } => {
  if (isReservedServerEntryName(name)) {
    throw new HttpError(403, t.serverInvalidDestination);
  }
  if (!isValidServerEntryName(name)) {
    throw new HttpError(400, t.invalidServerEntryName(name));
  }
  const sourceName = path.basename(source.fullPath);
  if (name === sourceName || name.toLowerCase() === sourceName.toLowerCase()) {
    throw new HttpError(400, t.serverFileRenameUnchanged);
  }
  const sourceExtension = path.extname(sourceName).toLowerCase();
  const destinationExtension = path.extname(name).toLowerCase();
  if (!destinationExtension || destinationExtension !== sourceExtension) {
    throw new HttpError(400, t.serverInvalidDestination);
  }
  const destinationRelative = normalizePath(
    path.posix.join(path.posix.dirname(source.relativePath), name),
  );
  const destination = resolveWritableKifuPath(
    baseDir,
    source.kind,
    destinationRelative,
    sourceExtension,
  );
  if (!destination || path.dirname(destination) !== path.dirname(source.fullPath)) {
    throw new HttpError(403, t.serverInvalidDestination);
  }
  if (isServerInternalFilePath(destination, internalPaths)) {
    throw new HttpError(403, t.serverInvalidDestination);
  }
  return { fullPath: destination, relativePath: destinationRelative };
};

const assertDestinationMissing = (destinationPath: string): void => {
  try {
    fs.lstatSync(destinationPath);
    throw new HttpError(409, t.serverFileExists);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (!isMissingFile(error)) throw error;
  }
};

export async function renameManagedFile(
  baseDir: string,
  relPath: string,
  name: string,
  version: string,
  internalPaths: readonly string[] = getServerInternalFilePaths(),
): Promise<ServerFileRenameResult> {
  if (!version) throw new HttpError(400, t.serverFileChanged);
  const initialSource = resolveExistingManagedFile(baseDir, relPath, internalPaths);
  if (getFileVersion(initialSource.stat) !== version) {
    throw new HttpError(409, t.serverFileChanged);
  }
  const initialDestination = resolveRenameDestination(baseDir, initialSource, name, internalPaths);
  assertDestinationMissing(initialDestination.fullPath);

  const releaseMutation = acquireMutationOrThrow([
    initialSource.fullPath,
    initialDestination.fullPath,
  ]);
  let releaseLocks: (() => Promise<void>) | undefined;
  let linked = false;
  try {
    try {
      releaseLocks = await acquireFileLocks([initialSource.fullPath, initialDestination.fullPath]);
    } catch (error) {
      throw mapWriteError(error);
    }

    const source = resolveExistingManagedFile(baseDir, relPath, internalPaths);
    if (
      source.fullPath !== initialSource.fullPath ||
      source.kind !== initialSource.kind ||
      getFileVersion(source.stat) !== version
    ) {
      throw new HttpError(409, t.serverFileChanged);
    }
    const destination = resolveRenameDestination(baseDir, source, name, internalPaths);
    if (destination.fullPath !== initialDestination.fullPath) {
      throw new HttpError(409, t.serverFileChanged);
    }
    assertDestinationMissing(destination.fullPath);

    try {
      await fs.promises.link(source.fullPath, destination.fullPath);
      linked = true;
      clearKifuListCache();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new HttpError(409, t.serverFileExists);
      }
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        throw new HttpError(409, t.serverFileInUse);
      }
      if (
        ["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      ) {
        throw new HttpError(501, t.serverFileRenameUnsupported);
      }
      throw mapWriteError(error);
    }

    try {
      await fs.promises.unlink(source.fullPath);
    } catch (error) {
      const rolledBack = await rollbackPublishedLink(
        source.fullPath,
        destination.fullPath,
        source.stat,
      );
      clearKifuListCache();
      if (!rolledBack) {
        throw new HttpError(500, t.serverFileRenameIncomplete);
      }
      throw mapWriteError(error);
    }
    clearKifuListCache();

    return {
      path: destination.relativePath,
      name,
      kind: source.kind,
    };
  } finally {
    try {
      await releaseLocks?.();
    } catch (error) {
      console.error("renameManagedFile: failed to release file locks", error);
    }
    releaseMutation();
    if (linked) clearKifuListCache();
  }
}

const mapDirectoryDeleteError = (error: unknown, relPath: string): unknown => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new HttpError(404, t.directoryNotFound(relPath));
  }
  if (code === "ENOTEMPTY" || code === "EEXIST") {
    return new HttpError(409, t.serverDirectoryNotEmpty);
  }
  if (
    code === "EBUSY" ||
    code === "ELOCKED" ||
    (process.platform === "win32" && (code === "EPERM" || code === "EACCES"))
  ) {
    return new HttpError(409, t.serverFileLockConflict);
  }
  return error;
};

export async function deleteManagedDirectory(
  baseDir: string,
  relPath: string,
): Promise<ServerDirectoryDeleteResult> {
  const normalizedPath = normalizePath(relPath);
  if (!normalizedPath || normalizedPath.split("/").some((part) => !isValidServerEntryName(part))) {
    throw new HttpError(403, t.serverInvalidDestination);
  }
  const fullPath = resolveKifuDirectory(baseDir, normalizedPath);
  if (!fullPath) {
    throw new HttpError(404, t.directoryNotFound(relPath));
  }
  try {
    await fs.promises.rmdir(fullPath);
    clearKifuListCache();
  } catch (error) {
    throw mapDirectoryDeleteError(error, relPath);
  }
  return { path: normalizePath(path.relative(baseDir, fullPath)) };
}

export async function deleteManagedFile(
  baseDir: string,
  relPath: string,
  version: string,
  internalPaths: readonly string[] = getServerInternalFilePaths(),
): Promise<ServerFileDeleteResult> {
  if (!version) throw new HttpError(400, t.serverFileChanged);
  const initialSource = resolveExistingManagedFile(baseDir, relPath, internalPaths);
  if (getFileVersion(initialSource.stat) !== version) {
    throw new HttpError(409, t.serverFileChanged);
  }

  const releaseMutation = acquireMutationOrThrow([initialSource.fullPath]);
  let releaseLocks: (() => Promise<void>) | undefined;
  try {
    try {
      releaseLocks = await acquireFileLocks([initialSource.fullPath]);
    } catch (error) {
      throw mapWriteError(error);
    }
    const source = resolveExistingManagedFile(baseDir, relPath, internalPaths);
    if (
      source.fullPath !== initialSource.fullPath ||
      source.kind !== initialSource.kind ||
      getFileVersion(source.stat) !== version
    ) {
      throw new HttpError(409, t.serverFileChanged);
    }
    try {
      await fs.promises.unlink(source.fullPath);
      clearKifuListCache();
    } catch (error) {
      throw mapWriteError(error);
    }
    return {
      path: source.relativePath,
      kind: source.kind,
    };
  } finally {
    try {
      await releaseLocks?.();
    } catch (error) {
      console.error("deleteManagedFile: failed to release file locks", error);
    }
    releaseMutation();
  }
}
