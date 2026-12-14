import { mount, shallowMount } from "@vue/test-utils";
import { Record } from "tsshogi";
import { vi } from "vitest";
import { t } from "@/common/i18n";
import BookComparisonColumn from "@/renderer/view/main/BookComparisonColumn.vue";
import BookView from "@/renderer/view/primitive/BookView.vue";

vi.mock("@/renderer/store", () => ({
  useStore: () => ({
    record: new Record(),
    isMovableByUser: true,
  }),
}));

describe("BookComparisonColumn", () => {
  it("closes an inactive column", async () => {
    const wrapper = shallowMount(BookComparisonColumn, {
      props: {
        book: {
          sessionId: "first",
          path: "server://first.db",
          format: "yane2016",
          moves: [],
          closing: false,
          isUnsaved: false,
          searchError: undefined,
        },
        active: false,
      },
    });

    const closeButton = wrapper.get("header button");
    await closeButton.trigger("click");

    expect(wrapper.emitted("close")).toEqual([["first"]]);
    expect(wrapper.emitted("activate")).toBeUndefined();
    wrapper.unmount();
  });

  it("activates the column when its content is clicked", async () => {
    const wrapper = shallowMount(BookComparisonColumn, {
      props: {
        book: {
          sessionId: "first",
          path: "server://first.db",
          format: "yane2016",
          moves: [],
          closing: false,
          isUnsaved: false,
          searchError: undefined,
        },
        active: false,
      },
    });

    await wrapper.get("section").trigger("click");

    expect(wrapper.emitted("activate")).toEqual([["first"]]);
    wrapper.unmount();
  });

  it("emits an undefined session ID for a new book", async () => {
    const wrapper = shallowMount(BookComparisonColumn, {
      props: {
        book: {
          sessionId: undefined,
          path: undefined,
          format: "yane2016",
          moves: [],
          closing: false,
          isUnsaved: false,
          searchError: undefined,
        },
        active: false,
      },
    });

    await wrapper.get("section").trigger("click");
    await wrapper.get("header button").trigger("click");

    expect(wrapper.emitted("activate")).toEqual([[undefined]]);
    expect(wrapper.emitted("close")).toEqual([[undefined]]);
    wrapper.unmount();
  });

  it("includes its book session in row operation events", () => {
    const book = {
      sessionId: undefined,
      path: undefined,
      format: "yane2016" as const,
      moves: [],
      closing: false,
      isUnsaved: false,
      searchError: undefined,
    };
    const position = new Record().position;
    const move = position.createMoveByUSI("7g7f")!;
    const bookMove = { usi: move.usi, comment: "", source: { sfen: position.sfen, usi: move.usi } };
    const wrapper = shallowMount(BookComparisonColumn, {
      props: { book, active: false },
    });
    const bookView = wrapper.getComponent(BookView);

    bookView.vm.$emit("edit", move, bookMove);
    bookView.vm.$emit("remove", move, bookMove);
    bookView.vm.$emit("order", bookMove, 1);
    bookView.vm.$emit("retry");

    expect(wrapper.emitted("retry")).toEqual([[book]]);
    expect(wrapper.emitted("edit")).toEqual([[book, move, bookMove]]);
    expect(wrapper.emitted("remove")).toEqual([[book, move, bookMove]]);
    expect(wrapper.emitted("order")).toEqual([[book, bookMove, 1]]);
    wrapper.unmount();
  });

  it("passes the search failure state to BookView", () => {
    const wrapper = shallowMount(BookComparisonColumn, {
      props: {
        book: {
          sessionId: "first",
          path: "server://first.db",
          format: "yane2016",
          moves: [],
          closing: false,
          isUnsaved: false,
          searchError: "failed",
        },
        active: true,
      },
    });

    expect(wrapper.getComponent(BookView).props("searchError")).toBe("failed");
    wrapper.unmount();
  });

  it("shows the search failure inline in BookView and emits retry", async () => {
    const wrapper = mount(BookView, {
      props: {
        position: new Record().position,
        moves: [],
        searchError: `${t.bookSearchFailed} session expired`,
      },
    });

    expect(wrapper.text()).toContain("session expired");
    expect(wrapper.find("table").exists()).toBe(false);
    await wrapper.get(".search-failed button").trigger("click");
    expect(wrapper.emitted("retry")).toEqual([[]]);
    wrapper.unmount();
  });
});
