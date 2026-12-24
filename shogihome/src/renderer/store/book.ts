import { BookFormat, BookMove, BookMoveEx, type BookMoveUpdate } from "@/common/book";
import { BookImportSettings } from "@/common/settings/book";
import { t } from "@/common/i18n/index";
import { flippedSFEN, flippedUSIMove } from "@/common/helpers/sfen";
import api from "@/renderer/ipc/api";
import { isTransientApiError } from "@/renderer/api/client";
import { Lazy } from "@/renderer/helpers/lazy";
import { LogLevel } from "@/common/log";
import { useAppSettings } from "./settings.js";
import { useBusyState } from "./busy.js";
import { useConfirmationStore } from "./confirm.js";
import { useErrorStore } from "./error.js";
import { useMessageStore } from "./message.js";
import { useToastStore } from "./toast.js";
import { ImmutableRecord } from "tsshogi";
import { reactive, UnwrapNestedRefs } from "vue";

export type DisplayedBookMove = BookMoveEx & {
  source: { sfen: string; usi: string; usi2?: string };
};

// The SFEN and moves are in the book's stored orientation.
type BookSearchResult = { sfen: string; moves: BookMove[]; flipped: boolean };

function getBookFormatByPath(path: string): BookFormat {
  const lowerPath = path.toLowerCase();
  if (lowerPath.endsWith(".bin")) {
    return "apery";
  }
  if (lowerPath.endsWith(".sbk")) {
    return "sbk";
  }
  if (lowerPath.endsWith(".ybb")) {
    return "ybb";
  }
  return "yane2016";
}

function getBookExtension(format: BookFormat): string {
  switch (format) {
    case "apery":
      return ".bin";
    case "sbk":
      return ".sbk";
    case "ybb":
      return ".ybb";
    default:
      return ".db";
  }
}

function normalizeBookPath(path: string): string {
  if (!path.startsWith("server://")) {
    return path;
  }
  const segments: string[] = [];
  for (const segment of path.substring(9).split("/")) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length > 0 && segments.at(-1) !== "..") {
        segments.pop();
      } else {
        segments.push(segment);
      }
    } else {
      segments.push(segment);
    }
  }
  return "server://" + segments.join("/");
}

function flipMove(move: BookMove): BookMove {
  const flippedMove = { ...move, usi: flippedUSIMove(move.usi) };
  if (flippedMove.usi2) {
    flippedMove.usi2 = flippedUSIMove(flippedMove.usi2);
  }
  return flippedMove;
}

export class BookSessionStore {
  path: string | undefined;
  moves: DisplayedBookMove[] = [];
  closing = false;
  // Inline failure message of the latest automatic search; cleared by a successful search.
  searchError: string | undefined = undefined;
  private closed = false;
  private dirty = false;
  private reloadVersion = 0;
  private formatInitPromise: Promise<void> | undefined;
  private initializedFormat: BookFormat | undefined;
  // Clearing the new book resets its format but keeps the server session alive.
  private defaultSessionInitialized = false;

  constructor(
    // Undefined means the server's default session which is not bound to any file.
    readonly sessionId?: string,
    path?: string,
  ) {
    this.path = path && normalizeBookPath(path);
  }

  get format(): BookFormat {
    return this.path
      ? getBookFormatByPath(this.path)
      : (this.initializedFormat ?? useAppSettings().defaultBookFormat);
  }

  get isUnsaved(): boolean {
    return this.dirty;
  }

  // Initialize the server-side default session with a format fixed for its lifetime.
  private async ensureBookFormat(): Promise<void> {
    if (this.sessionId || this.path) {
      return;
    }
    if (this.formatInitPromise) {
      return this.formatInitPromise;
    }
    this.initializedFormat ??= useAppSettings().defaultBookFormat;
    const initializing = api.clearBook(this.sessionId, this.initializedFormat);
    this.formatInitPromise = initializing;
    try {
      await initializing;
      this.defaultSessionInitialized = true;
    } catch (error) {
      if (this.formatInitPromise === initializing) {
        this.formatInitPromise = undefined;
      }
      throw error;
    }
  }

  async initializeNewBook(): Promise<void> {
    await this.ensureBookFormat();
  }

