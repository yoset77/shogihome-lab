import { flushPromises, mount } from "@vue/test-utils";
import { Record } from "tsshogi";
import { RectSize } from "@/common/assets/geometry";
import { t } from "@/common/i18n";
import api from "@/renderer/ipc/api";
import * as books from "@/renderer/store/book";
import { useErrorStore } from "@/renderer/store/error";
import BookPanel from "@/renderer/view/main/BookPanel.vue";
import BookPane from "@/renderer/view/tab/BookPane.vue";

const record = new Record();
vi.mock("@/renderer/store", () => ({
  useStore: () => ({ record, isMovableByUser: true }),
}));

describe("book search failures", () => {
  beforeEach(() => {
    vi.spyOn(books, "useBookStore").mockReturnValue(new books.BookStore(record).reactive);
    vi.spyOn(api, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    useErrorStore().clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["desktop", "mobile"])("retries only the failed new book on %s", async (layout) => {
    const store = books.useBookStore();
    vi.spyOn(api, "openBookAsNewSession").mockResolvedValue("existing");
    vi.spyOn(api, "clearBook").mockResolvedValue();
    const move = { usi: "7g7f", comment: "existing" };
    const search = vi.spyOn(api, "searchBookMoves").mockResolvedValue([move]);
    const existing = await store.openBook("server://existing.db");
    await store.activateNewBook();
    search.mockRejectedValue(new TypeError("Offline"));
    await expect(store.activeBook.reloadBookMoves(record)).rejects.toThrow("Offline");
    if (layout === "desktop") store.setActiveBook("existing");
    search.mockClear();

    const wrapper =
      layout === "desktop"
        ? mount(BookPanel)
        : mount(BookPane, { props: { size: new RectSize(360, 240) } });
    try {
      await wrapper.get(".search-failed button").trigger("click");
      await flushPromises();

      expect(search).toHaveBeenCalledExactlyOnceWith(record.position.sfen, undefined);
      expect(store.activeBook).toBe(store.newBook);
      expect(store.newBook.searchError).toBe(t.bookSearchFailed);
      expect(existing.moves).toMatchObject([move]);
      expect(useErrorStore().errors).toEqual([]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    [410, t.serverBookSessionExpired, `${t.bookSearchFailed} ${t.serverBookSessionExpired}`],
    [429, "rate limited", t.bookSearchFailed],
    [503, "upstream unavailable", t.bookSearchFailed],
  ] as const)("shows the appropriate inline message for HTTP %i", async (status, body, message) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status })));
    const store = books.useBookStore();
    store.books = [new books.BookSessionStore("existing", "server://existing.db")];
    store.setActiveBook("existing");
    await store.reloadBookMoves();

    const wrapper = mount(BookPanel);
    try {
      expect(wrapper.get(".search-failed div").text()).toBe(message);
      expect(useErrorStore().errors).toEqual([]);
    } finally {
      wrapper.unmount();
    }
  });
});
