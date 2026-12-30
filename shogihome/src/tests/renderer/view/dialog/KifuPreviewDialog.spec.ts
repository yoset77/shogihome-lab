import { flushPromises, shallowMount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Color, ImmutablePosition, PieceType, Record, RecordMetadataKey, importKIF } from "tsshogi";
import { readFileSync } from "node:fs";
import { normalizeSfen } from "@/common/usi/sfen";
import { computed, PropType } from "vue";
import KifuPreviewDialog from "@/renderer/view/dialog/KifuPreviewDialog.vue";

const openRecord = vi.hoisted(() => vi.fn());
const isMobileWebApp = vi.hoisted(() => vi.fn(() => false));
const importRecordFromBuffer = vi.hoisted(() => vi.fn());
const detectRecordFileFormatByPath = vi.hoisted(() => vi.fn(() => ".kif"));
const installHotKey = vi.hoisted(() => vi.fn());
const uninstallHotKey = vi.hoisted(() => vi.fn());
let parsedRecord: Record;
let resizeObserverCallback: ResizeObserverCallback;
const observe = vi.fn();
const unobserve = vi.fn();
const disconnect = vi.fn();

function notifyResize(target: Element, width: number, height = 0) {
  resizeObserverCallback(
    [
      {
        target,
        contentRect: new DOMRect(0, 0, width, height),
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      },
    ],
    {} as ResizeObserver,
  );
}

function resizeContent(width: number) {
  notifyResize(observe.mock.calls[0][0], width);
}
function createDeferred<T>() {
  let resolve: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve: resolve! };
}

vi.mock("@/renderer/ipc/api", () => ({
  default: { openRecord },
  isMobileWebApp,
}));
vi.mock("@/common/file/record", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/common/file/record")>();
  return {
    ...actual,
    detectRecordFileFormatByPath,
    importRecordFromBuffer,
  };
});
vi.mock("@/renderer/store/busy", () => ({
  useBusyState: () => ({ retain: vi.fn(), release: vi.fn() }),
}));
vi.mock("@github/hotkey", () => ({ install: installHotKey, uninstall: uninstallHotKey }));

const mountDialog = (
  props?: {
    matchedPly?: number;
    matchedSfen?: string;
    targets?: { path: string; matchedPly?: number; matchedSfen?: string }[];
    targetIndex?: number;
  },
  options?: { attachTo?: Element },
) =>
  shallowMount(KifuPreviewDialog, {
    props: {
      path: "games/example.kif",
      ...props,
    },
    ...options,
    global: {
      stubs: {
        DialogFrame: { template: "<div><slot /></div>" },
        BoardView: {
          name: "BoardView",
          inheritAttrs: false,
          props: {
            position: { type: Object as PropType<ImmutablePosition>, required: true },
            mobile: { type: Boolean, required: false },
            layoutType: { type: String, required: false },
            maxSize: { type: Object, required: false },
          },
          setup(props) {
            const blackHandCount = computed(() =>
              props.position.hand(Color.BLACK).count(PieceType.PAWN),
            );
            return { blackHandCount };
          },
          template:
            '<div class="board-view-stub"><span class="black-hand-count">{{ blackHandCount }}</span><slot name="left-control" /><slot name="right-control" /></div><span class="board-extra-root" />',
        },
        RecordView: {
          name: "RecordView",
          props: ["record", "showBranches", "showElapsedTime", "branchListMode"],
          template: '<div class="record-view-stub" />',
        },
        Icon: true,
      },
    },
  });