  async reloadBookMoves(record: ImmutableRecord): Promise<void> {
    if (this.closed || this.closing) {
      return;
    }
    const reloadVersion = ++this.reloadVersion;
    const sfen = record.position.sfen;
    const isCurrent = () =>
      !this.closed && reloadVersion === this.reloadVersion && sfen === record.position.sfen;
    let result: BookSearchResult;
    try {
      result = await this.searchPosition(sfen);
    } catch (error) {
      if (isCurrent()) {
        this.moves = [];
        // Keep the server's actionable reason (e.g. an expired session) visible inline;
        // transient connectivity failures only show the generic message.
        this.searchError =
          !isTransientApiError(error) && error instanceof Error
            ? `${t.bookSearchFailed} ${error.message}`
            : t.bookSearchFailed;
      }
      throw error;
    }
    if (!isCurrent()) {
      return;
    }
    this.searchError = undefined;
    this.moves = result.moves.map((sourceMove) => {
      const bookMove = result.flipped ? flipMove(sourceMove) : sourceMove;
      const position = record.position.clone();
      const move = position.createMoveByUSI(bookMove.usi);
      let repetition = 0;
      if (move) {
        position.doMove(move);
        repetition = record.getRepetitionCount(position);
      }
      return {
        ...bookMove,
        repetition,
        source: { sfen: result.sfen, usi: sourceMove.usi, usi2: sourceMove.usi2 },
      };
    });
  }

  clearMoves(): void {
    this.reloadVersion++;
    this.moves = [];
    this.searchError = undefined;
  }

  async searchMoves(sfen: string): Promise<BookMove[]> {
    const { moves, flipped } = await this.searchPosition(sfen);
    return flipped ? moves.map(flipMove) : moves;
  }

  private async searchPosition(sfen: string): Promise<BookSearchResult> {
    this.ensureUsable();
    if (!this.sessionId && !this.path) await this.ensureBookFormat();
    const moves = await api.searchBookMoves(sfen, this.sessionId);
    if (moves.length !== 0 || !useAppSettings().flippedBook) {
      return { sfen, moves, flipped: false };
    }
    this.ensureUsable();
    const flippedSfen = flippedSFEN(sfen);
    return {
      sfen: flippedSfen,
      moves: await api.searchBookMoves(flippedSfen, this.sessionId),
      flipped: true,
    };
  }

  async searchMovesBatch(sfens: string[]): Promise<Map<string, BookSearchResult>> {
    this.ensureUsable();
    if (!this.sessionId && !this.path) await this.ensureBookFormat();
    const flippedSfens = useAppSettings().flippedBook ? sfens.map(flippedSFEN) : [];
    const results = await api.searchBookMovesBatch([...sfens, ...flippedSfens], this.sessionId);
    const resultMap = new Map(results.map((result) => [result.sfen, result.moves]));
    return new Map<string, BookSearchResult>(
      sfens.map((sfen, index) => {
        const moves = resultMap.get(sfen) ?? [];
        const flippedSfen = flippedSfens[index];
        if (moves.length === 0 && flippedSfen !== undefined) {
          const flippedMoves = resultMap.get(flippedSfen);
          if (flippedMoves?.length) {
            return [sfen, { sfen: flippedSfen, moves: flippedMoves, flipped: true }];
          }
        }
        return [sfen, { sfen, moves, flipped: false }];
      }),
    );
  }

  async updateMove(sfen: string, move: BookMove): Promise<void> {
    this.ensureUsable();
    await this.ensureBookFormat();
    await api.updateBookMove(sfen, move, this.sessionId);
    this.dirty = true;
  }

  async updateMoves(updates: readonly BookMoveUpdate[]): Promise<void> {
    if (updates.length === 0) return;
    this.ensureUsable();
    await this.ensureBookFormat();
    await api.updateBookMoves(updates, this.sessionId);
    this.dirty = true;
  }

  async removeMove(sfen: string, usi: string): Promise<void> {
    this.ensureUsable();
    await this.ensureBookFormat();
    await api.removeBookMove(sfen, usi, this.sessionId);
    this.dirty = true;
  }

