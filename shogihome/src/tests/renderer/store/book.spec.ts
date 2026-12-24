import api, { API } from "@/renderer/ipc/api";
import { BookSessionStore, BookStore } from "@/renderer/store/book";
import { defaultAppSettings } from "@/common/settings/app";
import { defaultBookImportSettings } from "@/common/settings/book";
import { flippedSFEN } from "@/common/helpers/sfen";
import { useAppSettings } from "@/renderer/store/settings";
import { useConfirmationStore } from "@/renderer/store/confirm";
import { t } from "@/common/i18n";
import { Record } from "tsshogi";
import { effect } from "vue";
import { Mocked } from "vitest";
import { useToastStore } from "@/renderer/store/toast";
import { useErrorStore } from "@/renderer/store/error";

vi.mock("@/renderer/ipc/api.js");

const mockAPI = api as Mocked<API>;
const sfen = "lr5nl/3g1kg2/2n1p1sp1/p1ppspp1p/1p3P1P1/P1PPS1P1P/1PS1P1N2/2GK1G3/LN5RL w Bb 1";
const flippedSfen =
  "lr5nl/3g1kg2/2n1p1sp1/p1p1spp1p/1p1p3P1/P1PPSPP1P/1PS1P1N2/2GK1G3/LN5RL b Bb 1";

