import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import { RectSize } from "@/common/assets/geometry";
import { AppState } from "@/common/control/state";
import type { KifuPrecedents } from "@/common/file/kifu_statistics";
import { t } from "@/common/i18n";
import { ApiResponseError } from "@/renderer/api/client";
import Precedents from "@/renderer/view/tab/Precedents.vue";

const mocks = vi.hoisted(() => ({
  useStore: vi.fn(),
  getServerKifuPrecedents: vi.fn(),
  getServerKifuIndexStatus: vi.fn(),
}));
vi.mock("@/renderer/store", () => ({ useStore: mocks.useStore }));
vi.mock("@/renderer/ipc/api", () => ({ default: mocks }));

enableAutoUnmount(afterEach);

function precedents(total = 3): KifuPrecedents {
  return {
    sfen: "normalized position",
    total,
    outcomes: { blackWin: total - 2, whiteWin: 1, draw: 0, none: 0, unindexed: 1 },
    nextMoves: [
      { move: "☗７六歩", count: total - 2 },
      { move: "", count: 1 },
      { move: null, count: 1 },
    ],
    results: Array.from({ length: Math.min(total, 100) }, (_, index) => ({
      id: index + 1,
      file_path: `games/${index}.kif`,
      black_name: "Sente",
      white_name: "Gote",
      start_date: "2024/01/02",
      event: "Meijin",
      outcome: index === 0 ? "whiteWin" : index === 1 ? null : "blackWin",
      next_move: index === 1 ? "" : index === 2 ? null : "☗７六歩",
      matched_ply: 5,
    })),
  };
}