  async updateMoveOrder(sfen: string, usi: string, order: number): Promise<void> {
    this.ensureUsable();
    await this.ensureBookFormat();
    await api.updateBookMoveOrder(sfen, usi, order, this.sessionId);
    this.dirty = true;
  }

  async saveBookFileAs(validatePath: (path: string) => void): Promise<string | undefined> {
    this.ensureUsable();
    const defaultPath = this.path?.startsWith("server://")
      ? this.path.substring(9)
      : "new_book" + getBookExtension(this.format);
    const selectedPath = await api.showSaveBookDialog(defaultPath);
    if (!selectedPath) {
      return;
    }
    const path = normalizeBookPath(selectedPath);
    this.ensureUsable();
    validatePath(path);
    await this.ensureBookFormat();
    const saved = await api.saveBook(
      path,
      this.sessionId,
      this.path === path && path.startsWith("server://"),
    );
    if (!saved) return;
    this.path = path;
    this.dirty = false;
    useToastStore().success(t.bookDataWasSaved);
    return path;
  }

  async importBookMoves(settings: BookImportSettings): Promise<void> {
    this.ensureUsable();
    await this.ensureBookFormat();
    await api.saveBookImportSettings(settings);
    this.ensureUsable();
    const summary = await api.importBookMoves(settings, this.sessionId);
    if (
      summary.entryCount === undefined ||
      summary.entryCount > 0 ||
      (summary.duplicateCount ?? 0) > 0
    ) {
      this.dirty = true;
    }
    const items = [
      {
        text: t.file,
        children: [
          `${t.success}: ${summary.successFileCount}`,
          `${t.failed}: ${summary.errorFileCount}`,
          `${t.skipped}: ${summary.skippedFileCount}`,
        ],
      },
    ];
    if (summary.entryCount !== undefined && summary.duplicateCount !== undefined) {
      items.push({
        text: t.moveEntry,
        children: [`${t.new}: ${summary.entryCount}`, `${t.duplicated}: ${summary.duplicateCount}`],
      });
    }
    useMessageStore().enqueue({
      text: t.bookMovesWereImported,
      attachments: [{ type: "list", items }],
    });
  }

  async close(): Promise<void> {
    if (this.sessionId === undefined && !this.defaultSessionInitialized) {
      return;
    }
    if (this.closing || this.closed) {
      return;
    }
    this.closing = true;
    try {
      await api.closeBook(this.sessionId);
      this.closed = true;
      this.clearMoves();
    } finally {
      this.closing = false;
    }
  }

  markUnsaved(): void {
    this.dirty = true;
  }

  reset(format?: BookFormat): void {
    this.path = undefined;
    this.dirty = false;
    this.initializedFormat = format;
    this.formatInitPromise = format ? Promise.resolve() : undefined;
    this.clearMoves();
  }

  private ensureUsable(): void {
    if (this.closed || this.closing) {
      throw new Error(t.processingPleaseWait);
    }
  }
}

export type BookSession = Pick<
  BookSessionStore,
  "sessionId" | "path" | "format" | "moves" | "closing" | "isUnsaved" | "searchError"
>;

export class BookStore {
  books: BookSessionStore[] = [];
  activeBookId: string | undefined;
  isNewBookOpen = false;
  private defaultSession = new BookSessionStore();
  private previousActiveBookId: string | undefined;
  private openingBooks = new Map<string, Promise<BookSessionStore>>();
  private lazy = new Lazy();
  private reactiveStore: UnwrapNestedRefs<BookStore>;
  private showBookSelectDialogHandler?: () => void;

  constructor(private record: ImmutableRecord) {
    this.reactiveStore = reactive(this);
  }

  get reactive(): UnwrapNestedRefs<BookStore> {
    return this.reactiveStore;
  }

  private get sessions(): BookSessionStore[] {
    return this.isNewBookOpen ? [...this.books, this.defaultSession] : this.books;
  }

  get activeBook(): BookSessionStore {
    return this.books.find((book) => book.sessionId === this.activeBookId) ?? this.defaultSession;
  }

  get hasActiveBook(): boolean {
    return this.activeBookId !== undefined || this.isNewBookOpen;
  }

