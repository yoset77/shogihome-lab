import { flushPromises, shallowMount } from "@vue/test-utils";
import { Record } from "tsshogi";
import { defaultBookImportSettings } from "@/common/settings/book";
import { flippedSFEN } from "@/common/helpers/sfen";
import { t } from "@/common/i18n";
import type { BookStore } from "@/renderer/store/book";
import { useConfirmationStore } from "@/renderer/store/confirm";
import AddBookMovesDialog from "@/renderer/view/dialog/AddBookMovesDialog.vue";

const mocks = vi.hoisted(() => ({
  record: {} as { record: Record },
  searchMovesBatch: vi.fn<BookStore["searchMovesBatch"]>(),
  updateMove: vi.fn(),
  updateMoves: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@/renderer/store", () => ({ useStore: () => mocks.record }));
vi.mock("@/renderer/store/book", () => ({
  useBookStore: () => ({
    activeBookId: "test-session",
    searchMovesBatch: mocks.searchMovesBatch,
    updateMove: mocks.updateMove,
    updateMoves: mocks.updateMoves,
  }),
}));
vi.mock("@/renderer/store/error", () => ({ useErrorStore: () => ({ add: mocks.error }) }));
vi.mock("@/renderer/store/toast", () => ({ useToastStore: () => ({ success: mocks.success }) }));
vi.mock("@/renderer/ipc/api", () => ({
  default: { loadBookImportSettings: async () => defaultBookImportSettings() },
}));

describe("AddBookMovesDialog", () => {
  const mountDialog = () =>
    shallowMount(AddBookMovesDialog, {
      global: { stubs: { DialogFrame: { template: "<div><slot /></div>" } } },
    });

  let positions: string[];
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    const record = new Record();
    positions = [];
    for (const usi of ["7g7f", "3c3d", "2g2f"]) {
      positions.push(record.position.sfen);
      record.append(record.position.createMoveByUSI(usi)!);
    }
    record.current.customData = { researchInfo: { score: 200, depth: 22 } };
    record.goto(0);
    mocks.record.record = record;
    mocks.searchMovesBatch.mockResolvedValue(
      new Map([
        [
          positions[0],
          {
            sfen: positions[0],
            moves: [{ usi: "7g7f", comment: "already registered" }],
            flipped: false,
          },
        ],
        [positions[1], { sfen: positions[1], moves: [], flipped: false }],
        [
          positions[2],
          {
            sfen: positions[2],
            moves: [{ usi: "2g2f", comment: "keep", score: 50 }],
            flipped: false,
          },
        ],
      ]),
    );
  });

  afterEach(() => useConfirmationStore().cancel());

  it("sends only eligible moves in one batch after confirmation", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    expect(wrapper.findAll(".move-list button")).toHaveLength(2);
    await wrapper.get(".register-all").trigger("click");
    expect(mocks.updateMoves).not.toHaveBeenCalled();
    useConfirmationStore().ok();
    await flushPromises();
    expect(mocks.updateMoves).toHaveBeenCalledExactlyOnceWith(
      [
        { sfen: positions[1], move: { usi: "3c3d", comment: "" } },
        { sfen: positions[2], move: { usi: "2g2f", comment: "keep", score: 200, depth: 22 } },
      ],
      "test-session",
    );
    expect(mocks.updateMove).not.toHaveBeenCalled();
    expect(wrapper.findAll(".move-list button")).toHaveLength(0);
    expect(mocks.success).toHaveBeenCalledExactlyOnceWith(t.importedMoves(2));
    wrapper.unmount();
  });

  it.each(["single", "batch"] as const)(
    "registers new and existing moves at the reflected positions (%s)",
    async (mode) => {
      const newMoveSfen = flippedSFEN(positions[1]);
      const sourceSfen = flippedSFEN(positions[2]);
      mocks.searchMovesBatch.mockResolvedValueOnce(
        new Map([
          [positions[0], { sfen: positions[0], moves: [], flipped: false }],
          [
            positions[1],
            {
              sfen: newMoveSfen,
              moves: [{ usi: "2g2f", comment: "another candidate" }],
              flipped: true,
            },
          ],
          [
            positions[2],
            {
              sfen: sourceSfen,
              moves: [{ usi: "8c8d", usi2: "2g2f", comment: "keep", count: 4, score: 50 }],
              flipped: true,
            },
          ],
        ]),
      );
      const wrapper = mountDialog();
      await flushPromises();

      const registered = { usi: "7g7f", comment: "" };
      const updated = {
        usi: "8c8d",
        usi2: "2g2f",
        comment: "keep",
        count: 4,
        score: 200,
        depth: 22,
      };
      if (mode === "single") {
        const register = wrapper.get(".move-list tr:nth-child(2) button");
        expect(register.text()).toBe(t.register);
        await register.trigger("click");

        const update = wrapper.get(".move-list tr:last-child button");
        expect(update.text()).toBe(t.update);
        await update.trigger("click");
        expect(mocks.updateMove.mock.calls).toEqual([
          [newMoveSfen, registered, "test-session"],
          [sourceSfen, updated, "test-session"],
        ]);
      } else {
        await wrapper.get(".register-all").trigger("click");
        useConfirmationStore().ok();
        await flushPromises();
        expect(mocks.updateMoves).toHaveBeenCalledExactlyOnceWith(
          [
            { sfen: positions[0], move: { usi: "7g7f", comment: "" } },
            { sfen: newMoveSfen, move: registered },
            { sfen: sourceSfen, move: updated },
          ],
          "test-session",
        );
      }
      wrapper.unmount();
    },
  );

  it("leaves every move eligible and does not show success if the batch fails", async () => {
    const failure = new Error("batch failed");
    mocks.updateMoves.mockRejectedValueOnce(failure);
    const wrapper = mountDialog();
    await flushPromises();
    await wrapper.get(".register-all").trigger("click");
    useConfirmationStore().ok();
    await flushPromises();
    expect(wrapper.findAll(".move-list button")).toHaveLength(2);
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(failure);
    expect(mocks.success).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