describe("Precedents", () => {
  const store = reactive({
    appState: AppState.NORMAL,
    isServerSideKifuEnabled: true,
    record: { position: { sfen: "position a" } },
    showKifuPreviewDialog: vi.fn(),
  });
  const mountTab = () => mount(Precedents, { props: { size: new RectSize(800, 400) } });

  beforeEach(() => {
    vi.useFakeTimers();
    store.appState = AppState.NORMAL;
    store.isServerSideKifuEnabled = true;
    store.record.position.sfen = "position a";
    store.showKifuPreviewDialog.mockReset();
    mocks.useStore.mockReturnValue(store);
    mocks.getServerKifuPrecedents.mockReset().mockResolvedValue(precedents());
    mocks.getServerKifuIndexStatus.mockReset().mockResolvedValue({
      total: 3,
      indexed: 3,
      isIndexing: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows full statistics and limits the list and preview targets to the returned games", async () => {
    mocks.getServerKifuPrecedents.mockResolvedValue(precedents(50_000));
    const wrapper = mountTab();
    await vi.advanceTimersByTimeAsync(500);

    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledExactlyOnceWith("position a");
    expect(wrapper.text()).toContain(t.nPrecedentGames(50_000));
    expect(wrapper.text()).toContain(t.showingFirstKifu(100));
    expect(wrapper.text()).toContain(`${t.blackWin} 49998`);
    expect(wrapper.text()).toContain(`${t.kifuOutcomeNone} 0`);
    expect(wrapper.text()).toContain(t.kifuOutcomeUnindexed(1));
    const moves = wrapper.get(".next-moves").text();
    expect(moves).toContain("☗７六歩");
    expect(moves).toContain(t.kifuNoContinuation);
    expect(moves).toContain(t.kifuNextMoveUnavailable);
    expect(wrapper.get(".list-header .move").text()).toBe(t.nextMoves);
    const rows = wrapper.findAll(".list-item");
    expect(rows).toHaveLength(100);
    expect(rows[0].get(".move").text()).toBe("☗７六歩");
    expect(rows[0].get(".result").text()).toBe(t.whiteWin);
    expect(rows[1].get(".move").text()).toBe(t.kifuNoContinuation);
    expect(rows[2].get(".move").text()).toBe(t.kifuNextMoveUnavailable);
    expect(rows[0].attributes("title")).toBeUndefined();
    expect(rows[0].get(".black").attributes("title")).toBe("Sente");
    expect(rows[0].get(".move").attributes("title")).toBe("☗７六歩");
    expect(rows[0].get(".path").attributes("title")).toBe("games/0.kif");
    await rows[0].trigger("click");
    expect(store.showKifuPreviewDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "games/0.kif",
        matchedPly: 5,
        matchedSfen: "normalized position",
        targetIndex: 0,
      }),
    );
    expect(store.showKifuPreviewDialog.mock.calls[0][0].targets).toHaveLength(100);
    await wrapper.get(".list").trigger("scroll");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledOnce();
    expect(mocks.getServerKifuIndexStatus).not.toHaveBeenCalled();
  });

  it("searches 300 ms after the last move and discards stale responses", async () => {
    const pending = Promise.withResolvers<KifuPrecedents>();
    mocks.getServerKifuPrecedents.mockReturnValueOnce(pending.promise);
    const wrapper = mountTab();
    await vi.advanceTimersByTimeAsync(299);
    store.record.position.sfen = "position b";
    await vi.advanceTimersByTimeAsync(299);
    expect(mocks.getServerKifuPrecedents).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledWith("position b");
    store.record.position.sfen = "position c";
    await vi.advanceTimersByTimeAsync(299);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.getServerKifuPrecedents).toHaveBeenLastCalledWith("position c");
    pending.resolve(precedents(7));
    await flushPromises();
    expect(wrapper.findAll(".list-item")).toHaveLength(3);
    expect(wrapper.text()).not.toContain(t.showingFirstKifu(3));
  });

  it.each([
    { retryAfterMs: 0, wait: 1_000 },
    { retryAfterMs: undefined, wait: 10_000 },
  ])("waits $wait ms after 429 (retryAfterMs=$retryAfterMs)", async ({ retryAfterMs, wait }) => {
    mocks.getServerKifuPrecedents.mockRejectedValueOnce(
      new ApiResponseError(429, "wait", retryAfterMs),
    );
    mountTab();
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledTimes(2);
  });

  it("honors Retry-After across moves and retries only the latest position", async () => {
    mocks.getServerKifuPrecedents.mockRejectedValueOnce(new ApiResponseError(429, "wait", 4_000));
    const wrapper = mountTab();
    await vi.advanceTimersByTimeAsync(500);
    expect(wrapper.text()).toContain(t.precedentsRetrying);
    store.record.position.sfen = "position b";
    await vi.advanceTimersByTimeAsync(1_000);
    store.record.position.sfen = "position c";
    await vi.advanceTimersByTimeAsync(2_799);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledTimes(2);
    expect(mocks.getServerKifuPrecedents).toHaveBeenLastCalledWith("position c");
    expect(wrapper.findAll(".list-item")).toHaveLength(3);
  });

  it("delays an already scheduled search when the previous position returns 429", async () => {
    const pending = Promise.withResolvers<KifuPrecedents>();
    mocks.getServerKifuPrecedents.mockReturnValueOnce(pending.promise);
    const wrapper = mountTab();
    await vi.advanceTimersByTimeAsync(300);
    store.record.position.sfen = "position b";
    await vi.advanceTimersByTimeAsync(100);
    pending.reject(new ApiResponseError(429, "wait", 4_000));

    await vi.advanceTimersByTimeAsync(3_999);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledExactlyOnceWith("position a");
    expect(wrapper.text()).toContain(t.precedentsRetrying);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledTimes(2);
    expect(mocks.getServerKifuPrecedents).toHaveBeenLastCalledWith("position b");
  });

  it("allows immediate manual retry of a failed search", async () => {
    mocks.getServerKifuPrecedents.mockRejectedValueOnce(new Error("network"));
    const wrapper = mountTab();
    await vi.advanceTimersByTimeAsync(500);
    expect(wrapper.text()).toContain(t.precedentsSearchFailed);
    await wrapper.get("button").trigger("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(wrapper.findAll(".list-item")).toHaveLength(3);
  });

  it("refreshes once after indexing finishes, even for an initially empty index", async () => {
    mocks.getServerKifuPrecedents.mockResolvedValueOnce({
      sfen: "normalized position",
      total: 0,
      outcomes: { blackWin: 0, whiteWin: 0, draw: 0, none: 0, unindexed: 0 },
      results: [],
      nextMoves: [],
      indexing: { total: 3, indexed: 0 },
    });
    mocks.getServerKifuIndexStatus.mockResolvedValueOnce({
      total: 3,
      indexed: 2,
      isIndexing: true,
    });
    const wrapper = mountTab();
    await vi.advanceTimersByTimeAsync(500);
    expect(wrapper.text()).toContain(t.noPrecedents);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(wrapper.text()).toContain(t.indexingKifuProgress(3, 2));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.getServerKifuIndexStatus).toHaveBeenCalledTimes(2);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledTimes(2);
    expect(wrapper.findAll(".list-item")).toHaveLength(3);
  });

  it("does not restart polling or search when a status response arrives after unmount", async () => {
    mocks.getServerKifuPrecedents.mockResolvedValue({
      ...precedents(),
      indexing: { total: 10, indexed: 3 },
    });
    const pending = Promise.withResolvers<{ isIndexing: boolean }>();
    mocks.getServerKifuIndexStatus.mockReturnValueOnce(pending.promise);
    const wrapper = mountTab();
    await vi.advanceTimersByTimeAsync(2_500);
    wrapper.unmount();
    pending.resolve({ isIndexing: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.getServerKifuIndexStatus).toHaveBeenCalledOnce();
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledOnce();
  });

  it("skips disabled and minimized panes", async () => {
    store.isServerSideKifuEnabled = false;
    const wrapper = mountTab();
    await vi.advanceTimersByTimeAsync(500);
    expect(wrapper.text()).toContain(t.noKifuFoundCheckKifuDir);
    await wrapper.setProps({ size: new RectSize(800, 0) });
    store.isServerSideKifuEnabled = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.getServerKifuPrecedents).not.toHaveBeenCalled();
    await wrapper.setProps({ size: new RectSize(800, 400) });
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.getServerKifuPrecedents).toHaveBeenCalledOnce();
  });

  it.each([AppState.GAME, AppState.ANALYSIS, AppState.PUZZLE])(
    "hides results and pauses requests during %s",
    async (state) => {
      const wrapper = mountTab();
      await vi.advanceTimersByTimeAsync(500);
      expect(wrapper.text()).toContain("☗７六歩");
      store.appState = state;
      store.record.position.sfen = "position b";
      await vi.advanceTimersByTimeAsync(2_000);
      expect(wrapper.text()).toContain(t.precedentsPaused);
      expect(wrapper.text()).not.toContain("☗７六歩");
      expect(wrapper.find(".list").exists()).toBe(false);
      expect(mocks.getServerKifuPrecedents).toHaveBeenCalledOnce();
      store.appState = AppState.NORMAL;
      await vi.advanceTimersByTimeAsync(500);
      expect(mocks.getServerKifuPrecedents).toHaveBeenLastCalledWith("position b");
    },
  );
});