  get hasUnsavedBooks(): boolean {
    return this.defaultSession.isUnsaved || this.books.some((book) => book.isUnsaved);
  }

  // The default session representing a new (not yet saved) book.
  get newBook(): BookSession {
    return this.defaultSession;
  }

  // These accessors keep the single-book presentation (mobile) on the active session.
  get format(): BookFormat {
    return this.activeBook.format;
  }

  get path(): string | undefined {
    return this.activeBook.path;
  }

  get moves(): DisplayedBookMove[] {
    return this.activeBook.moves;
  }

  get searchError(): string | undefined {
    return this.activeBook.searchError;
  }

  onShowBookSelectDialog(handler: () => void): void {
    this.showBookSelectDialogHandler = handler;
  }

  async openBook(path: string): Promise<BookSessionStore> {
    path = normalizeBookPath(path);
    const openedBook = this.books.find((book) => book.path === path);
    if (openedBook) {
      if (openedBook.closing) {
        throw new Error(t.processingPleaseWait);
      }
      this.activeBookId = openedBook.sessionId;
      return openedBook;
    }
    if (this.defaultSession.isUnsaved) {
      throw new Error(t.saveOrClearCurrentBookBeforeOpeningAnother);
    }
    const openingBook = this.openingBooks.get(path);
    if (openingBook) {
      const book = await openingBook;
      this.activeBookId = book.sessionId;
      return book;
    }
    const previousActiveBookId = this.activeBookId;
    const opening = this.openNewBook(path, previousActiveBookId);
    this.openingBooks.set(path, opening);
    try {
      return await opening;
    } finally {
      if (this.openingBooks.get(path) === opening) {
        this.openingBooks.delete(path);
      }
    }
  }

  private async openNewBook(
    path: string,
    previousActiveBookId: string | undefined,
  ): Promise<BookSessionStore> {
    const sessionId = await api.openBookAsNewSession(path, {});
    const book = new BookSessionStore(sessionId, path);
    this.books.push(book);
    this.activeBookId = sessionId;
    // Operate on the reference stored in `books` so that, when the store is
    // reactive, move updates go through the reactive proxy and refresh the UI.
    const target = this.books[this.books.length - 1];
    try {
      await target.reloadBookMoves(this.record);
      return target;
    } catch (error) {
      this.books = this.books.filter((item) => item !== target);
      if (this.activeBookId === sessionId) {
        const previousBook = this.books.find((item) => item.sessionId === previousActiveBookId);
        this.activeBookId = previousBook?.sessionId ?? this.books.at(-1)?.sessionId;
      }
      await target.close().catch(() => undefined);
      throw error;
    }
  }

  async openBookFile(): Promise<void> {
    useBusyState().retain();
    try {
      if (await api.isServerKifuEnabled()) {
        this.showBookSelectDialogHandler?.();
      } else {
        const path = await api.showOpenBookDialog();
        if (path) {
          await this.openBook(path);
        }
      }
    } catch (error) {
      useErrorStore().add(error);
    } finally {
      useBusyState().release();
    }
  }

  setActiveBook(sessionId: string | undefined): void {
    if (sessionId === this.activeBookId) return;
    const book = this.sessions.find((item) => item.sessionId === sessionId);
    if (!book || book.closing) return;
    if (sessionId === undefined) {
      this.previousActiveBookId = this.activeBookId;
    }
    this.activeBookId = sessionId;
  }

  // Open or activate the default session used for a single new book.
  async activateNewBook(): Promise<boolean> {
    if (!this.isNewBookOpen) {
      useBusyState().retain();
      try {
        await this.defaultSession.initializeNewBook();
        await this.defaultSession.reloadBookMoves(this.record);
        this.isNewBookOpen = true;
      } catch (error) {
        useErrorStore().add(error);
        return false;
      } finally {
        useBusyState().release();
      }
    }
    this.setActiveBook(undefined);
    return true;
  }

  async closeNewBook(): Promise<void> {
    if (useBusyState().isBusy || !this.isNewBookOpen) {
      return;
    }
    if (this.defaultSession.isUnsaved) {
      useConfirmationStore().show({
        message: t.anyBookMovesAreUnsavedDoYouReallyWantToDiscardThemAndCloseTheBook,
        onOk: () => void this.closeNewBookNow(),
      });
      return;
    }
    await this.closeNewBookNow();
  }