describe("KifuPreviewDialog", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    observe.mockClear();
    unobserve.mockClear();
    disconnect.mockClear();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeObserverCallback = callback;
        }
        observe = observe;
        unobserve = unobserve;
        disconnect = disconnect;
      },
    );
    openRecord.mockReset();
    importRecordFromBuffer.mockReset();
    installHotKey.mockReset();
    uninstallHotKey.mockReset();
    detectRecordFileFormatByPath.mockClear();
    isMobileWebApp.mockReturnValue(false);

    parsedRecord = new Record();
    const firstMove = parsedRecord.position.createMoveByUSI("7g7f");
    const secondMove = parsedRecord.position.createMoveByUSI("3c3d");
    if (!firstMove || !secondMove) throw new Error("Failed to create test moves");
    parsedRecord.append(firstMove);
    parsedRecord.append(secondMove);

    openRecord.mockResolvedValue(new Uint8Array([1, 2, 3]));
    importRecordFromBuffer.mockImplementation(() => parsedRecord);
  });

  it("loads at the matched ply without changing the source file", async () => {
    const wrapper = mountDialog({ matchedPly: 1 });
    await flushPromises();

    expect(openRecord).toHaveBeenCalledOnce();
    expect(openRecord).toHaveBeenCalledWith("server://games/example.kif");
    expect(parsedRecord.current.ply).toBe(1);
    expect(wrapper.find(".board-view-stub").exists()).toBe(true);
  });

  it("previews the first indexed occurrence when branches transpose at the same ply", async () => {
    const record = importKIF(
      readFileSync("src/tests/testdata/kifu-search/transpositions.kif", "utf8"),
    );
    if (record instanceof Error) throw record;
    parsedRecord = record;
    record.goto(4);
    const representative = record.current;
    const wrapper = mountDialog({ matchedPly: 4, matchedSfen: normalizeSfen(representative.sfen) });
    await flushPromises();
    expect(record.current).toBe(representative);
    wrapper.unmount();
  });

  it("selects the initial position when the matched ply is zero", async () => {
    const first = parsedRecord.first;
    const wrapper = mountDialog({ matchedPly: 0, matchedSfen: normalizeSfen(first.sfen) });
    await flushPromises();
    expect(parsedRecord.current).toBe(first);
    wrapper.unmount();
  });

  it("reloads the preview when the selected target changes", async () => {
    const secondRecord = new Record();
    const move = secondRecord.position.createMoveByUSI("2g2f");
    if (!move) throw new Error("Failed to create test move");
    secondRecord.append(move);

    importRecordFromBuffer.mockReturnValueOnce(parsedRecord).mockReturnValueOnce(secondRecord);
    const wrapper = mountDialog();
    await flushPromises();

    await wrapper.setProps({ path: "games/second.kif" });
    await flushPromises();

    expect(openRecord).toHaveBeenLastCalledWith("server://games/second.kif");
    expect(wrapper.find(".file-path").text()).toBe("second.kif");
    expect(wrapper.findComponent({ name: "BoardView" }).props("position").sfen).toBe(
      secondRecord.position.sfen,
    );
  });

  it("keeps the latest preview when an earlier load completes late", async () => {
    const firstLoad = createDeferred<Uint8Array>();
    const secondLoad = createDeferred<Uint8Array>();
    const firstRecord = new Record();
    const firstMove = firstRecord.position.createMoveByUSI("7g7f");
    if (!firstMove) throw new Error("Failed to create test move");
    firstRecord.append(firstMove);
    const secondRecord = new Record();
    const secondMove = secondRecord.position.createMoveByUSI("2g2f");
    if (!secondMove) throw new Error("Failed to create test move");
    secondRecord.append(secondMove);

    openRecord.mockImplementation((uri: string) =>
      uri.endsWith("example.kif") ? firstLoad.promise : secondLoad.promise,
    );
    importRecordFromBuffer.mockImplementation((data: Uint8Array) =>
      data[0] === 1 ? firstRecord : secondRecord,
    );

    const wrapper = mountDialog();
    await vi.waitFor(() => expect(openRecord).toHaveBeenCalledWith("server://games/example.kif"));

    await wrapper.setProps({ path: "games/second.kif" });
    await vi.waitFor(() => expect(openRecord).toHaveBeenCalledWith("server://games/second.kif"));

    secondLoad.resolve(new Uint8Array([2]));
    await flushPromises();
    firstLoad.resolve(new Uint8Array([1]));
    await flushPromises();

    expect(wrapper.findComponent({ name: "BoardView" }).props("position").sfen).toBe(
      secondRecord.position.sfen,
    );
  });

  it("provides PV preview controls on desktop", async () => {
    const wrapper = mountDialog({ matchedPly: 1 });
    await flushPromises();
    expect(wrapper.get(".record-list").classes()).toContain("desktop");

    const boardSize = wrapper.findComponent({ name: "BoardView" }).props("maxSize") as {
      width: number;
      height: number;
    };
    expect(boardSize.width + 2 + 300 + 15).toBeLessThanOrEqual(
      window.innerWidth * 0.95 - 30 + 0.001,
    );

    const buttons = wrapper.findAll(".desktop-controls button");
    expect(buttons).toHaveLength(6);

    await buttons[4].trigger("click");
    expect(parsedRecord.current.ply).toBe(0);

    await buttons[5].trigger("click");
    expect(parsedRecord.current.ply).toBe(1);

    await buttons[3].trigger("click");
    expect(parsedRecord.current.ply).toBe(2);

    await buttons[2].trigger("click");
    expect(parsedRecord.current.ply).toBe(0);
  });

  it("provides desktop actions for opening and navigating preview targets", async () => {
    const wrapper = mountDialog({
      targets: [
        { path: "games/first.kif" },
        { path: "games/example.kif", matchedPly: 1 },
        { path: "games/last.kif" },
      ],
      targetIndex: 1,
    });
    await flushPromises();

    const buttons = wrapper.findAll(".desktop-preview-actions button");
    expect(buttons).toHaveLength(3);
    expect(buttons[1].attributes("disabled")).toBeUndefined();
    expect(buttons[2].attributes("disabled")).toBeUndefined();

    await buttons[0].trigger("click");
    await buttons[1].trigger("click");
    await buttons[2].trigger("click");

    expect(wrapper.emitted("open")).toHaveLength(1);
    expect(wrapper.emitted("previous")).toHaveLength(1);
    expect(wrapper.emitted("next")).toHaveLength(1);
  });

  it.each([false, true])(
    "fits the board to the measured content width with desktop turn clearance (mobile=%s)",
    async (mobile) => {
      isMobileWebApp.mockReturnValue(mobile);
      const wrapper = mountDialog();
      await flushPromises();

      expect(observe).toHaveBeenCalledWith(wrapper.get(".preview-dialog").element);
      const board = wrapper.findComponent({ name: "BoardView" });
      const bounds = vi.spyOn(wrapper.get(".board-view").element, "getBoundingClientRect");
      bounds.mockReturnValue({ width: 242 } as DOMRect);
      const height = board.props("maxSize").height;
      resizeContent(mobile ? 242 : 500);
      await wrapper.vm.$nextTick();
      expect(board.props("maxSize").width).toBe(mobile ? 242 : 183);
      expect(board.props("maxSize").height).toBe(height);

      resizeContent(0);
      await wrapper.vm.$nextTick();
      expect(board.props("maxSize").width).toBe(mobile ? 242 : 183);

      bounds.mockReturnValue({ width: 294 } as DOMRect);
      resizeContent(mobile ? 294 : 600);
      await wrapper.vm.$nextTick();
      expect(board.props("maxSize").width).toBe(mobile ? 294 : 283);
      wrapper.unmount();
      expect(disconnect).toHaveBeenCalledOnce();
    },
  );

  it("fits the mobile board to its own area when controls and the record share a row", async () => {
    isMobileWebApp.mockReturnValue(true);
    const wrapper = mountDialog();
    await flushPromises();
    const bounds = vi.spyOn(wrapper.get(".board-view").element, "getBoundingClientRect");
    const board = wrapper.findComponent({ name: "BoardView" });
    for (const width of [0, 66, 224, 314]) {
      bounds.mockReturnValue({ width } as DOMRect);
      resizeContent(600);
      await wrapper.vm.$nextTick();
      expect(board.props("maxSize").width).toBe(Math.max(1, width));
    }
    wrapper.unmount();
  });

  it("owns the board layout wrapper independently of the component roots", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    expect(wrapper.get(".board-view").element.tagName).toBe("DIV");
    expect(wrapper.get(".board-view").classes()).toContain("desktop");
    expect(wrapper.find(".board-view > .board-view-stub").exists()).toBe(true);
    expect(wrapper.find(".board-view > .board-extra-root").exists()).toBe(true);
    expect(wrapper.get(".board-view-stub").classes()).not.toContain("board-view");
    wrapper.unmount();
  });

  it("reserves mobile controls, gaps, and the record minimum before sizing the board", async () => {
    isMobileWebApp.mockReturnValue(true);
    // jsdom only reports computed styles for connected elements.
    const wrapper = mountDialog(undefined, { attachTo: document.body });
    await flushPromises();
    const board = wrapper.findComponent({ name: "BoardView" });
    const preferredHeight = board.props("maxSize").height;
    const content = wrapper.get(".preview-content").element as HTMLElement;
    const controls = wrapper.get(".mobile-controls").element as HTMLElement;
    const recordList = wrapper.get(".record-list").element as HTMLElement;
    expect(observe).toHaveBeenCalledWith(content);
    content.style.flexDirection = "column";
    content.style.rowGap = "6px";
    controls.style.marginTop = "4px";
    recordList.style.minHeight = "80px";
    vi.spyOn(controls, "getBoundingClientRect").mockReturnValue({ height: 40 } as DOMRect);
    vi.spyOn(wrapper.get(".preview-dialog").element, "getBoundingClientRect").mockReturnValue({
      width: 360,
    } as DOMRect);
    vi.spyOn(wrapper.get(".board-view").element, "getBoundingClientRect").mockReturnValue({
      width: 308,
    } as DOMRect);
    const height = vi.spyOn(content, "clientHeight", "get");
    const resizeHeight = async (value: number) => {
      height.mockReturnValue(value);
      notifyResize(content, 360, value);
      await wrapper.vm.$nextTick();
    };

    await resizeHeight(450);
    expect(board.props("maxSize").height).toBe(314);
    expect(board.props("maxSize").width).toBe(308);
    await resizeHeight(350);
    expect(board.props("maxSize").height).toBe(214);
    await resizeHeight(250);
    expect(board.props("maxSize").height).toBe(114);
    await resizeHeight(600);
    expect(board.props("maxSize").height).toBe(preferredHeight);
    wrapper.unmount();
  });

  it("observes the replacement content after changing preview files", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    const previous = wrapper.get(".preview-content").element;
    await wrapper.setProps({ path: "games/second.kif" });
    await flushPromises();
    const current = wrapper.get(".preview-content").element;
    expect(current).not.toBe(previous);
    expect(unobserve).toHaveBeenCalledWith(previous);
    expect(observe).toHaveBeenCalledWith(current);
    wrapper.unmount();
  });

  it("remeasures the content after a viewport resize without locking the smaller board size", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    const content = wrapper.get(".preview-dialog").element;
    const bounds = vi.spyOn(content, "getBoundingClientRect");
    bounds.mockReturnValue({ width: 500 } as DOMRect);
    window.dispatchEvent(new Event("resize"));
    await flushPromises();
    const board = wrapper.findComponent({ name: "BoardView" });
    expect(board.props("maxSize").width).toBe(183);

    bounds.mockReturnValue({ width: 600 } as DOMRect);
    window.dispatchEvent(new Event("resize"));
    await flushPromises();
    expect(board.props("maxSize").width).toBe(283);
    wrapper.unmount();
  });

  it("does not constrain the board to the temporary loading message width", async () => {
    const pendingLoad = createDeferred<Uint8Array>();
    openRecord.mockReturnValue(pendingLoad.promise);
    const wrapper = mountDialog();
    resizeContent(100);
    pendingLoad.resolve(new Uint8Array([1, 2, 3]));
    await flushPromises();

    expect(wrapper.findComponent({ name: "BoardView" }).props("maxSize").width).toBeGreaterThan(
      100,
    );
    wrapper.unmount();
  });

  it("installs hotkeys for controls rendered after loading", async () => {
    const wrapper = mountDialog({ matchedPly: 1 });

    expect(installHotKey).not.toHaveBeenCalled();
    await flushPromises();

    const buttons = wrapper.findAll(".desktop-controls button");
    await vi.waitFor(() => expect(installHotKey).toHaveBeenCalledTimes(buttons.length));
    expect(installHotKey.mock.calls.map(([element]) => element)).toEqual(
      buttons.map((button) => button.element),
    );

    wrapper.unmount();
    expect(uninstallHotKey).toHaveBeenCalledTimes(buttons.length);
  });

  it("updates hand pieces after a capture and a drop", async () => {
    const recordOrError = Record.newByUSI(
      "position startpos moves 7g7f 3c3d 2g2f 8c8d 2f2e 8d8e 2e2d 8e8f 2d2c 8f8g P*4c",
    );
    if (recordOrError instanceof Error) throw recordOrError;
    recordOrError.goto(0);
    parsedRecord = recordOrError;

    const wrapper = mountDialog();
    await flushPromises();

    const forwardButton = wrapper.findAll(".desktop-controls button")[5];
    const blackHandCount = () => wrapper.find(".black-hand-count").text();

    expect(blackHandCount()).toBe("0");

    for (let i = 0; i < 9; i++) {
      await forwardButton.trigger("click");
    }
    expect(parsedRecord.current.ply).toBe(9);
    expect(blackHandCount()).toBe("1");

    await forwardButton.trigger("click");
    await forwardButton.trigger("click");
    expect(blackHandCount()).toBe("0");
  });

  it("omits the dialog title and back-to-main-branch control", async () => {
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find(".title").exists()).toBe(false);
    expect(
      wrapper.findComponent({ name: "RecordView" }).props("backToMainBranchLabel"),
    ).toBeUndefined();
  });

  it("follows the elapsed time display setting", async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const recordView = wrapper.findComponent({ name: "RecordView" });
    expect(recordView.props("showElapsedTime")).toBe(true);
  });

  it("displays only the file name", async () => {
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find(".file-path").text()).toBe("example.kif");
    expect(wrapper.find(".file-path").attributes("title")).toBe("games/example.kif");
  });

  it("shows branch choices and switches the local record branch", async () => {
    parsedRecord.goBack();
    const alternateMove = parsedRecord.position.createMoveByUSI("8c8d");
    if (!alternateMove) throw new Error("Failed to create alternate test move");
    parsedRecord.append(alternateMove);
    const mainBranchNode = parsedRecord.branchBegin;
    if (!mainBranchNode.branch) throw new Error("Failed to create a branch");

    const wrapper = mountDialog();
    await flushPromises();

    const recordView = wrapper.findComponent({ name: "RecordView" });
    expect(recordView.props("showBranches")).toBe(true);

    await recordView.vm.$emit("select-branch", 0);

    expect(parsedRecord.current.sfen).toBe(mainBranchNode.sfen);
  });

  it("uses a mobile shell and portrait board layout", async () => {
    isMobileWebApp.mockReturnValue(true);
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find(".preview-dialog").exists()).toBe(true);
    expect(wrapper.get(".preview-dialog").classes()).toContain("mobile-preview");
    expect(wrapper.get(".board-view").classes()).not.toContain("desktop");
    expect(wrapper.get(".record-list").classes()).not.toContain("desktop");
    const boardView = wrapper.findComponent({ name: "BoardView" });
    expect(boardView.props("mobile")).toBe(true);
    expect((boardView.props("maxSize") as { height: number }).height).toBeGreaterThan(
      window.innerHeight * 0.42,
    );
    expect(wrapper.find(".preview-dialog").classes()).toContain("preview-dialog-constrained");
    expect(wrapper.findAll(".mobile-controls button")).toHaveLength(6);
    expect(wrapper.find(".desktop-preview-actions").exists()).toBe(false);
  });

  it("keeps full date-time metadata on desktop", async () => {
    parsedRecord.metadata.setStandardMetadata(RecordMetadataKey.START_DATETIME, "2024/01/02 12:34");
    parsedRecord.metadata.setStandardMetadata(RecordMetadataKey.TITLE, "名人戦");
    parsedRecord.metadata.setStandardMetadata(RecordMetadataKey.BLACK_NAME, "先手 太郎");
    parsedRecord.metadata.setStandardMetadata(RecordMetadataKey.WHITE_NAME, "後手 花子");
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find(".mobile-metadata").exists()).toBe(false);
    expect(wrapper.findAll(".metadata > .metadata-item")).toHaveLength(3);
    expect(wrapper.get(".metadata").text()).toContain("2024/01/02 12:34");
  });

  it("omits the time from the date and keeps mobile metadata within two rows", async () => {
    isMobileWebApp.mockReturnValue(true);
    parsedRecord.metadata.setStandardMetadata(RecordMetadataKey.START_DATETIME, "2024/01/02 12:34");
    parsedRecord.metadata.setStandardMetadata(RecordMetadataKey.TITLE, "第73期名人戦 順位戦 A級");
    parsedRecord.metadata.setStandardMetadata(RecordMetadataKey.BLACK_NAME, "先手 太郎");
    parsedRecord.metadata.setStandardMetadata(RecordMetadataKey.WHITE_NAME, "後手 花子");
    const wrapper = mountDialog();
    await flushPromises();

    const rows = wrapper.findAll(".mobile-metadata .metadata-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain("2024/01/02");
    expect(rows[0].text()).not.toContain("12:34");
    expect(rows[0].text()).toContain("第73期名人戦 順位戦 A級");
    expect(rows[1].text()).toContain("先手 太郎 vs 後手 花子");
    expect(wrapper.findAll(".metadata")).toHaveLength(1);
  });

  it("provides mobile file actions for opening and navigating preview targets", async () => {
    isMobileWebApp.mockReturnValue(true);
    const wrapper = mountDialog({
      targets: [
        { path: "games/first.kif" },
        { path: "games/example.kif", matchedPly: 1 },
        { path: "games/last.kif" },
      ],
      targetIndex: 1,
    });
    await flushPromises();

    const filePath = wrapper.get(".file-path").element;
    const actionGroup = wrapper.get(".mobile-file-actions").element;
    expect(
      filePath.compareDocumentPosition(actionGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);

    const actions = wrapper.findAll(".file-header .mobile-file-action");
    expect(actions).toHaveLength(3);
    expect(actions[0].attributes("disabled")).toBeUndefined();
    expect(actions[1].attributes("disabled")).toBeUndefined();
    expect(actions[2].attributes("disabled")).toBeUndefined();

    await actions[0].trigger("click");
    await actions[1].trigger("click");
    await actions[2].trigger("click");

    expect(wrapper.emitted("previous")).toHaveLength(1);
    expect(wrapper.emitted("next")).toHaveLength(1);
    expect(wrapper.emitted("open")).toHaveLength(1);
    expect(wrapper.get(".file-path").text()).toBe("example.kif");
  });

  it("disables unavailable target navigation on mobile", async () => {
    isMobileWebApp.mockReturnValue(true);
    const wrapper = mountDialog({
      targets: [{ path: "games/first.kif" }, { path: "games/example.kif" }],
      targetIndex: 0,
    });
    await flushPromises();

    const actions = wrapper.findAll(".file-header .mobile-file-action");
    expect(actions).toHaveLength(3);
    expect(actions[0].attributes("disabled")).toBeDefined();
    expect(actions[1].attributes("disabled")).toBeUndefined();
    expect(actions[2].attributes("disabled")).toBeUndefined();
  });

  it("shows only the open action on mobile when there is no target navigation", async () => {
    isMobileWebApp.mockReturnValue(true);
    const wrapper = mountDialog({ targets: [{ path: "games/example.kif" }] });
    await flushPromises();

    const actions = wrapper.findAll(".file-header .mobile-file-action");
    expect(actions).toHaveLength(1);
    expect(actions[0].classes()).toContain("open");
    await actions[0].trigger("click");
    expect(wrapper.emitted("open")).toHaveLength(1);
    expect(wrapper.emitted("previous")).toBeUndefined();
    expect(wrapper.emitted("next")).toBeUndefined();
  });

  it("disables mobile file actions until the record loads", async () => {
    isMobileWebApp.mockReturnValue(true);
    const pending = createDeferred<Uint8Array>();
    openRecord.mockReturnValueOnce(pending.promise);
    const wrapper = mountDialog({
      targets: [{ path: "games/first.kif" }, { path: "games/example.kif" }],
      targetIndex: 0,
    });
    await flushPromises();

    let actions = wrapper.findAll(".file-header .mobile-file-action");
    expect(actions).toHaveLength(3);
    for (const action of actions) {
      expect(action.attributes("disabled")).toBeDefined();
    }

    pending.resolve(new Uint8Array([1, 2, 3]));
    await flushPromises();
    actions = wrapper.findAll(".file-header .mobile-file-action");
    expect(actions[0].attributes("disabled")).toBeDefined();
    expect(actions[1].attributes("disabled")).toBeUndefined();
    expect(actions[2].attributes("disabled")).toBeUndefined();
  });
});