describe("store/book", () => {
  afterEach(async () => {
    useConfirmationStore().cancel();
    useErrorStore().clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
    await useAppSettings().updateAppSettings(defaultAppSettings());
  });

  it("searches each session with its own ID", async () => {
    mockAPI.searchBookMoves.mockResolvedValue([{ usi: "8a4a", comment: "foo" }]);
    const first = new BookSessionStore("first", "server://first.db");
    const second = new BookSessionStore("second", "server://second.db");

    await expect(first.searchMoves(sfen)).resolves.toEqual([{ usi: "8a4a", comment: "foo" }]);
    await expect(second.searchMoves(sfen)).resolves.toEqual([{ usi: "8a4a", comment: "foo" }]);

    expect(mockAPI.searchBookMoves).toHaveBeenNthCalledWith(1, sfen, "first");
    expect(mockAPI.searchBookMoves).toHaveBeenNthCalledWith(2, sfen, "second");
  });

  it("reports unsaved books outside the active session, including the default session", () => {
    const store = new BookStore(new Record());
    expect(store.hasUnsavedBooks).toBe(false);
    const first = new BookSessionStore("first", "server://first.db");
    const second = new BookSessionStore("second", "server://second.db");
    store.books = [first, second];
    store.activeBookId = "second";
    first.markUnsaved();
    expect(store.hasUnsavedBooks).toBe(true);
    store.books = [];
    expect(store.hasUnsavedBooks).toBe(false);
    const unsaved = vi.spyOn(store.newBook, "isUnsaved", "get").mockReturnValue(true);
    expect(store.hasUnsavedBooks).toBe(true);
    unsaved.mockRestore();
  });

  it("searches the default session without a session ID", async () => {
    mockAPI.clearBook.mockResolvedValue(undefined);
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const defaultSession = new BookSessionStore();

    await expect(defaultSession.searchMoves(sfen)).resolves.toEqual([]);
    expect(mockAPI.searchBookMoves).toHaveBeenCalledWith(sfen, undefined);
    expect(mockAPI.clearBook).toHaveBeenCalledOnce();
    expect(mockAPI.clearBook.mock.invocationCallOrder[0]).toBeLessThan(
      mockAPI.searchBookMoves.mock.invocationCallOrder[0],
    );
    mockAPI.searchBookMoves.mockRejectedValueOnce(new Error("session expired"));
    await expect(defaultSession.searchMoves(sfen)).rejects.toThrow("session expired");
    expect(mockAPI.clearBook).toHaveBeenCalledOnce();
  });

  it("searches the flipped position in the same session", async () => {
    await useAppSettings().updateAppSettings({ flippedBook: true });
    mockAPI.searchBookMoves
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ usi: "8a4a", comment: "foo" }]);
    const book = new BookSessionStore("book", "server://book.db");

    await expect(book.searchMoves(flippedSfen)).resolves.toEqual([{ usi: "2i6i", comment: "foo" }]);
    expect(mockAPI.searchBookMoves).toHaveBeenNthCalledWith(1, flippedSfen, "book");
    expect(mockAPI.searchBookMoves).toHaveBeenNthCalledWith(2, sfen, "book");
  });

  it("keeps the source coordinates alongside displayed moves", async () => {
    await useAppSettings().updateAppSettings({ flippedBook: true });
    const record = new Record();
    const book = new BookSessionStore("book", "server://book.db");
    const directSfen = record.position.sfen;
    const reflectedSfen = flippedSFEN(directSfen);
    const direct = { usi: "7g7f", usi2: "3c3d", comment: "direct" };
    const reflected = { usi: "3c3d", usi2: "7g7f", comment: "reflected" };
    mockAPI.searchBookMoves
      .mockResolvedValueOnce([direct])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([reflected]);

    await book.reloadBookMoves(record);
    expect(mockAPI.searchBookMoves).toHaveBeenCalledExactlyOnceWith(directSfen, "book");
    expect(book.moves).toMatchObject([
      { ...direct, source: { sfen: directSfen, usi: direct.usi, usi2: direct.usi2 } },
    ]);

    await book.reloadBookMoves(record);
    expect(mockAPI.searchBookMoves).toHaveBeenLastCalledWith(reflectedSfen, "book");
    expect(book.moves).toMatchObject([
      {
        usi: direct.usi,
        usi2: direct.usi2,
        comment: reflected.comment,
        source: { sfen: reflectedSfen, usi: reflected.usi, usi2: reflected.usi2 },
      },
    ]);
  });

  it("uses the reflected position only when a batch search finds moves there and none directly", async () => {
    await useAppSettings().updateAppSettings({ flippedBook: true });
    const record = new Record();
    const startSfen = record.position.sfen;
    const flippedStartSfen = flippedSFEN(startSfen);
    record.append(record.position.createMoveByUSI("7g7f")!);
    const emptySfen = record.position.sfen;
    const flippedEmptySfen = flippedSFEN(emptySfen);
    const direct = { usi: "8a4a", comment: "direct" };
    const reflected = { usi: "3c3d", usi2: "7g7f", comment: "reflected" };
    mockAPI.searchBookMovesBatch.mockResolvedValueOnce([
      { sfen, moves: [direct] },
      { sfen: startSfen, moves: [] },
      { sfen: emptySfen, moves: [] },
      { sfen: flippedSfen, moves: [{ usi: "4a4b", comment: "not selected" }] },
      { sfen: flippedStartSfen, moves: [reflected] },
      { sfen: flippedEmptySfen, moves: [] },
    ]);
    const book = new BookSessionStore("book", "server://book.db");

    const results = await book.searchMovesBatch([sfen, startSfen, emptySfen]);

    expect(mockAPI.searchBookMovesBatch).toHaveBeenCalledExactlyOnceWith(
      [sfen, startSfen, emptySfen, flippedSfen, flippedStartSfen, flippedEmptySfen],
      "book",
    );
    expect(results.get(sfen)).toEqual({ sfen, moves: [direct], flipped: false });
    expect(results.get(startSfen)).toEqual({
      sfen: flippedStartSfen,
      moves: [reflected],
      flipped: true,
    });
    expect(results.get(emptySfen)).toEqual({ sfen: emptySfen, moves: [], flipped: false });
  });

  it("reloads every open book after a position change", async () => {
    vi.useFakeTimers();
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    mockAPI.searchBookMoves.mockResolvedValue([{ usi: "7g7f", comment: "" }]);
    const record = new Record();
    const store = new BookStore(record);
    await store.openBook("server://first.db");
    await store.openBook("server://second.db");
    expect(mockAPI.openBookAsNewSession).toHaveBeenNthCalledWith(1, "server://first.db", {});
    expect(mockAPI.openBookAsNewSession).toHaveBeenNthCalledWith(2, "server://second.db", {});
    mockAPI.searchBookMoves.mockClear();

    record.append(record.position.createMoveByUSI("7g7f")!);
    store.onChangePosition(record);
    expect(store.books.every((book) => book.moves.length === 0)).toBe(true);

    vi.advanceTimersByTime(200);
    await vi.runAllTicks();
    await Promise.resolve();

    expect(mockAPI.searchBookMoves).toHaveBeenCalledTimes(2);
    expect(mockAPI.searchBookMoves).toHaveBeenCalledWith(record.position.sfen, "first");
    expect(mockAPI.searchBookMoves).toHaveBeenCalledWith(record.position.sfen, "second");
  });

  it("searches the replaced record after loading another record", async () => {
    vi.useFakeTimers();
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");
    mockAPI.searchBookMoves.mockClear();

    const replaced = new Record();
    replaced.append(replaced.position.createMoveByUSI("7g7f")!);
    store.onChangePosition(replaced);
    vi.advanceTimersByTime(200);
    await vi.runAllTicks();
    await Promise.resolve();

    expect(mockAPI.searchBookMoves).toHaveBeenCalledWith(replaced.position.sfen, "first");
  });

  it("ignores a search result started before the record was replaced", async () => {
    vi.useFakeTimers();
    let resolveSearch!: (moves: { usi: string; comment: string }[]) => void;
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValueOnce([]);
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");
    mockAPI.searchBookMoves.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSearch = resolve;
        }),
    );

    const reload = store.reloadBookMoves();
    store.onChangePosition(new Record());
    resolveSearch([{ usi: "7g7f", comment: "stale" }]);
    await reload;

    expect(store.books[0].moves).toEqual([]);
  });

  it("clears only the book whose latest search failed", async () => {
    const record = new Record();
    const first = new BookSessionStore("first", "server://first.db");
    const second = new BookSessionStore("second", "server://second.db");
    mockAPI.searchBookMoves.mockResolvedValue([{ usi: "7g7f", comment: "previous" }]);
    await first.reloadBookMoves(record);
    await second.reloadBookMoves(record);

    mockAPI.searchBookMoves.mockRejectedValueOnce(new Error("session expired"));
    await expect(first.reloadBookMoves(record)).rejects.toThrow("session expired");
    expect(first.moves).toEqual([]);
    expect(first.searchError).toBe(`${t.bookSearchFailed} session expired`);
    expect(second.moves).toMatchObject([{ usi: "7g7f", comment: "previous" }]);
  });

  it("keeps the latest moves when an earlier search fails", async () => {
    const record = new Record();
    const book = new BookSessionStore("first", "server://first.db");
    const earlier = Promise.withResolvers<Awaited<ReturnType<API["searchBookMoves"]>>>();
    mockAPI.searchBookMoves
      .mockReturnValueOnce(earlier.promise)
      .mockResolvedValueOnce([{ usi: "2g2f", comment: "current" }]);
    const firstReload = book.reloadBookMoves(record);
    await book.reloadBookMoves(record);

    earlier.reject(new Error("old search failed"));
    await expect(firstReload).rejects.toThrow("old search failed");
    expect(book.moves).toMatchObject([{ usi: "2g2f", comment: "current" }]);
    expect(book.searchError).toBeUndefined();
  });

  it("does not report an automatic search failure as a modal error", async () => {
    vi.useFakeTimers();
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const record = new Record();
    const store = new BookStore(record);
    const book = await store.openBook("server://first.db");
    mockAPI.searchBookMoves.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    record.append(record.position.createMoveByUSI("7g7f")!);
    store.onChangePosition(record);
    await vi.advanceTimersByTimeAsync(200);

    expect(book.moves).toEqual([]);
    expect(book.searchError).toBe(t.bookSearchFailed);
    expect(useErrorStore().errors).toEqual([]);

    mockAPI.searchBookMoves.mockResolvedValue([{ usi: "8a4a", comment: "recovered" }]);
    await store.reloadBookMoves();

    expect(book.searchError).toBeUndefined();
    expect(book.moves).toMatchObject([{ usi: "8a4a", comment: "recovered" }]);
    expect(useErrorStore().errors).toEqual([]);
  });

  it("does not report a failed refresh after a successful edit", async () => {
    const store = new BookStore(new Record());
    const book = new BookSessionStore("first", "server://first.db");
    store.books = [book];
    store.activeBookId = "first";
    mockAPI.updateBookMove.mockResolvedValue(undefined);
    mockAPI.searchBookMoves.mockRejectedValueOnce(new Error("Request timeout"));

    await store.updateMove(sfen, { usi: "8a4a", comment: "new" }, "first");

    expect(book.isUnsaved).toBe(true);
    expect(book.searchError).toBe(t.bookSearchFailed);
    expect(useErrorStore().errors).toEqual([]);
  });

  it("activates an already open book instead of opening the same path twice", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    const first = await store.openBook("server://book.db");
    await store.openBook("server://other.db");

    const reopened = await store.openBook("server://book.db");

    expect(reopened).toBe(first);
    expect(store.books).toHaveLength(2);
    expect(store.activeBookId).toBe("first");
    expect(mockAPI.openBookAsNewSession).toHaveBeenCalledTimes(2);
  });

  it("shares an in-flight open for the same path", async () => {
    let resolveOpen!: (sessionId: string) => void;
    mockAPI.openBookAsNewSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOpen = resolve;
        }),
    );
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());

    const first = store.openBook("server://books/./book.db");
    const second = store.openBook("server://books/book.db");
    resolveOpen("first");
    await Promise.all([first, second]);

    expect(mockAPI.openBookAsNewSession).toHaveBeenCalledTimes(1);
    expect(store.books).toHaveLength(1);
    expect(store.books[0].path).toBe("server://books/book.db");
  });

  it("keeps a successful concurrent open active when another open fails", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    mockAPI.searchBookMoves.mockImplementation(async (_sfen, sessionId) => {
      if (sessionId === "second") {
        throw new Error("search failed");
      }
      return [];
    });
    const store = new BookStore(new Record());

    const results = await Promise.allSettled([
      store.openBook("server://first.db"),
      store.openBook("server://second.db"),
    ]);

    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("rejected");
    expect(store.books.map((book) => book.sessionId)).toEqual(["first"]);
    expect(store.activeBookId).toBe("first");
  });

  it("requires unsaved default data to be saved or cleared before opening", async () => {
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    await store.updateMove(sfen, { usi: "8a4a", comment: "new" }, undefined);

    await expect(store.openBook("server://first.db")).rejects.toThrow();

    expect(mockAPI.openBookAsNewSession).not.toHaveBeenCalled();
  });

  it("reports when an external book session is no longer available", async () => {
    const store = new BookStore(new Record());

    await expect(
      store.updateMove(sfen, { usi: "8a4a", comment: "new" }, "missing"),
    ).rejects.toThrow(t.bookSessionIsNoLongerAvailable);
  });

  it("sends one batch and refreshes only the edited book once", async () => {
    await useAppSettings().updateAppSettings({ flippedBook: false });
    mockAPI.updateBookMoves.mockResolvedValue(undefined);
    mockAPI.searchBookMoves.mockResolvedValue([{ usi: "7g7f", comment: "" }]);
    const record = new Record();
    const store = new BookStore(record);
    const first = new BookSessionStore("first", "server://first.db");
    const second = new BookSessionStore("second", "server://second.db");
    store.books = [first, second];
    store.activeBookId = "second";
    const updates = [
      { sfen, move: { usi: "8a4a", comment: "first" } },
      { sfen, move: { usi: "8a7a", comment: "second" } },
    ];

    await store.updateMoves(updates, "first");

    expect(mockAPI.updateBookMoves).toHaveBeenCalledExactlyOnceWith(updates, "first");
    expect(mockAPI.searchBookMoves).toHaveBeenCalledExactlyOnceWith(record.position.sfen, "first");
    expect(mockAPI.updateBookMove).not.toHaveBeenCalled();
    expect(first.isUnsaved).toBe(true);
    expect(second.isUnsaved).toBe(false);
  });

  it("does not refresh or mark the book dirty after a failed or empty batch", async () => {
    const store = new BookStore(new Record());
    const book = new BookSessionStore("first", "server://first.db");
    store.books = [book];
    mockAPI.updateBookMoves.mockRejectedValueOnce(new Error("invalid batch"));

    await store.updateMoves([], "first");
    await expect(
      store.updateMoves([{ sfen, move: { usi: "8a4a", comment: "" } }], "first"),
    ).rejects.toThrow("invalid batch");

    expect(mockAPI.updateBookMoves).toHaveBeenCalledTimes(1);
    expect(mockAPI.searchBookMoves).not.toHaveBeenCalled();
    expect(book.isUnsaved).toBe(false);
  });

  it("closes only the selected session", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    const first = await store.openBook("server://first.db");
    await store.openBook("server://second.db");

    await store.closeBook(first.sessionId!);

    expect(store.books).toHaveLength(1);
    expect(store.books[0].sessionId).toBe("second");
    expect(mockAPI.closeBook).toHaveBeenCalledWith("first");
  });

  it("releases all owned sessions on unload without waiting for failures", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    mockAPI.closeBook.mockRejectedValueOnce(new Error("close failed"));
    mockAPI.closeBook.mockResolvedValueOnce(undefined);
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");
    await store.openBook("server://second.db");

    store.releaseSessionsOnUnload();
    await Promise.resolve();

    expect(mockAPI.closeBook).toHaveBeenCalledTimes(2);
    expect(mockAPI.closeBook).toHaveBeenNthCalledWith(1, "first");
    expect(mockAPI.closeBook).toHaveBeenNthCalledWith(2, "second");
  });

  it.each([false, true])(
    "releases the default session on unload (new book already closed: %s)",
    async (closed) => {
      mockAPI.clearBook.mockResolvedValue(undefined);
      mockAPI.searchBookMoves.mockResolvedValue([]);
      const store = new BookStore(new Record());
      await store.activateNewBook();
      if (closed) await store.closeNewBook();
      expect(store.isNewBookOpen).toBe(!closed);
      expect(mockAPI.closeBook).not.toHaveBeenCalled();

      store.releaseSessionsOnUnload();

      expect(mockAPI.closeBook).toHaveBeenCalledExactlyOnceWith(undefined);
    },
  );

  it("keeps a session open when closing it fails", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    mockAPI.closeBook.mockRejectedValueOnce(new Error("close failed"));
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");

    await store.closeBook("first");

    expect(store.books).toHaveLength(1);
    expect(store.activeBookId).toBe("first");
  });

  it("confirms before closing a session with unsaved changes", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");
    await store.updateMove(sfen, { usi: "8a4a", comment: "edited" }, "first");

    await store.closeBook("first");

    expect(mockAPI.closeBook).not.toHaveBeenCalled();
    expect(store.books).toHaveLength(1);
    useConfirmationStore().ok();
    await vi.waitFor(() => expect(mockAPI.closeBook).toHaveBeenCalledWith("first"));
    await vi.waitFor(() => expect(store.books).toHaveLength(0));
  });

  it.each([
    ["server://book.sbk", "sbk"],
    ["server://book.bin", "apery"],
    ["server://book.ybb", "ybb"],
  ])("sends the format of the opened book when resetting it (%s)", async (path, format) => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    mockAPI.resetBook.mockResolvedValue(undefined);
    const store = new BookStore(new Record());
    await store.openBook(path);

    store.reset();
    useConfirmationStore().ok();

    await vi.waitFor(() => expect(mockAPI.resetBook).toHaveBeenCalledWith("first", format));
    expect(mockAPI.clearBook).not.toHaveBeenCalled();
    expect(store.books).toHaveLength(1);
  });

  it("rejects saving over another open book", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    mockAPI.showSaveBookDialog.mockResolvedValue("server://books/../second.db");
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");
    await store.openBook("server://second.db");
    store.setActiveBook("first");

    await store.saveBookFileAs();

    expect(mockAPI.saveBook).not.toHaveBeenCalled();
    expect(store.books.map((book) => book.path)).toEqual([
      "server://first.db",
      "server://second.db",
    ]);
  });

  it("can reinitialize a new book without requesting a preserved file target", async () => {
    await useAppSettings().updateAppSettings({ defaultBookFormat: "sbk" });
    mockAPI.clearBook.mockResolvedValue(undefined);
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    await store.activateNewBook();
    store.activeBook.markUnsaved();
    mockAPI.clearBook.mockClear();

    store.reset();
    useConfirmationStore().ok();

    await vi.waitFor(() => expect(store.hasUnsavedBooks).toBe(false));
    expect(mockAPI.clearBook).toHaveBeenCalledWith(undefined, "sbk");
    expect(mockAPI.resetBook).not.toHaveBeenCalled();
  });

  it("keeps a file-bound book intact when its reset fails after expiry", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("expired");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    mockAPI.resetBook.mockRejectedValueOnce(new Error(t.serverBookSessionExpired));
    const store = new BookStore(new Record());
    await store.openBook("server://expired.db");

    store.reset();
    useConfirmationStore().ok();

    await vi.waitFor(() =>
      expect(useErrorStore().errors).toEqual([{ message: t.serverBookSessionExpired, count: 1 }]),
    );
    expect(store.path).toBe("server://expired.db");
    expect(store.hasUnsavedBooks).toBe(false);
    expect(mockAPI.clearBook).not.toHaveBeenCalled();
  });

  it.each(["expired", "available"])(
    "refreshes only the book whose save failed (%s session)",
    async (state) => {
      const record = new Record();
      const store = new BookStore(record).reactive;
      const previous = { usi: "7g7f", comment: "previous" };
      const current = { usi: "2g2f", comment: "current" };
      mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
      mockAPI.searchBookMoves.mockReset().mockResolvedValue([previous]);
      const first = await store.openBook("server://first.db");
      const second = await store.openBook("server://second.db");
      first.markUnsaved();
      store.setActiveBook("first");
      mockAPI.searchBookMoves.mockClear();
      mockAPI.showSaveBookDialog.mockResolvedValue("server://first.db");
      const saveError = state === "expired" ? t.serverBookSessionExpired : "save failed";
      mockAPI.saveBook.mockRejectedValueOnce(new Error(saveError));
      if (state === "expired") {
        mockAPI.searchBookMoves.mockRejectedValueOnce(new Error(saveError));
      } else {
        mockAPI.searchBookMoves.mockResolvedValueOnce([current]);
      }

      await store.saveBookFileAs();

      expect(mockAPI.searchBookMoves.mock.calls).toEqual([[record.position.sfen, "first"]]);
      expect(mockAPI.clearBook).not.toHaveBeenCalled();
      expect(first.moves.map(({ usi, comment }) => ({ usi, comment }))).toEqual(
        state === "expired" ? [] : [current],
      );
      expect(first.isUnsaved).toBe(true);
      expect(second.moves).toMatchObject([previous]);
      expect(useErrorStore().errors).toEqual([{ message: saveError, count: 1 }]);
    },
  );

  it("promotes the default session after saving it", async () => {
    mockAPI.saveBook.mockResolvedValue(true);
    mockAPI.showSaveBookDialog.mockResolvedValue("server://new.db");
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("promoted");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());

    await store.activateNewBook();
    await store.saveBookFileAs();

    expect(mockAPI.saveBook).toHaveBeenCalledWith("server://new.db", undefined, false);
    expect(mockAPI.clearBook).toHaveBeenLastCalledWith(undefined, "yane2016");
    expect(mockAPI.resetBook).not.toHaveBeenCalled();
    expect(store.activeBookId).toBe("promoted");
    expect(store.path).toBe("server://new.db");
  });

  it("initializes the default session with the configured format before the first edit", async () => {
    await useAppSettings().updateAppSettings({ defaultBookFormat: "sbk" });
    mockAPI.clearBook.mockResolvedValue(undefined);
    mockAPI.updateBookMove.mockResolvedValue(undefined);
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());

    await store.updateMove(sfen, { usi: "7g7f", comment: "" }, undefined);

    expect(mockAPI.clearBook).toHaveBeenCalledWith(undefined, "sbk");
    expect(mockAPI.updateBookMove).toHaveBeenCalledWith(
      sfen,
      { usi: "7g7f", comment: "" },
      undefined,
    );

    mockAPI.clearBook.mockClear();
    await store.updateMove(sfen, { usi: "2g2f", comment: "" }, undefined);
    expect(mockAPI.clearBook).not.toHaveBeenCalled();
  });

  it("does not initialize the format for file-bound sessions", async () => {
    await useAppSettings().updateAppSettings({ defaultBookFormat: "sbk" });
    mockAPI.clearBook.mockResolvedValue(undefined);
    mockAPI.updateBookMove.mockResolvedValue(undefined);
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const book = new BookSessionStore("book", "server://book.db");

    await book.updateMove(sfen, { usi: "7g7f", comment: "" });

    expect(mockAPI.clearBook).not.toHaveBeenCalled();
  });

  it("uses the configured format extension for a new book", async () => {
    await useAppSettings().updateAppSettings({ defaultBookFormat: "apery" });
    mockAPI.showSaveBookDialog.mockResolvedValue("server://new_book.bin");
    mockAPI.saveBook.mockResolvedValue(true);
    const session = new BookSessionStore();

    const path = await session.saveBookFileAs(() => undefined);

    expect(mockAPI.clearBook).toHaveBeenCalledWith(undefined, "apery");
    expect(mockAPI.showSaveBookDialog).toHaveBeenCalledWith("new_book.bin");
    expect(mockAPI.saveBook).toHaveBeenCalledWith("server://new_book.bin", undefined, false);
    expect(path).toBe("server://new_book.bin");
  });

  it("keeps unsaved edits and the original path when overwrite is cancelled", async () => {
    const session = new BookSessionStore("book", "server://current.db");
    session.markUnsaved();
    useToastStore().clear();
    mockAPI.showSaveBookDialog.mockResolvedValue("server://other.db");
    mockAPI.saveBook.mockResolvedValue(false);
    await expect(session.saveBookFileAs(() => undefined)).resolves.toBeUndefined();
    expect(session.path).toBe("server://current.db");
    expect(session.isUnsaved).toBe(true);
    expect(useToastStore().toasts).toHaveLength(0);
  });

  it("only silently overwrites the book already bound to the session", async () => {
    const session = new BookSessionStore("book", "server://books/current.db");
    mockAPI.showSaveBookDialog
      .mockResolvedValueOnce("server://books/./current.db")
      .mockResolvedValueOnce("server://books/other.db");
    mockAPI.saveBook.mockResolvedValue(true);

    await session.saveBookFileAs(() => undefined);
    expect(mockAPI.saveBook).toHaveBeenNthCalledWith(1, "server://books/current.db", "book", true);
    await session.saveBookFileAs(() => undefined);
    expect(mockAPI.saveBook).toHaveBeenNthCalledWith(2, "server://books/other.db", "book", false);
  });

  it("keeps the initialized format when the default setting changes", async () => {
    await useAppSettings().updateAppSettings({ defaultBookFormat: "sbk" });
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const session = new BookSessionStore();
    await session.updateMove(sfen, { usi: "7g7f", comment: "" });

    await useAppSettings().updateAppSettings({ defaultBookFormat: "apery" });
    mockAPI.showSaveBookDialog.mockResolvedValue("");
    await session.saveBookFileAs(() => undefined);

    expect(session.format).toBe("sbk");
    expect(mockAPI.showSaveBookDialog).toHaveBeenCalledWith("new_book.sbk");
  });

  it("waits for in-flight default format initialization before updating", async () => {
    await useAppSettings().updateAppSettings({ defaultBookFormat: "sbk" });
    let resolveClear!: () => void;
    mockAPI.clearBook.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        }),
    );
    const session = new BookSessionStore();

    const first = session.updateMove(sfen, { usi: "7g7f", comment: "" });
    await vi.waitFor(() => expect(mockAPI.clearBook).toHaveBeenCalledOnce());
    const second = session.updateMove(sfen, { usi: "2g2f", comment: "" });
    await Promise.resolve();
    expect(mockAPI.updateBookMove).not.toHaveBeenCalled();

    resolveClear();
    await Promise.all([first, second]);
    expect(mockAPI.updateBookMove).toHaveBeenCalledTimes(2);
  });

  it("retries default format initialization after a failure", async () => {
    await useAppSettings().updateAppSettings({ defaultBookFormat: "sbk" });
    mockAPI.clearBook.mockRejectedValueOnce(new Error("clear failed")).mockResolvedValueOnce();
    const session = new BookSessionStore();

    await expect(session.updateMove(sfen, { usi: "7g7f", comment: "" })).rejects.toThrow(
      "clear failed",
    );
    await session.updateMove(sfen, { usi: "2g2f", comment: "" });

    expect(mockAPI.clearBook).toHaveBeenCalledTimes(2);
    expect(mockAPI.updateBookMove).toHaveBeenCalledOnce();
  });

  it("activates the new book session while other books are open", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const record = new Record();
    const store = new BookStore(record);
    await store.openBook("server://first.db");

    await store.activateNewBook();

    expect(store.activeBookId).toBeUndefined();
    expect(store.isNewBookOpen).toBe(true);
    expect(store.activeBook).toBe(store.newBook);
    await store.updateMove(sfen, { usi: "7g7f", comment: "" }, store.activeBookId);
    expect(mockAPI.updateBookMove).toHaveBeenCalledWith(
      sfen,
      { usi: "7g7f", comment: "" },
      undefined,
    );
  });

  it("edits the new book while a file-backed book is active", async () => {
    await useAppSettings().updateAppSettings({ flippedBook: false });
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const record = new Record();
    const store = new BookStore(record);
    const first = await store.openBook("server://first.db");
    await store.activateNewBook();
    store.setActiveBook("first");
    mockAPI.searchBookMoves.mockClear();

    const sessionId = store.newBook.sessionId;
    const move = { usi: "7g7f", comment: "new" };
    await store.updateMove(sfen, move, sessionId);
    store.removeMove(sfen, "2g2f", sessionId);
    store.updateMoveOrder(sfen, move.usi, 0, sessionId);

    expect(mockAPI.updateBookMove).toHaveBeenCalledExactlyOnceWith(sfen, move, undefined);
    await vi.waitFor(() => expect(mockAPI.searchBookMoves).toHaveBeenCalledTimes(3));
    expect(mockAPI.removeBookMove).toHaveBeenCalledExactlyOnceWith(sfen, "2g2f", undefined);
    expect(mockAPI.updateBookMoveOrder).toHaveBeenCalledExactlyOnceWith(
      sfen,
      move.usi,
      0,
      undefined,
    );
    expect(mockAPI.searchBookMoves.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [record.position.sfen, undefined]),
    );
    expect(store.newBook.isUnsaved).toBe(true);
    expect(first.isUnsaved).toBe(false);
  });

  it("searches and imports in the new book while a file-backed book is active", async () => {
    await useAppSettings().updateAppSettings({ flippedBook: false });
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    mockAPI.searchBookMovesBatch.mockResolvedValueOnce([{ sfen, moves: [] }]);
    mockAPI.importBookMoves.mockResolvedValueOnce({
      successFileCount: 1,
      errorFileCount: 0,
      skippedFileCount: 0,
      entryCount: 1,
      duplicateCount: 0,
    });
    const record = new Record();
    const store = new BookStore(record);
    const first = await store.openBook("server://first.db");
    await store.activateNewBook();
    const sessionId = store.activeBookId;
    store.setActiveBook("first");
    mockAPI.searchBookMoves.mockClear();

    await store.searchMovesBatch([sfen], sessionId);
    const settings = defaultBookImportSettings();
    store.importBookMoves(settings, sessionId);

    expect(mockAPI.searchBookMovesBatch).toHaveBeenCalledExactlyOnceWith([sfen], undefined);
    await vi.waitFor(() =>
      expect(mockAPI.searchBookMoves).toHaveBeenCalledExactlyOnceWith(
        record.position.sfen,
        undefined,
      ),
    );
    expect(mockAPI.importBookMoves).toHaveBeenCalledExactlyOnceWith(settings, undefined);
    expect(store.newBook.isUnsaved).toBe(true);
    expect(first.isUnsaved).toBe(false);
  });

  it("closes the new book session and returns to the previously active book", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");
    await store.openBook("server://second.db");
    store.setActiveBook("first");

    await store.activateNewBook();
    expect(store.activeBookId).toBeUndefined();

    await store.closeNewBook();
    expect(store.isNewBookOpen).toBe(false);
    expect(store.activeBookId).toBe("first");
    expect(mockAPI.clearBook).toHaveBeenLastCalledWith(undefined, "yane2016");
  });

  it("confirms before discarding an unsaved new book", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");
    await store.activateNewBook();
    await store.updateMove(sfen, { usi: "7g7f", comment: "" }, undefined);
    mockAPI.clearBook.mockClear();

    await store.closeNewBook();

    expect(store.isNewBookOpen).toBe(true);
    expect(mockAPI.clearBook).not.toHaveBeenCalled();
    useConfirmationStore().ok();
    await vi.waitFor(() => expect(store.isNewBookOpen).toBe(false));
    expect(mockAPI.clearBook).toHaveBeenCalledWith(undefined, "yane2016");
  });

  it("reloads the open new book after a position change", async () => {
    vi.useFakeTimers();
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([{ usi: "7g7f", comment: "" }]);
    const record = new Record();
    const store = new BookStore(record);
    await store.openBook("server://first.db");
    await store.activateNewBook();
    expect(store.newBook.moves).toHaveLength(1);
    mockAPI.searchBookMoves.mockClear();

    record.append(record.position.createMoveByUSI("7g7f")!);
    store.onChangePosition(record);
    expect(store.newBook.moves).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);

    expect(mockAPI.searchBookMoves).toHaveBeenCalledWith(record.position.sfen, undefined);
  });

  it("blocks opening a book while the new book session has unsaved changes", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");

    await store.activateNewBook();
    await store.updateMove(sfen, { usi: "7g7f", comment: "" }, undefined);

    await expect(store.openBook("server://second.db")).rejects.toThrow();
    expect(mockAPI.openBookAsNewSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    { entryCount: 1, duplicateCount: 0, unsaved: true },
    { entryCount: 0, duplicateCount: 1, unsaved: true },
    { entryCount: 0, duplicateCount: 0, unsaved: false },
    { entryCount: undefined, duplicateCount: undefined, unsaved: true },
  ])(
    "tracks unsaved imports with $entryCount new and $duplicateCount duplicate moves",
    async ({ entryCount, duplicateCount, unsaved }) => {
      mockAPI.importBookMoves.mockResolvedValue({
        successFileCount: 1,
        errorFileCount: 0,
        skippedFileCount: 0,
        entryCount,
        duplicateCount,
      });
      const book = new BookSessionStore("first", "server://first.db");

      await book.importBookMoves(defaultBookImportSettings());

      expect(book.isUnsaved).toBe(unsaved);
    },
  );

  it("updates the session captured by an edit dialog", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");
    await store.openBook("server://second.db");

    await store.updateMove(sfen, { usi: "8a4a", comment: "edited" }, "first");

    expect(mockAPI.updateBookMove).toHaveBeenCalledWith(
      sfen,
      { usi: "8a4a", comment: "edited" },
      "first",
    );
  });

  it("notifies reactive observers when a book is opened", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([{ usi: "7g7f", comment: "" }]);
    const store = new BookStore(new Record()).reactive;
    let observedMoves = 0;
    const runner = effect(() => {
      observedMoves = store.books.reduce((sum, book) => sum + book.moves.length, 0);
    });

    await store.openBook("server://book.db");

    expect(store.books[0].moves).toHaveLength(1);
    expect(observedMoves).toBe(1);
    runner.effect.stop();
  });

  it("updates the path after saving a book file as", async () => {
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    mockAPI.showSaveBookDialog.mockResolvedValue("/tmp/renamed.db");
    const store = new BookStore(new Record());
    await store.openBook("server://first.db");
    mockAPI.showSaveBookDialog.mockClear();

    await store.saveBookFileAs();

    expect(store.activeBook.path).toBe("/tmp/renamed.db");
    expect(mockAPI.showSaveBookDialog).toHaveBeenCalledWith("first.db");
  });

  it("edits only the active session", async () => {
    await useAppSettings().updateAppSettings({ flippedBook: false });
    mockAPI.openBookAsNewSession.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    mockAPI.searchBookMoves.mockResolvedValue([]);
    const record = new Record();
    const store = new BookStore(record);
    await store.openBook("server://book.db");
    await store.openBook("server://other.db");
    store.setActiveBook("first");
    mockAPI.searchBookMoves.mockClear();

    store.removeMove(sfen, "8a4a", store.activeBookId);
    await vi.waitFor(() =>
      expect(mockAPI.removeBookMove).toHaveBeenCalledWith(sfen, "8a4a", "first"),
    );
    await vi.waitFor(() => expect(mockAPI.searchBookMoves).toHaveBeenCalledTimes(1));

    const positionSfen = record.position.sfen;
    expect(mockAPI.searchBookMoves).toHaveBeenCalledWith(positionSfen, "first");
  });
});