  private async closeNewBookNow(): Promise<void> {
    if (useBusyState().isBusy || !this.isNewBookOpen) {
      return;
    }
    const wasActive = this.activeBookId === undefined;
    useBusyState().retain();
    try {
      await api.clearBook(undefined, this.defaultSession.format);
    } catch (error) {
      useErrorStore().add(error);
      return;
    } finally {
      useBusyState().release();
    }
    this.defaultSession.reset();
    this.isNewBookOpen = false;
    if (wasActive) {
      const previousBook = this.books.find(
        (book) => book.sessionId === this.previousActiveBookId && !book.closing,
      );
      this.activeBookId = previousBook?.sessionId ?? this.books.at(-1)?.sessionId;
    }
    this.previousActiveBookId = undefined;
  }

  async closeBook(sessionId: string): Promise<void> {
    if (useBusyState().isBusy) {
      return;
    }
    const book = this.books.find((item) => item.sessionId === sessionId);
    if (!book || book.closing) {
      return;
    }
    if (book.isUnsaved) {
      useConfirmationStore().show({
        message: t.anyBookMovesAreUnsavedDoYouReallyWantToDiscardThemAndCloseTheBook,
        onOk: () => void this.closeBookNow(book),
      });
      return;
    }
    await this.closeBookNow(book);
  }

  private async closeBookNow(book: BookSessionStore): Promise<void> {
    if (useBusyState().isBusy || book.closing || !this.books.includes(book)) {
      return;
    }
    useBusyState().retain();
    try {
      await book.close();
    } catch (error) {
      useErrorStore().add(error);
      return;
    } finally {
      useBusyState().release();
    }
    this.books = this.books.filter((item) => item !== book);
    if (this.activeBookId === book.sessionId) {
      this.activeBookId = this.books.at(-1)?.sessionId;
    }
    if (this.books.length === 0) {
      if (this.isNewBookOpen) {
        await this.reloadEdited(this.defaultSession);
      }
    }
  }

  // Best-effort release for page unload. Abandoned sessions expire server-side.
  releaseSessionsOnUnload(): void {
    for (const book of [...this.books, this.defaultSession]) {
      void book.close().catch(() => undefined);
    }
  }

  onChangePosition(record: ImmutableRecord): void {
    this.record = record;
    this.sessions.forEach((book) => {
      book.clearMoves();
    });
    this.lazy.after(() => void this.reloadBookMoves(), 200);
  }

  async reloadBookMoves(target?: BookSession): Promise<void> {
    // A retry targets one open book, including the new book whose session ID is undefined.
    const sessions = target
      ? this.sessions.filter((book) => book.sessionId === target.sessionId)
      : this.sessions;
    await Promise.all(
      sessions.map((book) =>
        book.reloadBookMoves(this.record).catch((error) => this.logReloadFailure(error)),
      ),
    );
  }

  async updateMove(sfen: string, move: BookMove, sessionId: string | undefined): Promise<void> {
    const book = this.resolveBook(sessionId);
    useBusyState().retain();
    try {
      await book.updateMove(sfen, move);
      await this.reloadEdited(book);
    } finally {
      useBusyState().release();
    }
  }

  async updateMoves(
    updates: readonly BookMoveUpdate[],
    sessionId: string | undefined,
  ): Promise<void> {
    if (updates.length === 0) return;
    const book = this.resolveBook(sessionId);
    useBusyState().retain();
    try {
      await book.updateMoves(updates);
      await this.reloadEdited(book);
    } finally {
      useBusyState().release();
    }
  }

  removeMove(sfen: string, usi: string, sessionId: string | undefined): void {
    let book: BookSessionStore;
    try {
      book = this.resolveBook(sessionId);
    } catch (error) {
      useErrorStore().add(error);
      return;
    }
    useBusyState().retain();
    book
      .removeMove(sfen, usi)
      .then(() => this.reloadEdited(book))
      .catch((error) => useErrorStore().add(error))
      .finally(() => useBusyState().release());
  }

