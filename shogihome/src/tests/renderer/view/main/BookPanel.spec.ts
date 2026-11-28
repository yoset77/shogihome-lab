import { shallowMount } from "@vue/test-utils";
import { Record } from "tsshogi";
import { beforeEach, vi } from "vitest";
import { nextTick } from "vue";
import BookPanel from "@/renderer/view/main/BookPanel.vue";
import BookComparisonColumn from "@/renderer/view/main/BookComparisonColumn.vue";
import BookMoveDialog from "@/renderer/view/dialog/BookMoveDialog.vue";

const { existingBook, newBook, storeMock, confirmationShowMock, bookStoreMock } = vi.hoisted(() => {
  const sfen = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1";
  const existingBook = {
    sessionId: "existing",
    path: "server://existing.db",
    format: "yane2016" as const,
    moves: [
      {
        usi: "7g7f",
        usi2: "3c3d",
        comment: "existing",
        repetition: 0,
        source: { sfen: sfen.replace(" b ", " w "), usi: "3c3d", usi2: "7g7f" },
      },
    ],
    closing: false,
    isUnsaved: false,
  };
  const newBook = {
    sessionId: undefined,
    path: undefined,
    format: "yane2016" as const,
    moves: [
      {
        usi: "7g7f",
        usi2: "3c3d",
        comment: "new",
        repetition: 0,
        source: { sfen, usi: "7g7f", usi2: "3c3d" },
      },
    ],
    closing: false,
    isUnsaved: false,
  };
  const confirmationShowMock = vi.fn();
  return {
    existingBook,
    newBook,
    storeMock: {
      appState: "normal",
      isMovableByUser: true,
      record: undefined as unknown as Record,
      showAddBookMovesDialog: vi.fn(),
      doGameMove: vi.fn(),
    },
    confirmationShowMock,
    bookStoreMock: {
      hasActiveBook: true,
      books: [existingBook],
      activeBookId: "existing" as string | undefined,
      isNewBookOpen: true,
      newBook,
      setActiveBook: vi.fn(),
      activateNewBook: vi.fn(),
      closeBook: vi.fn(),
      closeNewBook: vi.fn(),
      reset: vi.fn(),
      openBookFile: vi.fn(),
      saveBookFileAs: vi.fn(),
      reloadBookMoves: vi.fn(),
      removeMove: vi.fn(),
      updateMoveOrder: vi.fn(),
      updateMove: vi.fn(),
    },
  };
});

vi.mock("@/renderer/store", () => ({
  useStore: () => storeMock,
}));
vi.mock("@/renderer/store/book", () => ({
  useBookStore: () => bookStoreMock,
}));
vi.mock("@/renderer/store/settings", () => ({
  useAppSettings: () => ({ flippedBook: false, updateAppSettings: vi.fn() }),
}));
vi.mock("@/renderer/store/confirm", () => ({
  useConfirmationStore: () => ({ show: confirmationShowMock }),
}));
vi.mock("@/renderer/store/error", () => ({
  useErrorStore: () => ({ add: vi.fn() }),
}));

describe("BookPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.record = new Record();
    storeMock.appState = "normal";
  });

  it.each([existingBook, newBook])(
    "edits the original move and preserves the reply ($path)",
    async (book) => {
      const wrapper = shallowMount(BookPanel);
      const columns = wrapper.findAllComponents(BookComparisonColumn);
      const move = storeMock.record.position.createMoveByUSI("7g7f")!;
      const bookMove = book.moves[0];

      columns[book === existingBook ? 0 : 1].vm.$emit("edit", book, move, bookMove);
      await nextTick();
      const dialog = wrapper.getComponent(BookMoveDialog);
      expect(dialog.props("comment")).toBe(bookMove.comment);

      dialog.vm.$emit("ok", { comment: "updated" });
      const { sfen, usi, usi2 } = bookMove.source;
      await vi.waitFor(() =>
        expect(bookStoreMock.updateMove).toHaveBeenCalledWith(
          sfen,
          { usi, usi2, comment: "updated" },
          book.sessionId,
        ),
      );
      wrapper.unmount();
    },
  );

  it("submits a selected book move to the server-owned game", () => {
    storeMock.appState = "game";
    const wrapper = shallowMount(BookPanel);
    const move = storeMock.record.position.createMoveByUSI("7g7f")!;
    wrapper.findAllComponents(BookComparisonColumn)[0].vm.$emit("play", move);
    expect(storeMock.doGameMove).toHaveBeenCalledWith(move);
    wrapper.unmount();
  });

  it("removes a reflected move from its original position", () => {
    const wrapper = shallowMount(BookPanel);
    const columns = wrapper.findAllComponents(BookComparisonColumn);
    const move = storeMock.record.position.createMoveByUSI("7g7f")!;

    const bookMove = existingBook.moves[0];
    columns[0].vm.$emit("remove", existingBook, move, bookMove);
    const confirmation = confirmationShowMock.mock.calls[0][0] as { onOk: () => void };
    confirmation.onOk();

    expect(bookStoreMock.removeMove).toHaveBeenCalledWith(
      bookMove.source.sfen,
      "3c3d",
      existingBook.sessionId,
    );
    wrapper.unmount();
  });

  it("orders a reflected move in its original position", () => {
    const wrapper = shallowMount(BookPanel);
    const columns = wrapper.findAllComponents(BookComparisonColumn);
    const bookMove = existingBook.moves[0];
    columns[0].vm.$emit("order", existingBook, bookMove, 0);

    expect(bookStoreMock.updateMoveOrder).toHaveBeenCalledWith(
      bookMove.source.sfen,
      "3c3d",
      0,
      existingBook.sessionId,
    );
    wrapper.unmount();
  });
});
