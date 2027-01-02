import { flushPromises, shallowMount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { Color, Position, Square } from "tsshogi";
import { t } from "@/common/i18n";
import { getStrategyName } from "@/common/kifu/strategy";
import { useServerKifuStore } from "@/renderer/store/serverKifu";
import ServerKifuDialog from "@/renderer/view/dialog/ServerKifuDialog.vue";
import { useErrorStore } from "@/renderer/store/error";
import BoardView from "@/renderer/view/primitive/BoardView.vue";
import ComboBox from "@/renderer/view/primitive/ComboBox.vue";
import ToggleButton from "@/renderer/view/primitive/ToggleButton.vue";

const { searchServerKifu, countServerKifu } = vi.hoisted(() => ({
  searchServerKifu: vi.fn(async () => []),
  countServerKifu: vi.fn(async () => 0),
}));
vi.mock("@/renderer/ipc/api", () => ({
  default: {
    listServerKifu: vi.fn(async () => []),
    getServerKifuIndexStatus: vi.fn(async () => ({ total: 0, indexed: 0, isIndexing: false })),
    searchServerKifu,
    countServerKifu,
  },
}));
const closeModalDialog = vi.hoisted(() => vi.fn());
const openRecord = vi.hoisted(() => vi.fn());
const showBatchAnalysisDialog = vi.hoisted(() => vi.fn());
vi.mock("@/renderer/store", () => ({
  useStore: () => ({
    closeModalDialog,
    openRecord,
    showBatchAnalysisDialog,
    setOnPasteHandler: vi.fn(),
    dequeuePendingPasteData: vi.fn(),
  }),
}));
vi.mock("@/renderer/store/busy", () => ({
  useBusyState: () => ({ retain: vi.fn(), release: vi.fn() }),
}));

const mountDialog = ({ stubComboBox = true } = {}) =>
  shallowMount(ServerKifuDialog, {
    global: {
      stubs: {
        ComboBox: stubComboBox,
        DialogFrame: {
          setup: () => ({ dialog: ref<HTMLDialogElement>() }),
          template: '<dialog ref="dialog"><slot /></dialog>',
        },
      },
    },
  });

describe("ServerKifuDialog search result behavior", () => {
  let resizeSearchPreview: ResizeObserverCallback;
  const observe = vi.fn();
  const disconnect = vi.fn();

  beforeEach(() => {
    observe.mockClear();
    disconnect.mockClear();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeSearchPreview = callback;
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    const state = useServerKifuStore();
    state.activeTab.value = "results";
    state.player1.value = "";
    state.player2.value = "";
    state.isStrictTurn.value = false;
    state.searchStrategy.value = "";
    state.searchOutcome.value = "";
    state.lastExecutedSearch.value = { sfen: state.searchRecord.value.position.sfen };
    state.sfenExportJob.value = undefined;
    state.searchResultCount.value = 4;
    state.searchResults.value = ["☗７六歩", "投了", "", null].map((next_move, id) => ({
      id,
      file_path: `${id}.kif`,
      mtime: 1,
      size: 1,
      indexed_at: 1,
      next_move,
      matched_is_variation: id === 2,
    }));
    closeModalDialog.mockReset();
    openRecord.mockReset();
    showBatchAnalysisDialog.mockReset();
    searchServerKifu.mockClear();
    countServerKifu.mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    const state = useServerKifuStore();
    state.searchResults.value = [];
    state.searchResultCount.value = 0;
    state.lastExecutedSearch.value = undefined;
    state.sfenExportJob.value = undefined;
    state.keyword.value = "";
    state.player1.value = "";
    state.player2.value = "";
    state.isStrictTurn.value = false;
    state.searchByPosition.value = true;
    state.searchYear.value = "";
    state.searchMonth.value = "";
    state.searchStrategy.value = "";
    state.searchOutcome.value = "";
    state.keywordHistory.value = [];
    state.playerHistory.value = [];
    state.searchRecord.value.clear(new Position());
  });

  it("keeps the mobile board at its preferred size unless the preview is narrower", async () => {
    vi.stubGlobal("innerWidth", 400);
    useServerKifuStore().activeTab.value = "search";
    const wrapper = mountDialog();
    await flushPromises();
    expect(observe).toHaveBeenCalledWith(wrapper.get(".search-preview").element);
    const board = wrapper.findComponent(BoardView);

    for (const [width, expected] of [
      [350, 350],
      [370, 360],
    ]) {
      resizeSearchPreview(
        [{ contentRect: { width } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await wrapper.vm.$nextTick();
      expect(board.props("maxSize")).toMatchObject({ width: expected, height: expected });
    }

    wrapper.unmount();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it.each([
    [599, 599 * 0.9],
    [600, 540],
    [601, 300.5],
  ])("uses the expected search board size at the %ipx breakpoint", async (width, expected) => {
    vi.stubGlobal("innerWidth", width);
    vi.stubGlobal("innerHeight", 800);
    useServerKifuStore().activeTab.value = "search";
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.findComponent(BoardView).props("maxSize")).toMatchObject({
      width: expected,
      height: expected,
    });
    wrapper.unmount();
  });

  it("keeps the search panel mounted but disables it outside the search tab", async () => {
    useServerKifuStore().activeTab.value = "list";
    const wrapper = mountDialog();
    await flushPromises();
    const panel = wrapper.get(".search-tab");
    const board = wrapper.findComponent(BoardView);
    const tabs = wrapper.findAll(".tab-item");

    expect(panel.attributes("inert")).toBeDefined();
    expect(board.props("allowEdit")).toBe(false);
    expect(board.props("allowMove")).toBe(false);

    await tabs[1].trigger("click");
    expect(wrapper.get(".search-tab").element).toBe(panel.element);
    expect(panel.attributes("inert")).toBeUndefined();
    expect(board.props("allowEdit")).toBe(true);
    expect(board.props("allowMove")).toBe(true);

    await tabs[2].trigger("click");
    expect(wrapper.get(".search-tab").element).toBe(panel.element);
    expect(panel.attributes("inert")).toBeDefined();
    expect(board.props("allowEdit")).toBe(false);
    expect(board.props("allowMove")).toBe(false);
    wrapper.unmount();
  });

  it("applies the entire capture sequence to the search position", async () => {
    const state = useServerKifuStore();
    state.activeTab.value = "search";
    state.searchRecord.value.clear(new Position());
    const wrapper = mountDialog();
    await flushPromises();
    const board = wrapper.findComponent(BoardView);
    expect(board.props("ghostTeleportTarget")).toBe(wrapper.find("dialog").element);
    const from = new Square(8, 8);
    const to = new Square(8, 3);

    board.vm.$emit("edit", [{ move: { from: to, to: Color.BLACK } }, { move: { from, to } }]);
    await wrapper.vm.$nextTick();

    const expectedSFEN = "lnsgkgsnl/1r5b1/pBppppppp/9/9/9/PPPPPPPPP/7R1/LNSGKGSNL b P 1";
    expect(state.searchRecord.value.position.sfen).toBe(expectedSFEN);
    expect(board.props("position").sfen).toBe(expectedSFEN);
    wrapper.unmount();
  });

  it("shows moves, special endings, absent continuations and unavailable data separately", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    const rows = wrapper.findAll(".next-move");
    expect(rows.map((row) => row.text())).toEqual([
      `${t.nextMoves}: ☗７六歩`,
      `${t.nextMoves}: 投了`,
      `${t.nextMoves}: ${t.kifuNoContinuation} (${t.kifuVariation})`,
      `${t.nextMoves}: ${t.kifuNextMoveUnavailable}`,
    ]);
    useServerKifuStore().searchByPosition.value = false;
    await flushPromises();
    expect(wrapper.findAll(".next-move")).toHaveLength(4);
    useServerKifuStore().lastExecutedSearch.value = { keyword: "non-position search" };
    await flushPromises();
    expect(wrapper.findAll(".next-move")).toHaveLength(0);
    wrapper.unmount();
  });

  it("puts the win and loss marks next to the corresponding players only for decisive games", async () => {
    const state = useServerKifuStore();
    state.searchResults.value.forEach((file, i) => {
      file.black_name = "Black Player";
      file.white_name = "White Player";
      file.outcome = (["blackWin", "whiteWin", "draw", "none"] as const)[i];
    });
    state.searchResults.value.push({ ...state.searchResults.value[0], id: 5, outcome: null });
    const wrapper = mountDialog();
    const players = wrapper.findAll(".kifu-players");
    expect(players.map((row) => row.text().replace(/\s+/g, " "))).toEqual([
      "Black Player 〇 vs White Player ●",
      "Black Player ● vs White Player 〇",
      "Black Player vs White Player",
      "Black Player vs White Player",
      "Black Player vs White Player",
    ]);
    expect(
      players[1].findAll(".outcome-mark").map((mark) => mark.attributes("aria-label")),
    ).toEqual([t.kifuOutcomeLoser, t.kifuOutcomeWinner]);
    wrapper.unmount();
  });

  it.each([true, false])(
    "opens a result at its match and closes only on success (%s)",
    async (opened) => {
      const state = useServerKifuStore();
      const sfen = state.searchRecord.value.position.sfen;
      Object.assign(state.searchResults.value[0], { matched_ply: 0, matched_sfen: sfen });
      openRecord.mockResolvedValueOnce(opened);
      const wrapper = mountDialog();
      await flushPromises();
      await wrapper
        .findAll(".result-actions button")
        .find((button) => button.attributes("aria-label") === t.open)!
        .trigger("click");
      await flushPromises();

      expect(openRecord).toHaveBeenCalledExactlyOnceWith("server://0.kif", { ply: 0, sfen });
      expect(closeModalDialog).toHaveBeenCalledTimes(opened ? 1 : 0);
      wrapper.unmount();
    },
  );

  it("opens statistics as a child dialog without closing or clearing the search", async () => {
    const state = useServerKifuStore();
    const wrapper = mountDialog();
    await flushPromises();
    const statisticsButton = () =>
      wrapper
        .findAll(".results-tools button")
        .find((button) => button.text() === t.showKifuStatistics)!;
    await statisticsButton().trigger("click");
    const dialog = wrapper.findComponent({ name: "KifuStatisticsDialog" });
    expect(dialog.exists()).toBe(true);
    expect(dialog.props("search")).toEqual(state.lastExecutedSearch.value);
    dialog.vm.$emit("close");
    await flushPromises();
    expect(wrapper.findComponent({ name: "KifuStatisticsDialog" }).exists()).toBe(false);
    expect(state.searchResults.value).toHaveLength(4);
    expect(closeModalDialog).not.toHaveBeenCalled();
    state.searchResultCount.value = 0;
    await flushPromises();
    expect(statisticsButton().attributes("disabled")).toBeDefined();
    state.searchResultCount.value = 4;
    state.lastExecutedSearch.value = undefined;
    await flushPromises();
    expect(statisticsButton().attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("passes the last executed search to batch analysis without using the displayed result subset", async () => {
    const state = useServerKifuStore();
    state.searchResultCount.value = 150;
    state.keyword.value = "not executed";
    const wrapper = mountDialog();
    await flushPromises();
    await wrapper
      .findAll(".results-tools button")
      .find((button) => button.text() === t.batchAnalysis)!
      .trigger("click");
    expect(showBatchAnalysisDialog).toHaveBeenCalledWith({
      kind: "search",
      search: state.lastExecutedSearch.value,
    });
    expect(state.searchResults.value).toHaveLength(4);
    wrapper.unmount();
  });

  it("swaps players only when their turns are distinguished", async () => {
    const state = useServerKifuStore();
    state.activeTab.value = "search";
    state.player1.value = "Black";
    state.player2.value = "White";
    const wrapper = mountDialog();
    await flushPromises();
    const swap = wrapper.find(".swap-players-btn");
    expect(swap.attributes("disabled")).toBeDefined();
    await swap.trigger("click");
    expect([state.player1.value, state.player2.value]).toEqual(["Black", "White"]);

    state.isStrictTurn.value = true;
    await flushPromises();
    expect(swap.attributes("disabled")).toBeUndefined();
    await swap.trigger("click");
    expect([state.player1.value, state.player2.value]).toEqual(["White", "Black"]);
    wrapper.unmount();
  });

  it.each([true, false])(
    "resets the search filters without running a search (position search enabled: %s)",
    async (searchByPosition) => {
      const state = useServerKifuStore();
      state.activeTab.value = "search";
      state.searchByPosition.value = searchByPosition;
      state.keyword.value = "Title";
      state.player1.value = "Black";
      state.player2.value = "White";
      state.isStrictTurn.value = true;
      state.searchYear.value = "1999";
      state.searchMonth.value = "01";
      state.searchStrategy.value = "矢倉";
      state.searchOutcome.value = "whiteWin";
      state.addHistory("Earlier keyword", "Earlier player", "");
      const position = new Position();
      position.setColor(Color.WHITE);
      const sfen = position.sfen;
      const searchRecord = state.searchRecord.value;
      searchRecord.clear(position);
      const lastExecutedSearch = state.lastExecutedSearch.value;
      const searchResults = state.searchResults.value;
      const wrapper = mountDialog({ stubComboBox: false });
      const form = wrapper.get(".search-inputs");
      const resetButton = form.get(".reset-search-conditions-btn");
      expect(resetButton.text()).toBe(t.resetSearchConditions);
      expect(resetButton.element.previousElementSibling).toBe(
        form.getComponent(ToggleButton).element,
      );

      await resetButton.trigger("click");
      await flushPromises();

      expect([state.keyword.value, state.player1.value, state.player2.value]).toEqual(["", "", ""]);
      expect(state.isStrictTurn.value).toBe(false);
      const selects = form.findAll("select");
      expect(selects.map((select) => select.element.value)).toEqual(["", "", "", ""]);
      expect(state.searchByPosition.value).toBe(searchByPosition);
      expect(state.searchRecord.value).toBe(searchRecord);
      expect(state.searchRecord.value.position.sfen).toBe(sfen);
      expect(state.keywordHistory.value).toEqual(["Earlier keyword"]);
      expect(state.playerHistory.value).toEqual(["Earlier player"]);
      expect(state.lastExecutedSearch.value).toBe(lastExecutedSearch);
      expect(state.searchResults.value).toBe(searchResults);
      expect(state.searchResultCount.value).toBe(4);
      expect(state.activeTab.value).toBe("search");
      expect(searchServerKifu).not.toHaveBeenCalled();
      expect(countServerKifu).not.toHaveBeenCalled();

      // Reopening free-text year entry must not bring back the previous date.
      const [year] = selects;
      await year.setValue("__FREE_TEXT__");
      expect(state.searchYear.value).toBe("");
      wrapper.unmount();
    },
  );

  it("binds strategy selection to a closed set and labels inferred results", async () => {
    const state = useServerKifuStore();
    state.activeTab.value = "search";
    const wrapper = mountDialog();
    await flushPromises();
    const filter = wrapper
      .findAll(".search-row")
      .find((row) => row.find(".label").text() === t.strategy)!
      .findComponent(ComboBox);
    expect(filter.props("allowFreeText")).toBe(false);
    expect(filter.props("options")).toEqual([
      { value: "", label: t.all },
      { value: "相居飛車", label: t.strategyGroupAll(t.strategyDoubleStaticRook) },
      { value: "振り飛車", label: t.strategyGroupAll(t.strategyRangingRook) },
      ...["相掛かり", "角換わり", "矢倉", "雁木", "横歩取り"].map((strategy) => ({
        value: strategy,
        label: getStrategyName(strategy),
      })),
      ...["中飛車", "四間飛車", "三間飛車", "向かい飛車", "角交換型振り飛車", "相振り飛車"].map(
        (strategy) => ({ value: strategy, label: getStrategyName(strategy) }),
      ),
      { value: "その他", label: getStrategyName("その他") },
      { value: "unclassified", label: t.unclassified },
    ]);
    filter.vm.$emit("update:modelValue", "矢倉");
    await flushPromises();
    expect(state.searchStrategy.value).toBe("矢倉");
    filter.vm.$emit("update:modelValue", "振り飛車");
    await flushPromises();
    expect(state.searchStrategy.value).toBe("振り飛車");

    state.searchResults.value[0] = {
      ...state.searchResults.value[0],
      strategy: "矢倉",
      strategy_source: "inferred",
    };
    state.activeTab.value = "results";
    await flushPromises();
    const metadata = wrapper.find(".kifu-metadata").text();
    expect(metadata).toContain("矢倉");
    expect(metadata).toContain(t.automaticallyInferredStrategy);
    wrapper.unmount();
  });

  it("runs a search with a strategy group filter", async () => {
    const state = useServerKifuStore();
    state.activeTab.value = "search";
    const wrapper = mountDialog();
    const row = wrapper
      .findAll(".search-row")
      .find((candidate) => candidate.find(".label").text() === t.strategy)!;
    row.findComponent(ComboBox).vm.$emit("update:modelValue", "相居飛車");
    await flushPromises();
    await wrapper.get(".execute-search-btn").trigger("click");
    await flushPromises();
    expect(searchServerKifu).toHaveBeenLastCalledWith(
      expect.objectContaining({ strategy: "相居飛車" }),
    );
    expect(countServerKifu).toHaveBeenLastCalledWith(
      expect.objectContaining({ strategy: "相居飛車" }),
    );
    expect(state.lastExecutedSearch.value?.strategy).toBe("相居飛車");
    wrapper.unmount();
  });

  it("runs a search with the selected outcome and remembers the executed filter", async () => {
    const state = useServerKifuStore();
    state.activeTab.value = "search";
    const wrapper = mountDialog();
    const row = wrapper.get(".outcome-filter");
    const filter = row.getComponent(ComboBox);
    expect(filter.props()).toMatchObject({
      modelValue: "",
      allowFreeText: false,
      selectId: row.get("label").attributes("for"),
      options: [
        { value: "", label: t.all },
        { value: "blackWin", label: t.blackWin },
        { value: "whiteWin", label: t.whiteWin },
        { value: "draw", label: t.draw },
        { value: "none", label: t.kifuOutcomeNone },
      ],
    });
    filter.vm.$emit("update:modelValue", "whiteWin");
    await wrapper.get(".execute-search-btn").trigger("click");
    await flushPromises();
    expect(searchServerKifu).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "whiteWin" }),
    );
    expect(countServerKifu).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "whiteWin" }),
    );
    expect(state.lastExecutedSearch.value?.outcome).toBe("whiteWin");

    state.activeTab.value = "search";
    await flushPromises();
    filter.vm.$emit("update:modelValue", "");
    await wrapper.get(".execute-search-btn").trigger("click");
    await flushPromises();
    expect(searchServerKifu).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: undefined }),
    );
    expect(state.lastExecutedSearch.value?.outcome).toBeUndefined();
    wrapper.unmount();
  });

  it("runs a search with the selected year and month", async () => {
    const state = useServerKifuStore();
    state.activeTab.value = "search";
    state.searchYear.value = "2024";
    state.searchMonth.value = "01";
    const wrapper = mountDialog();
    await wrapper.get(".execute-search-btn").trigger("click");
    await flushPromises();
    expect(searchServerKifu).toHaveBeenCalledWith(
      expect.objectContaining({ startDate: "2024/01" }),
    );
    expect(state.lastExecutedSearch.value?.startDate).toBe("2024/01");
    wrapper.unmount();
  });

  it("rejects a month-only or invalid date without searching", async () => {
    const state = useServerKifuStore();
    const errorStore = useErrorStore();
    errorStore.clear();
    state.activeTab.value = "search";
    state.searchYear.value = "";
    state.searchMonth.value = "01";
    const wrapper = mountDialog();
    await wrapper.get(".execute-search-btn").trigger("click");
    await flushPromises();
    expect(searchServerKifu).not.toHaveBeenCalled();
    expect(countServerKifu).not.toHaveBeenCalled();
    expect(errorStore.errors).toEqual([{ message: t.serverInvalidKifuSearch, count: 1 }]);

    state.searchYear.value = "999";
    state.searchMonth.value = "";
    await wrapper.get(".execute-search-btn").trigger("click");
    await flushPromises();
    expect(searchServerKifu).not.toHaveBeenCalled();
    expect(errorStore.errors).toEqual([{ message: t.serverInvalidKifuSearch, count: 2 }]);
    wrapper.unmount();
  });

  it("opens and closes SFEN export without clearing the search results", async () => {
    const state = useServerKifuStore();
    const wrapper = mountDialog();
    await flushPromises();
    await wrapper
      .findAll(".results-tools button")
      .find((button) => button.text() === t.exportSearchResultsAsSfen)!
      .trigger("click");
    const dialog = wrapper.findComponent({ name: "SfenExportDialog" });
    expect(dialog.exists()).toBe(true);
    dialog.vm.$emit("close");
    await flushPromises();
    expect(wrapper.findComponent({ name: "SfenExportDialog" }).exists()).toBe(false);
    expect(state.searchResults.value).toHaveLength(4);
    expect(closeModalDialog).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("keeps an in-progress SFEN export reachable after search results are cleared", async () => {
    const state = useServerKifuStore();
    state.searchResults.value = [];
    state.searchResultCount.value = 0;
    state.lastExecutedSearch.value = undefined;
    state.sfenExportJob.value = {
      jobId: "job-1",
      state: "running",
      outputPath: "kifu.sfen",
      totalFiles: 2,
      processedFiles: 1,
      exportedLines: 10,
      failedFiles: 0,
    };
    const wrapper = mountDialog();
    await flushPromises();

    const progressButton = wrapper
      .findAll(".results-tools button")
      .find((button) => button.text() === t.convertingToSfen);
    expect(progressButton).toBeDefined();
    await progressButton!.trigger("click");
    expect(wrapper.findComponent({ name: "SfenExportDialog" }).exists()).toBe(true);
    wrapper.unmount();
  });
});