  updateMoveOrder(sfen: string, usi: string, order: number, sessionId: string | undefined): void {
    let book: BookSessionStore;
    try {
      book = this.resolveBook(sessionId);
    } catch (error) {
      useErrorStore().add(error);
      return;
    }
    useBusyState().retain();
    book
      .updateMoveOrder(sfen, usi, order)
      .then(() => this.reloadEdited(book))
      .catch((error) => useErrorStore().add(error))
      .finally(() => useBusyState().release());
  }

  async searchMovesBatch(
    sfens: string[],
    sessionId: string | undefined,
  ): Promise<Map<string, BookSearchResult>> {
    return this.resolveBook(sessionId).searchMovesBatch(sfens);
  }

  importBookMoves(settings: BookImportSettings, sessionId: string | undefined): void {
    let book: BookSessionStore;
    try {
      book = this.resolveBook(sessionId);
    } catch (error) {
      useErrorStore().add(error);
      return;
    }
    useBusyState().retain();
    book
      .importBookMoves(settings)
      .then(() => this.reloadEdited(book))
      .catch((error) => useErrorStore().add(error))
      .finally(() => useBusyState().release());
  }

  reset(): void {
    if (useBusyState().isBusy || !this.hasActiveBook) {
      return;
    }
    const book = this.activeBook;
    useConfirmationStore().show({
      message: t.anyUnsavedDataWillBeLostDoYouReallyWantToResetBookData,
      onOk: () => {
        if ((book.sessionId && !this.books.includes(book)) || book.closing) {
          return;
        }
        useBusyState().retain();
        const format = book.format;
        const reset =
          book === this.defaultSession
            ? api.clearBook(undefined, format)
            : api.resetBook(book.sessionId, format);
        reset
          .then(async () => {
            if (book === this.defaultSession) {
              book.reset(format);
            } else {
              book.markUnsaved();
            }
            await this.reloadEdited(book);
          })
          .catch((error) => useErrorStore().add(error))
          .finally(() => useBusyState().release());
      },
    });
  }

  async saveBookFileAs(): Promise<void> {
    if (useBusyState().isBusy || !this.hasActiveBook) {
      return;
    }
    const book = this.activeBook;
    useBusyState().retain();
    try {
      await this.saveBookFileAsInternal(book);
    } catch (error) {
      useErrorStore().add(error);
      // Saving can fail because the session expired. Refresh its moves without a second error notice.
      await this.reloadEdited(book);
    } finally {
      useBusyState().release();
    }
  }

  private async saveBookFileAsInternal(book: BookSessionStore): Promise<void> {
    const path = await book.saveBookFileAs((path) => {
      if (this.books.some((item) => item !== book && item.path === path)) {
        throw new Error(t.selectedBookFileIsAlreadyOpen);
      }
    });
    if (book !== this.defaultSession || !path) {
      return;
    }
    await api.clearBook(undefined, book.format);
    book.reset();
    this.isNewBookOpen = false;
    this.previousActiveBookId = undefined;
    await this.openBook(path);
  }

  // Duplicate paths share one session, so only the edited session needs reloading.
  // The edit itself already succeeded, so a reload failure is only shown inline.
  private async reloadEdited(book: BookSessionStore): Promise<void> {
    await book.reloadBookMoves(this.record).catch((error) => this.logReloadFailure(error));
  }

  private logReloadFailure(error: unknown): void {
    api.log(LogLevel.WARN, `BookStore: failed to reload book moves: ${String(error)}`);
  }

  private resolveBook(sessionId: string | undefined): BookSessionStore {
    if (sessionId === undefined) {
      return this.defaultSession;
    }
    const book = this.books.find((item) => item.sessionId === sessionId);
    if (!book) {
      throw new Error(t.bookSessionIsNoLongerAvailable);
    }
    return book;
  }
}

let store: UnwrapNestedRefs<BookStore>;

export function useBookStore(record?: ImmutableRecord): UnwrapNestedRefs<BookStore> {
  if (!store) {
    if (!record) {
      throw new Error("BookStore must be initialized with a record.");
    }
    store = new BookStore(record).reactive;
  }
  return store;
}
