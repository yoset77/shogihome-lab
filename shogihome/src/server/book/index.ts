import fs, { ReadStream } from "node:fs";
import path from "node:path";
import {
  type BookFilterCapabilities,
  BookImportSummary,
  BookLoadingOptions,
  BookMove as CommonBookMove,
  type BookMoveUpdate,
} from "@/common/book";
import { getAppLogger } from "@/node/log";
import { Book, BookEntry, BookFormat, BookMove, mergeBookEntries, type SbkBook } from "./types.js";
import {
  loadYaneuraOuBook,
  mergeYaneuraOuBook,
  searchYaneuraOuBookMovesOnTheFly,
  storeYaneuraOuBook,
  validateBookPositionOrdering,
} from "./yaneuraou.js";
import { BookImportSettings, PlayerCriteria, SourceType } from "@/common/settings/book";
import { parseComment } from "@/common/record/comment";
import {
  detectRecordFileFormatByPath,
  importRecordFromBuffer,
  RecordFileFormat,
} from "@/common/file/record";
import { TextDecodingRule } from "@/common/settings/app";
import { loadAppSettings } from "@/server/settings";
import {
  Color,
  getBlackPlayerName,
  getWhitePlayerName,
  ImmutableNode,
  Move,
  Record,
  reverseColor,
  SpecialMoveType,
} from "tsshogi";
import { t } from "@/common/i18n/index";
import { hash as aperyHash } from "./apery_zobrist.js";
import {
  loadAperyBook,
  mergeAperyBook,
  searchAperyBookMovesOnTheFly,
  storeAperyBook,
} from "./apery.js";
import { requiresClosedRenameTarget, writeStreamAtomic } from "@/server/file/atomic_stream";
import { canonicalForComparison } from "@/server/file/path";
import { HttpError } from "@/server/errors";
import { isReservedServerEntryName } from "@/common/file/upload";
import { claimBookPaths, type BookPathClaim } from "./path_claims.js";
import {
  loadSbkBookInMemory,
  loadSbkBookOnTheFly,
  MAX_SBK_BOOK_SIZE_BYTES,
  SbkMemoryLimitError,
  searchSbkBookEntryOnTheFly,
  storeSbkBook,
} from "./sbk.js";
import {
  loadYbbBook,
  mergeYbbBook,
  openYbbBookOnTheFly,
  searchYbbBookMovesOnTheFly,
  storeYbbBook,
  YbbExpansionLimitError,
  ybbHasDepth,
} from "./ybb.js";
import { BOOK_IMPORT_LIMITS } from "./import_limits.js";

const BOOK_UPDATE_YIELD_INTERVAL = 100;
const BOOK_IMPORT_YIELD_INTERVAL = 100;

type BookHandle = InMemoryBook | OnTheFlyBook;

type InMemoryBook = Book & {
  type: "in-memory";
  targetClaim?: BookPathClaim;
  saved: boolean;
  busy: boolean;
};

type BookFileRecovery = {
  path: string;
  original: fs.BigIntStats;
  validateDestination?: () => boolean;
  pending?: Promise<fs.promises.FileHandle>;
};

type OnTheFlyBook = Book & {
  type: "on-the-fly";
  targetClaim: BookPathClaim;
  readClaim: BookPathClaim;
  file?: fs.promises.FileHandle;
  recovery?: BookFileRecovery;
  size: number;
  saved: boolean;
  busy: boolean;
};

function isPathInsideDirectory(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function resolveExistingPathInsideRoot(
  rootDirectory: string,
  targetPath: string,
): Promise<string> {
  const rootPath = path.resolve(rootDirectory);
  const resolvedTarget = path.resolve(targetPath);
  if (!isPathInsideDirectory(rootPath, resolvedTarget)) {
    throw new Error("Forbidden path: " + resolvedTarget);
  }
  // codeql[js/path-injection]
  const stat = await fs.promises.lstat(resolvedTarget);
  if (stat.isSymbolicLink()) {
    throw new Error("Forbidden path: " + resolvedTarget);
  }
  return resolvedTarget;
}

async function listFilesInsideRoot(
  rootDirectory: string,
  dir: string,
  deadline: number,
): Promise<string[]> {
  const rootPath = path.resolve(rootDirectory);
  const dirPath = await resolveExistingPathInsideRoot(rootPath, dir);
  const files: string[] = [];
  let scanned = 0;

  async function visit(currentDir: string, depth = 0): Promise<void> {
    if (depth > BOOK_IMPORT_LIMITS.maxDepth || Date.now() > deadline) {
      throw new HttpError(413, t.serverBookImportLimit);
    }
    // codeql[js/path-injection]
    const directory = await fs.promises.opendir(currentDir);
    for await (const entry of directory) {
      if (++scanned % BOOK_IMPORT_YIELD_INTERVAL === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (scanned > BOOK_IMPORT_LIMITS.maxScannedEntries || Date.now() > deadline) {
        throw new HttpError(413, t.serverBookImportLimit);
      }
      if (isReservedServerEntryName(entry.name) || entry.name.startsWith(".")) continue;
      const entryPath = path.join(currentDir, entry.name);
      // codeql[js/path-injection]
      const stat = await fs.promises.lstat(entryPath);
      if (stat.isSymbolicLink()) {
        continue;
      }
      const resolvedEntryPath = path.resolve(entryPath);
      if (!isPathInsideDirectory(rootPath, resolvedEntryPath)) {
        continue;
      }
      if (stat.isFile() && detectRecordFileFormatByPath(resolvedEntryPath)) {
        files.push(resolvedEntryPath);
        if (files.length > BOOK_IMPORT_LIMITS.maxFiles) {
          throw new HttpError(413, t.serverBookImportLimit);
        }
      } else if (stat.isDirectory()) {
        await visit(resolvedEntryPath, depth + 1);
      }
    }
  }

  await visit(dirPath);
  return files;
}

// A failed Windows replacement can leave the source temporarily inaccessible.
// Never apply the session's edits to a different file at the same path.
async function reopenBookFile(book: OnTheFlyBook, recovery: BookFileRecovery) {
  const { path, original, validateDestination } = recovery;
  if (validateDestination && !validateDestination()) {
    throw new HttpError(403, t.serverInvalidDestination);
  }
  const file = await fs.promises.open(path, "r");
  try {
    const stat = await file.stat({ bigint: true });
    if (
      book.recovery !== recovery ||
      stat.dev !== original.dev ||
      stat.ino !== original.ino ||
      stat.size !== original.size ||
      stat.mtimeNs !== original.mtimeNs
    ) {
      throw new Error("Book source changed while reopening");
    }
    book.file = file;
    book.recovery = undefined;
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

function recoverBookFile(book: OnTheFlyBook): Promise<fs.promises.FileHandle> {
  const recovery = book.recovery;
  if (!recovery) throw new HttpError(409, t.processingPleaseWait);
  // Parallel lookups share one attempt. A later operation can retry a failed open.
  recovery.pending ??= reopenBookFile(book, recovery)
    .catch((error) => {
      getAppLogger().warn("Failed to reopen book source: %s", error);
      throw new HttpError(503, t.serverBookSourceUnavailable);
    })
    .finally(() => {
      recovery.pending = undefined;
    });
  return recovery.pending;
}

// マージ済みのエントリーを取得する。
async function retrieveMergedEntry(book: BookHandle, sfen: string): Promise<BookEntry | undefined> {
  switch (book.format) {
    case "yane2016": {
      const entry = book.entries.get(sfen);
      if (book.type === "in-memory" || entry?.type === "normal") {
        return entry;
      }
      const file = book.file ?? (await recoverBookFile(book));
      const base = await searchYaneuraOuBookMovesOnTheFly(sfen, file, book.size);
      return mergeBookEntries(base, entry);
    }
    case "apery": {
      const entry = book.entries.get(aperyHash(sfen));
      if (book.type === "in-memory" || entry?.type === "normal") {
        return entry;
      }
      const file = book.file ?? (await recoverBookFile(book));
      const base = await searchAperyBookMovesOnTheFly(sfen, file, book.size);
      return mergeBookEntries(base, entry);
    }
    case "sbk": {
      const entry = book.entries.get(sfen);
      if (book.type === "in-memory" || entry?.type === "normal") {
        return entry;
      }
      if (!book.rawData || !book.sbkIndex) {
        return entry;
      }
      return mergeBookEntries(
        await searchSbkBookEntryOnTheFly(sfen, book.rawData, book.sbkIndex),
        entry,
      );
    }
    case "ybb": {
      const entry = book.entries.get(sfen);
      if (book.type === "in-memory" || entry?.type === "normal") {
        return entry;
      }
      const base = await searchYbbBookMovesOnTheFly(
        sfen,
        book.file ?? (await recoverBookFile(book)),
        book.size,
        book.recordCount!,
        book.flags!,
      );
      return mergeBookEntries(base, entry);
    }
  }
}

function storeEntry(book: BookHandle, sfen: string, entry: BookEntry): void {
  switch (book.format) {
    case "yane2016":
    case "sbk":
    case "ybb":
      book.entries.set(sfen, entry);
      break;
    case "apery":
      book.entries.set(aperyHash(sfen), entry);
      break;
  }
  book.saved = false;
}

function emptyBook(format: BookFormat = "yane2016", targetClaim?: BookPathClaim): InMemoryBook {
  const common = {
    targetClaim,
    saved: true,
    busy: false,
  };
  if (format === "apery") {
    return {
      type: "in-memory",
      format: "apery",
      entries: new Map<bigint, BookEntry>(),
      ...common,
    };
  }
  if (format === "sbk") {
    return {
      type: "in-memory",
      format: "sbk",
      entries: new Map<string, BookEntry>(),
      ...common,
    };
  }
  if (format === "ybb") {
    return {
      type: "in-memory",
      format: "ybb",
      entries: new Map<string, BookEntry>(),
      ...common,
    };
  }
  return {
    type: "in-memory",
    format: "yane2016",
    entries: new Map<string, BookEntry>(),
    ...common,
  };
}

const bookFiles = new Map<number, BookHandle>();
let nextBookSession = 100;

// Keep prepared SBK candidates exclusive until publication so other sessions
// cannot allocate against the same budget while file I/O is in flight.
let sbkBuildTail = Promise.resolve();
function runSbkBuild<T>(operation: () => Promise<T>): Promise<T> {
  const result = sbkBuildTail.then(operation);
  sbkBuildTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function retainedSbkOnTheFlyBytes(): number {
  let bytes = 0;
  for (const book of bookFiles.values()) {
    if (book.type === "on-the-fly" && book.format === "sbk" && book.rawData && book.sbkIndex) {
      bytes +=
        book.rawData.byteLength +
        book.sbkIndex.table.byteLength +
        2 * ((book.sbkAuthor?.length ?? 0) + (book.sbkDescription?.length ?? 0));
    }
  }
  return bytes;
}

export function allocateBookSessionId(): number {
  return nextBookSession++;
}

function getBook(session: number): BookHandle {
  const book = bookFiles.get(session);
  if (!book) {
    throw new Error("Book session not found: " + session);
  }
  return book;
}

export function isBookUnsaved(session: number): boolean {
  const book = getBook(session);
  return !book.saved;
}

export function isBookOnTheFly(session: number): boolean {
  const book = getBook(session);
  return book.type === "on-the-fly";
}

export function getBookFormat(session: number): BookFormat {
  const book = getBook(session);
  return book.format;
}

function getFormatByPath(path: string): BookFormat {
  const lowerPath = path.toLowerCase();
  if (lowerPath.endsWith(".db")) {
    return "yane2016";
  }
  if (lowerPath.endsWith(".sbk")) {
    return "sbk";
  }
  if (lowerPath.endsWith(".ybb")) {
    return "ybb";
  }
  return "apery";
}

function bookFilterCapabilities(format: BookFormat, flags = 0n): BookFilterCapabilities {
  return {
    score: format !== "sbk",
    depth: format === "yane2016" || (format === "ybb" && ybbHasDepth(flags)),
  };
}

export function getBookFilterCapabilities(session: number): BookFilterCapabilities {
  const book = getBook(session);
  return bookFilterCapabilities(book.format, book.format === "ybb" ? book.flags : undefined);
}

export async function readBookFilterCapabilities(path: string): Promise<BookFilterCapabilities> {
  const claim = await claimBookPaths([path]);
  try {
    if (!(await fs.promises.lstat(path)).isFile()) {
      throw new HttpError(404, t.serverFileNotFound);
    }
    const format = getFormatByPath(path);
    if (format !== "ybb") return bookFilterCapabilities(format);

    const book = await openYbbBookOnTheFly(path);
    try {
      return bookFilterCapabilities(format, book.flags);
    } finally {
      await book.file.close();
    }
  } finally {
    claim.release();
  }
}

function closeWriteStream(stream: fs.WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once("error", reject);
    stream.end(() => {
      stream.off("error", reject);
      resolve();
    });
  });
}

// Build a new on-the-fly book without touching any existing session state.
// When rebuilding from a temporary file, the claim belongs to the final path.
async function buildOnTheFlyBook(
  format: BookFormat,
  readPath: string,
  claim: BookPathClaim,
): Promise<OnTheFlyBook> {
  const common = {
    type: "on-the-fly" as const,
    targetClaim: claim,
    readClaim: claim,
    saved: true,
    busy: false,
  };
  if (format === "sbk") {
    let book: SbkBook;
    try {
      book = await loadSbkBookOnTheFly(
        readPath,
        MAX_SBK_BOOK_SIZE_BYTES,
        retainedSbkOnTheFlyBytes(),
      );
    } catch (error) {
      if (error instanceof SbkMemoryLimitError) throw new HttpError(413, t.serverSbkExpansionLimit);
      throw error;
    }
    return {
      ...common,
      size: book.rawData!.byteLength,
      ...book,
    };
  }
  if (format === "ybb") {
    const book = await openYbbBookOnTheFly(readPath);
    return { ...common, ...book };
  }
  const file = await fs.promises.open(readPath, "r");
  try {
    const size = (await file.stat()).size;
    if (
      format === "yane2016" &&
      !(await validateBookPositionOrdering(file.createReadStream({ autoClose: false })))
    ) {
      throw new HttpError(422, t.serverBookNotOrdered);
    }
    if (format === "yane2016") {
      return {
        ...common,
        file,
        size,
        format: "yane2016",
        entries: new Map<string, BookEntry>(),
      };
    }
    return {
      ...common,
      file,
      size,
      format: "apery",
      entries: new Map<bigint, BookEntry>(),
    };
  } catch (e) {
    await file.close();
    throw e;
  }
}

function findBookPathClaim(book: BookHandle, filePath: string): BookPathClaim | undefined {
  const key = canonicalForComparison(filePath);
  if (book.targetClaim?.paths.has(key)) return book.targetClaim;
  if (book.type === "on-the-fly" && book.readClaim.paths.has(key)) return book.readClaim;
}

async function openBookOnTheFly(
  path: string,
  size: number,
  claim: BookPathClaim,
): Promise<BookHandle> {
  getAppLogger().info("Loading book on-the-fly: path=%s size=%d", path, size);
  const format = getFormatByPath(path);
  return buildOnTheFlyBook(format, path, claim);
}

async function openBookInMemory(
  path: string,
  size: number,
  claim: BookPathClaim,
): Promise<BookHandle> {
  getAppLogger().info("Loading book in-memory: path=%s size=%d", path, size);
  let file: ReadStream | undefined;
  try {
    let book: Book;
    switch (getFormatByPath(path)) {
      case "yane2016":
        file = fs.createReadStream(path, { encoding: "utf-8", highWaterMark: 1024 * 1024 });
        book = await loadYaneuraOuBook(file);
        break;
      case "sbk": {
        if (size > MAX_SBK_BOOK_SIZE_BYTES) {
          throw new HttpError(413, t.serverBookTooLarge);
        }
        book = await loadSbkBookInMemory(path);
        break;
      }
      case "ybb":
        book = await loadYbbBook(path);
        break;
      case "apery":
        file = fs.createReadStream(path, { highWaterMark: 1024 * 1024 });
        book = await loadAperyBook(file);
        break;
    }
    return {
      type: "in-memory",
      targetClaim: claim,
      saved: true,
      busy: false,
      ...book,
    };
  } catch (error) {
    if (error instanceof SbkMemoryLimitError) throw new HttpError(413, t.serverSbkExpansionLimit);
    if (error instanceof YbbExpansionLimitError) {
      throw new HttpError(413, t.serverYbbExpansionLimit);
    }
    throw error;
  } finally {
    file?.close();
  }
}

export async function openBook(
  session: number,
  path: string,
  options?: BookLoadingOptions,
): Promise<"in-memory" | "on-the-fly"> {
  const claim = await claimBookPaths([path]);
  try {
    const stat = await fs.promises.lstat(path);
    if (!stat.isFile()) {
      throw new HttpError(404, t.serverFileNotFound);
    }

    const size = stat.size;
    const format = getFormatByPath(path);
    const thresholdMB =
      format === "sbk" ? options?.sbkOnTheFlyThresholdMB : options?.onTheFlyThresholdMB;
    if (format === "sbk" && size > MAX_SBK_BOOK_SIZE_BYTES) {
      throw new HttpError(413, t.serverBookTooLarge);
    }
    const onTheFly = thresholdMB !== undefined && size > thresholdMB * 1024 * 1024;
    async function openAndReplace() {
      const candidate = onTheFly
        ? await openBookOnTheFly(path, size, claim)
        : await openBookInMemory(path, size, claim);
      replaceBook(session, candidate);
      return onTheFly ? ("on-the-fly" as const) : ("in-memory" as const);
    }
    return await (format === "sbk" ? runSbkBuild(openAndReplace) : openAndReplace());
  } catch (error) {
    claim.release();
    throw error;
  }
}

export async function openBookAsNewSession(
  path: string,
  options?: BookLoadingOptions,
): Promise<{ session: number; mode: "in-memory" | "on-the-fly" }> {
  const session = allocateBookSessionId();
  const mode = await openBook(session, path, options);
  return { session, mode };
}

export function initBookSession(session: number): void {
  if (!bookFiles.has(session)) {
    bookFiles.set(session, emptyBook());
  }
}

function disposeBook(book: BookHandle, keep?: BookPathClaim): void {
  if (book.type === "on-the-fly") {
    book.recovery = undefined;
    book.file?.close().catch((e) => {
      getAppLogger().warn("Failed to close book file handle: %s", e);
    });
    if (book.readClaim !== book.targetClaim && book.readClaim !== keep) book.readClaim.release();
  }
  if (book.targetClaim !== keep) book.targetClaim?.release();
}

export function closeBookSession(session: number): void {
  const book = bookFiles.get(session);
  if (book) {
    disposeBook(book);
  }
  bookFiles.delete(session);
}

function replaceBook(session: number, newBook: BookHandle) {
  const previous = bookFiles.get(session);
  if (previous) disposeBook(previous, newBook.targetClaim);
  bookFiles.set(session, newBook);
}

// Write the book content to the given output stream. Used by both the regular
// save and the atomic overwrite save of an on-the-fly book.
async function writeBook(book: BookHandle, filePath: string, file: fs.WriteStream): Promise<void> {
  const lowerPath = filePath.toLowerCase();
  switch (book.format) {
    case "yane2016":
      if (!lowerPath.endsWith(".db")) {
        throw new Error("Invalid file extension: " + filePath);
      }
      if (book.type === "in-memory") {
        await storeYaneuraOuBook(book, file);
      } else {
        const source = book.file ?? (await recoverBookFile(book));
        const input = source.createReadStream({
          encoding: "utf-8",
          autoClose: false,
          start: 0,
          highWaterMark: 1024 * 1024,
        });
        await mergeYaneuraOuBook(input, book, file);
      }
      break;
    case "apery":
      if (!lowerPath.endsWith(".bin")) {
        throw new Error("Invalid file extension: " + filePath);
      }
      if (book.type === "in-memory") {
        await storeAperyBook(book, file);
      } else {
        const source = book.file ?? (await recoverBookFile(book));
        const input = source.createReadStream({
          autoClose: false,
          start: 0,
          highWaterMark: 1024 * 1024,
        });
        await mergeAperyBook(input, book, file);
      }
      break;
    case "sbk":
      if (!lowerPath.endsWith(".sbk")) {
        throw new Error("Invalid file extension: " + filePath);
      }
      await storeSbkBook(book, file);
      break;
    case "ybb":
      if (!lowerPath.endsWith(".ybb")) {
        throw new Error("Invalid file extension: " + filePath);
      }
      await closeWriteStream(file);
      if (typeof file.path !== "string") {
        throw new Error("Invalid temporary file path");
      }
      if (book.type === "in-memory") {
        await storeYbbBook(book.entries, file.path);
      } else {
        const source = book.file ?? (await recoverBookFile(book));
        await mergeYbbBook(source, book.recordCount!, book.flags!, book.entries, file.path);
      }
      break;
  }
}

// Release resources of a prepared book that could not be published.
async function discardPreparedBook(book: OnTheFlyBook | undefined): Promise<void> {
  if (!book) {
    return;
  }
  if (book.file) {
    try {
      await book.file.close();
    } catch (e) {
      getAppLogger().warn("Failed to close the prepared book file handle: %s", e);
    }
  }
}

// Overwrite the file the on-the-fly book was loaded from, atomically.
// The merged content is written to a temporary file first and published by an
// atomic rename while the session lock is still held. A new on-the-fly book is
// prepared from the temporary file before the publish and the session is
// switched to it right after the publish, so the session always reflects
// exactly the published content without re-applying its own patches.
async function saveBookOverwriteOnTheFly(
  session: number,
  book: OnTheFlyBook,
  filePath: string,
  claim: BookPathClaim,
  validateDestination?: () => boolean,
): Promise<void> {
  getAppLogger().info("Overwriting on-the-fly book atomically: path=%s", filePath);
  const saveStartedAt = Date.now();
  let prepared: OnTheFlyBook | undefined;
  let suspended: BookFileRecovery | undefined;
  try {
    await writeStreamAtomic(filePath, (file) => writeBook(book, filePath, file), {
      encoding: "utf-8",
      highWaterMark: 1024 * 1024,
      beforePublish: async (tempFilePath) => {
        if (validateDestination && !validateDestination())
          throw new HttpError(403, t.serverInvalidDestination);
        getAppLogger().info(
          "On-the-fly book merge completed: path=%s elapsedMs=%d",
          filePath,
          Date.now() - saveStartedAt,
        );
        const rebuildStartedAt = Date.now();
        // Validate before publishing: normalizing SFEN ply during a merge
        // can produce duplicate keys even when the original lines were ordered.
        prepared = await buildOnTheFlyBook(book.format, tempFilePath, claim);
        getAppLogger().info(
          "On-the-fly book rebuild completed: path=%s elapsedMs=%d totalElapsedMs=%d",
          filePath,
          Date.now() - rebuildStartedAt,
          Date.now() - saveStartedAt,
        );
        // Windows permits moving the open temporary file, but the old
        // destination must be closed. A save-as target can differ from it.
        if (requiresClosedRenameTarget() && claim === book.readClaim && book.file) {
          const original = await book.file.stat({ bigint: true });
          suspended = { path: path.resolve(filePath), original, validateDestination };
          await book.file.close();
          book.file = undefined;
        }
      },
      onPublishFailed: async () => {
        await discardPreparedBook(prepared);
        if (suspended && bookFiles.get(session) === book && (!book.file || book.file.fd === -1)) {
          book.file = undefined;
          book.recovery = suspended;
          await recoverBookFile(book);
        }
      },
      onPublished: () => {
        // Called synchronously right after the rename, while the writer
        // lock is held. No failing I/O is allowed here.
        if (!prepared) {
          getAppLogger().error("Prepared book is missing after publishing: %s", filePath);
          return;
        }
        prepared.busy = true;
        replaceBook(session, prepared);
        prepared = undefined;
      },
    });
  } catch (e) {
    if (suspended && book.recovery === suspended) {
      getAppLogger().error("Book overwrite failed and the source could not be reopened: %s", e);
      throw new HttpError(503, t.serverBookSourceUnavailable);
    }
    throw e;
  }
}

export async function saveBook(
  session: number,
  filePath: string,
  options?: {
    overwrite?: boolean;
    validateDestination?: () => boolean;
  },
) {
  const book = getBook(session);
  if (book.busy) {
    throw new HttpError(409, t.processingPleaseWait);
  }
  const existingClaim = findBookPathClaim(book, filePath);
  book.busy = true;
  let destinationClaim: BookPathClaim | undefined;
  try {
    if (book.type === "on-the-fly" && existingClaim) {
      if (options?.overwrite === false) throw new HttpError(409, t.serverFileExists);
      const overwrite = () =>
        saveBookOverwriteOnTheFly(
          session,
          book,
          filePath,
          existingClaim,
          options?.validateDestination,
        );
      await (book.format === "sbk" ? runSbkBuild(overwrite) : overwrite());
    } else {
      if (!existingClaim) {
        destinationClaim = await claimBookPaths([filePath]);
        if (bookFiles.get(session) !== book) {
          throw new HttpError(409, t.processingPleaseWait);
        }
      }
      await writeStreamAtomic(filePath, (file) => writeBook(book, filePath, file), {
        encoding: "utf-8",
        highWaterMark: 1024 * 1024,
        overwrite: options?.overwrite !== false,
        beforePublish: async () => {
          if (options?.validateDestination && !options.validateDestination()) {
            throw new HttpError(403, t.serverInvalidDestination);
          }
        },
        onPublished: () => {
          if (bookFiles.get(session) !== book) {
            getAppLogger().warn("Book session changed while publishing: %d", session);
            return;
          }
          book.saved = true;
          if (destinationClaim) {
            // A save-as keeps the original source while the book still reads it.
            if (book.type === "in-memory" || book.targetClaim !== book.readClaim) {
              book.targetClaim?.release();
            }
            book.targetClaim = destinationClaim;
            destinationClaim = undefined;
          }
        },
      });
    }
  } catch (error) {
    const cause = error as NodeJS.ErrnoException | undefined;
    if (
      requiresClosedRenameTarget() &&
      cause?.syscall === "rename" &&
      (cause.code === "EPERM" || cause.code === "EACCES" || cause.code === "EBUSY")
    ) {
      throw new HttpError(409, t.serverFileInUse);
    }
    throw error;
  } finally {
    destinationClaim?.release();
    // The session may have been switched to a new book by the overwrite save.
    const current = bookFiles.get(session);
    if (current) {
      current.busy = false;
    }
  }
}

export function clearBook(session: number, format?: BookFormat): void {
  replaceBook(session, emptyBook(format));
}

// Reset edits while keeping the current file protected as the session target.
export function resetBook(session: number, format?: BookFormat): void {
  const book = getBook(session);
  replaceBook(session, emptyBook(format ?? book.format, book.targetClaim));
}

export async function searchBookMoves(session: number, sfen: string): Promise<CommonBookMove[]> {
  const book = getBook(session);
  const entry = await retrieveMergedEntry(book, sfen);
  return entry ? entry.moves.map(internalBookMoveToCommon) : [];
}

function internalBookMoveToCommon(move: BookMove): CommonBookMove {
  const commonMove: CommonBookMove = {
    usi: move.usi,
    comment: move.comment,
  };
  if (move.usi2 !== undefined) {
    commonMove.usi2 = move.usi2;
  }
  if (move.score !== undefined) {
    commonMove.score = move.score;
  }
  if (move.depth !== undefined) {
    commonMove.depth = move.depth;
  }
  if (move.count !== undefined) {
    commonMove.count = move.count;
  }
  if (move.evaluation !== undefined) {
    commonMove.evaluation = move.evaluation;
  }
  return commonMove;
}

function commonBookMoveToInternal(move: CommonBookMove): BookMove {
  const bookMove: BookMove = {
    usi: move.usi,
    comment: move.comment,
  };
  if (move.usi2 !== undefined) {
    bookMove.usi2 = move.usi2;
  }
  if (move.score !== undefined) {
    bookMove.score = move.score;
  }
  if (move.depth !== undefined) {
    bookMove.depth = move.depth;
  }
  if (move.count !== undefined) {
    bookMove.count = move.count;
  }
  if (move.evaluation !== undefined) {
    bookMove.evaluation = move.evaluation;
  }
  return bookMove;
}

function applyBookMove(entry: BookEntry, move: CommonBookMove, format: BookFormat): void {
  const bookMove =
    format === "apery" ? sanitizedAperyBookMove(move) : commonBookMoveToInternal(move);
  for (let i = 0; i < entry.moves.length; i++) {
    if (entry.moves[i].usi === move.usi) {
      entry.moves[i] = bookMove;
      return;
    }
  }
  entry.moves.push(bookMove);
}

function sanitizedAperyBookMove(move: CommonBookMove): BookMove {
  const bookMove: BookMove = {
    usi: move.usi,
    comment: "",
    score: 0,
    count: 0,
  };
  if (move.score !== undefined) {
    bookMove.score = move.score;
  }
  if (move.count !== undefined) {
    bookMove.count = move.count;
  }
  return bookMove;
}

function copyBookEntry(original: BookEntry | undefined): BookEntry {
  return original
    ? { ...original, moves: [...original.moves] }
    : { type: "normal", comment: "", moves: [], minPly: 0 };
}

export async function updateBookMove(session: number, sfen: string, move: CommonBookMove) {
  const book = getBook(session);
  if (book.busy) {
    throw new HttpError(409, t.processingPleaseWait);
  }
  const entry = copyBookEntry(await retrieveMergedEntry(book, sfen));
  applyBookMove(entry, move, book.format);
  storeEntry(book, sfen, entry);
}

async function applyBookMoveUpdates<Key>(
  book: BookHandle,
  entries: Map<Key, BookEntry>,
  keyOf: (sfen: string) => Key,
  updates: readonly BookMoveUpdate[],
): Promise<void> {
  const staged = new Map<Key, BookEntry>();
  for (const [index, { sfen, move }] of updates.entries()) {
    const key = keyOf(sfen);
    let entry = staged.get(key);
    if (!entry) {
      entry = copyBookEntry(await retrieveMergedEntry(book, sfen));
      staged.set(key, entry);
    }
    applyBookMove(entry, move, book.format);
    if ((index + 1) % BOOK_UPDATE_YIELD_INTERVAL === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  // Publish only after every base entry has been read and every edit has been staged.
  for (const [key, entry] of staged) entries.set(key, entry);
  book.saved = false;
}

export async function updateBookMoves(session: number, updates: readonly BookMoveUpdate[]) {
  const book = getBook(session);
  if (book.busy) {
    throw new HttpError(409, t.processingPleaseWait);
  }
  if (updates.length === 0) return;
  book.busy = true;
  try {
    if (book.format === "apery") {
      await applyBookMoveUpdates(book, book.entries, aperyHash, updates);
    } else {
      await applyBookMoveUpdates(book, book.entries, (sfen) => sfen, updates);
    }
  } finally {
    book.busy = false;
  }
}

export async function removeBookMove(session: number, sfen: string, usi: string) {
  const book = getBook(session);
  if (book.busy) {
    throw new HttpError(409, t.processingPleaseWait);
  }
  const entry = await retrieveMergedEntry(book, sfen);
  if (!entry) {
    return;
  }
  storeEntry(book, sfen, {
    ...entry,
    moves: entry.moves.filter((move) => move.usi !== usi),
  });
}

export async function updateBookMoveOrder(
  session: number,
  sfen: string,
  usi: string,
  order: number,
) {
  const book = getBook(session);
  if (book.busy) {
    throw new HttpError(409, t.processingPleaseWait);
  }
  const entry = await retrieveMergedEntry(book, sfen);
  if (!entry) {
    return;
  }
  const move = entry.moves.find((move) => move.usi === usi);
  if (!move) {
    return;
  }
  const moves = entry.moves.filter((move) => move.usi !== usi);
  moves.splice(order, 0, move);
  storeEntry(book, sfen, { ...entry, moves });
}

function getRecordWinner(node: ImmutableNode): Color | undefined {
  const lastMove = node.move;
  if (lastMove instanceof Move) {
    return undefined;
  }
  switch (lastMove.type) {
    case SpecialMoveType.FOUL_WIN:
    case SpecialMoveType.ENTERING_OF_KING:
      return node.nextColor;
    case SpecialMoveType.RESIGN:
    case SpecialMoveType.MATE:
    case SpecialMoveType.TIMEOUT:
    case SpecialMoveType.FOUL_LOSE:
    case SpecialMoveType.TRY:
      return reverseColor(node.nextColor);
    default:
      return undefined;
  }
}

// Match Record.forEach's depth-first order without an async callback or a node array.
function* iterateRecordNodes(record: Record): Generator<ImmutableNode> {
  let node: ImmutableNode | null = record.first;
  while (node) {
    yield node;
    if (node.next) {
      node = node.next;
      continue;
    }
    while (node && !node.branch) node = node.prev;
    node = node?.branch ?? null;
  }
}

export async function importBookMoves(
  session: number,
  settings: BookImportSettings,
  onProgress?: (progress: number) => void,
  rootDirectory?: string,
): Promise<BookImportSummary> {
  if (!rootDirectory) {
    throw new Error("rootDirectory is required for security in this environment");
  }

  getAppLogger().info("Importing book moves: %s", JSON.stringify(settings));

  const book = getBook(session);
  if (book.busy) {
    throw new HttpError(409, t.processingPleaseWait);
  }

  let successFileCount = 0;
  let errorFileCount = 0;
  let skippedFileCount = 0;

  type PendingMove = { count: number; minPly: number; score?: number; depth?: number };
  const pendingMoves = new Map<string, Map<string, PendingMove>>();
  const pendingStats = new Map<string, { games: number; wonBlack: number; wonWhite: number }>();
  const deadline = Date.now() + BOOK_IMPORT_LIMITS.timeoutMs;
  let importedMoves = 0;
  let bytesRead = 0;
  const checkLimits = () => {
    if (Date.now() > deadline || importedMoves > BOOK_IMPORT_LIMITS.maxMoves) {
      throw new HttpError(413, t.serverBookImportLimit);
    }
  };
  const yieldToEventLoop = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    checkLimits();
  };
  let visitedNodes = 0;
  async function collectRecord(record: Record, targetColors: { [color in Color]: boolean }) {
    let winner: Color | undefined;
    let lastPly = Infinity;
    for (const node of iterateRecordNodes(record)) {
      if (book.format === "sbk" && node.ply <= lastPly) {
        let lastNode = node;
        while (lastNode.next) {
          lastNode = lastNode.next;
          if (++visitedNodes % BOOK_IMPORT_YIELD_INTERVAL === 0) await yieldToEventLoop();
        }
        winner = getRecordWinner(lastNode);
      }
      lastPly = node.ply;
      const prev = node.prev;
      if (prev && targetColors[prev.nextColor]) importMove(node, prev.sfen, winner);
      // Count filtered and special nodes too, not just imported moves.
      if (++visitedNodes % BOOK_IMPORT_YIELD_INTERVAL === 0) await yieldToEventLoop();
    }
  }
  function importMove(node: ImmutableNode, sfen: string, winner?: Color) {
    if (!(node.move instanceof Move)) {
      return;
    }

    // criteria
    if (node.ply < settings.minPly || node.ply > settings.maxPly) {
      return;
    }
    importedMoves++;
    checkLimits();

    const usi = node.move.usi;
    let moves = pendingMoves.get(sfen);
    if (!moves) {
      moves = new Map<string, PendingMove>();
      pendingMoves.set(sfen, moves);
    }
    const existing = moves.get(usi);
    if (existing) {
      existing.count++;
      existing.minPly = Math.min(existing.minPly, node.ply);
    } else {
      moves.set(usi, { count: 1, minPly: node.ply });
    }

    if (settings.importScore && node.comment) {
      const customData = parseComment(node.comment);
      const sign = node.move.color === Color.WHITE ? -1 : 1;
      const candidates = [
        customData.playerSearchInfo,
        customData.opponentSearchInfo,
        customData.researchInfo,
        customData.researchInfo2,
        customData.researchInfo3,
        customData.researchInfo4,
      ];
      for (const info of candidates) {
        if (info?.score === undefined && info?.mate === undefined) {
          continue;
        }
        const move = moves.get(usi);
        if (!move) continue;
        if (move.score === undefined || (info.depth ?? -1) > (move.depth ?? -1)) {
          move.score =
            info.mate !== undefined ? (info.mate > 0 ? 30000 : -30000) * sign : info.score! * sign;
          move.depth = info.depth;
        }
      }
    }

    if (book.format === "sbk") {
      const stats = pendingStats.get(sfen) || { games: 0, wonBlack: 0, wonWhite: 0 };
      stats.games++;
      if (winner === Color.BLACK) {
        stats.wonBlack++;
      } else if (winner === Color.WHITE) {
        stats.wonWhite++;
      }
      pendingStats.set(sfen, stats);
    }
  }

  book.busy = true;
  try {
    const appSettings = await loadAppSettings();

    let paths: string[];
    switch (settings.sourceType) {
      case SourceType.FILE: {
        if (!settings.sourceRecordFile) {
          throw new HttpError(400, t.sourceRecordFileNotSet);
        }
        if (!detectRecordFileFormatByPath(settings.sourceRecordFile)) {
          throw new HttpError(400, t.unknownFileExtension);
        }

        let sourcePath: string;
        try {
          sourcePath = await resolveExistingPathInsideRoot(
            rootDirectory,
            settings.sourceRecordFile,
          );
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            throw new HttpError(404, t.fileNotFound(path.basename(settings.sourceRecordFile)));
          }
          throw e;
        }
        // codeql[js/path-injection]
        const sourceStat = await fs.promises.lstat(sourcePath);
        if (!sourceStat.isFile()) {
          throw new HttpError(404, t.fileNotFound(path.basename(settings.sourceRecordFile)));
        }
        paths = [sourcePath];
        break;
      }
      case SourceType.DIRECTORY: {
        if (!settings.sourceDirectory) {
          throw new HttpError(400, t.sourceDirectoryNotSet);
        }

        let sourceDirectory: string;
        try {
          sourceDirectory = await resolveExistingPathInsideRoot(
            rootDirectory,
            settings.sourceDirectory,
          );
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            throw new HttpError(404, t.directoryNotFound(path.basename(settings.sourceDirectory)));
          }
          throw e;
        }
        // codeql[js/path-injection]
        const sourceStat = await fs.promises.lstat(sourceDirectory);
        if (!sourceStat.isDirectory()) {
          throw new HttpError(404, t.directoryNotFound(path.basename(settings.sourceDirectory)));
        }
        paths = await listFilesInsideRoot(rootDirectory, sourceDirectory, deadline);
        break;
      }
      default:
        throw new HttpError(400, t.serverInvalidBookImportSource);
    }

    for (const recordFilePath of paths) {
      checkLimits();
      if (onProgress) {
        const progress = (successFileCount + errorFileCount + skippedFileCount) / paths.length;
        onProgress(progress);
      }

      const targetColorSet = {
        [Color.BLACK]: true,
        [Color.WHITE]: true,
      };
      switch (settings.playerCriteria) {
        case PlayerCriteria.BLACK:
          targetColorSet[Color.WHITE] = false;
          break;
        case PlayerCriteria.WHITE:
          targetColorSet[Color.BLACK] = false;
          break;
      }

      let safeRecordFilePath: string;
      try {
        safeRecordFilePath = await resolveExistingPathInsideRoot(rootDirectory, recordFilePath);
      } catch {
        getAppLogger().error("Forbidden path in importBookMoves: %s", recordFilePath);
        errorFileCount++;
        continue;
      }

      getAppLogger().debug("Importing book moves from: %s", safeRecordFilePath);
      const format = detectRecordFileFormatByPath(safeRecordFilePath) as RecordFileFormat;
      // codeql[js/path-injection]
      const stat = await fs.promises.stat(safeRecordFilePath);
      if (
        stat.size > BOOK_IMPORT_LIMITS.maxFileBytes ||
        (bytesRead += stat.size) > BOOK_IMPORT_LIMITS.maxTotalBytes
      ) {
        throw new HttpError(413, t.serverBookImportLimit);
      }
      const sourceData = await fs.promises.readFile(safeRecordFilePath);

      if (format === RecordFileFormat.SFEN) {
        if (settings.playerCriteria === PlayerCriteria.FILTER_BY_NAME && settings.playerName) {
          getAppLogger().debug("Ignoring SFEN file: %s", safeRecordFilePath);
          skippedFileCount++;
          continue; // skip SFEN files when filtering by player name
        }
        const lines = sourceData.toString("utf-8").split(/\r?\n/);
        let hasValidLines = false;
        let invalidLine = "";
        for (let index = 0; index < lines.length; index++) {
          if (index % BOOK_IMPORT_YIELD_INTERVAL === 0) await yieldToEventLoop();
          const line = lines[index];
          const record = Record.newByUSI(line.trim());
          if (record instanceof Error) {
            invalidLine = line;
            continue;
          }
          hasValidLines = true;
          await collectRecord(record, targetColorSet);
        }
        if (hasValidLines) {
          successFileCount++;
        } else if (invalidLine) {
          getAppLogger().debug(
            "Invalid lines found in SFEN file: %s: [%s]",
            safeRecordFilePath,
            invalidLine,
          );
          errorFileCount++;
        } else {
          getAppLogger().debug("No valid lines found in SFEN file: %s", safeRecordFilePath);
          skippedFileCount++;
        }
        continue;
      }

      const record = importRecordFromBuffer(sourceData, format, {
        autoDetect: appSettings.textDecodingRule === TextDecodingRule.AUTO_DETECT,
      });
      if (record instanceof Error) {
        getAppLogger().debug(
          "Failed to import book moves from: %s: %s",
          safeRecordFilePath,
          record,
        );
        errorFileCount++;
        continue;
      }

      if (settings.playerCriteria === PlayerCriteria.FILTER_BY_NAME) {
        const blackPlayerName = getBlackPlayerName(record.metadata)?.toLowerCase();
        const whitePlayerName = getWhitePlayerName(record.metadata)?.toLowerCase();
        if (!settings.playerName) {
          throw new HttpError(400, t.playerNameNotSet);
        }
        if (
          !blackPlayerName ||
          blackPlayerName?.indexOf(settings.playerName.toLowerCase()) === -1
        ) {
          targetColorSet[Color.BLACK] = false;
        }
        if (
          !whitePlayerName ||
          whitePlayerName?.indexOf(settings.playerName.toLowerCase()) === -1
        ) {
          targetColorSet[Color.WHITE] = false;
        }
      }

      await collectRecord(record, targetColorSet);
      successFileCount++;
      await yieldToEventLoop();
    }

    let entryCount = 0;
    let duplicateCount = 0;
    const stagedEntries = new Map<string, BookEntry>();
    const stagedAperyEntries = new Map<bigint, BookEntry>();
    const pending = pendingMoves.entries();
    const maxConcurrency = book.type === "on-the-fly" ? 16 : 1;
    const concurrency = Math.min(pendingMoves.size, maxConcurrency);
    let completed = 0;
    const worker = async () => {
      for (let next = pending.next(); !next.done; next = pending.next()) {
        checkLimits();
        const [sfen, movesMap] = next.value;
        const original = await retrieveMergedEntry(book, sfen);
        checkLimits();
        const entry: BookEntry = original
          ? { ...original, moves: original.moves.map((move) => ({ ...move })) }
          : {
              type: book.type === "in-memory" ? "normal" : "patch",
              comment: "",
              moves: [],
              minPly: 0,
            };

        const currentMovesMap = new Map<string, BookMove>();
        for (const move of entry.moves) {
          currentMovesMap.set(move.usi, move);
        }

        for (const [usi, pending] of movesMap.entries()) {
          entry.minPly = entry.minPly > 0 ? Math.min(entry.minPly, pending.minPly) : pending.minPly;
          const existing = currentMovesMap.get(usi);
          if (existing) {
            duplicateCount += pending.count;
            existing.count = (existing.count || 0) + pending.count;
            if (
              pending.score !== undefined &&
              (existing.score === undefined || (pending.depth ?? -1) > (existing.depth ?? -1))
            ) {
              existing.score = pending.score;
              existing.depth = pending.depth;
            }
          } else {
            entryCount++;
            duplicateCount += pending.count - 1;
            const newMove: BookMove = { usi, comment: "", count: pending.count };
            if (pending.score !== undefined) {
              newMove.score = pending.score;
              newMove.depth = pending.depth;
            } else if (book.format === "apery") {
              newMove.score = 0;
            }
            currentMovesMap.set(usi, newMove);
          }
        }

        const stats = pendingStats.get(sfen);
        if (stats) {
          entry.games = (entry.games || 0) + stats.games;
          entry.wonBlack = (entry.wonBlack || 0) + stats.wonBlack;
          entry.wonWhite = (entry.wonWhite || 0) + stats.wonWhite;
        }

        entry.moves = Array.from(currentMovesMap.values());
        entry.moves.sort((a, b) => (b.count || 0) - (a.count || 0));
        if (book.format === "apery") {
          stagedAperyEntries.set(aperyHash(sfen), entry);
        } else {
          stagedEntries.set(sfen, entry);
        }
        // Release collected data as it is replaced by staged entries.
        pendingMoves.delete(sfen);
        pendingStats.delete(sfen);
        if (++completed % BOOK_IMPORT_YIELD_INTERVAL === 0) await yieldToEventLoop();
      }
    };
    const workers = [];
    for (let i = 0; i < concurrency; i++) workers.push(worker());
    const workerResults = await Promise.allSettled(workers);
    const failedWorker = workerResults.find((result) => result.status === "rejected");
    if (failedWorker?.status === "rejected") throw failedWorker.reason;

    // No yielding, hashing, or limit checks after the first mutation.
    checkLimits();
    if (book.format === "apery") {
      for (const [hash, entry] of stagedAperyEntries) book.entries.set(hash, entry);
    } else {
      for (const [sfen, entry] of stagedEntries) book.entries.set(sfen, entry);
    }
    if (stagedEntries.size || stagedAperyEntries.size) book.saved = false;

    if (book.type === "in-memory") {
      return {
        successFileCount,
        errorFileCount,
        skippedFileCount,
        entryCount,
        duplicateCount,
      };
    }
    return {
      successFileCount,
      errorFileCount,
      skippedFileCount,
    };
  } finally {
    book.busy = false;
  }
}
