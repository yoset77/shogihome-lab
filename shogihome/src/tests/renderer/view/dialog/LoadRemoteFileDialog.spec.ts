import { flushPromises, mount } from "@vue/test-utils";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";
import LoadRemoteFileDialog from "@/renderer/view/dialog/LoadRemoteFileDialog.vue";
import { floodgateTopURL } from "@/common/links/floodgate";
import { t } from "@/common/i18n";
import { useBusyState } from "@/renderer/store/busy";

dayjs.extend(relativeTime);

const mocks = vi.hoisted(() => ({
  closeModalDialog: vi.fn(),
  loadRemoteRecordFile: vi.fn(),
  openWebBrowser: vi.fn(),
  listFloodgatePlayingGames: vi.fn(),
  listEditions: vi.fn(),
  listGames: vi.fn(),
  addError: vi.fn(),
}));

vi.mock("@/renderer/store", () => ({ useStore: () => mocks }));
vi.mock("@/renderer/store/error", () => ({ useErrorStore: () => ({ add: mocks.addError }) }));
vi.mock("@/renderer/ipc/api", () => ({ default: { openWebBrowser: mocks.openWebBrowser } }));
vi.mock("@/renderer/external/floodgate", () => ({
  listPlayingGames: mocks.listFloodgatePlayingGames,
}));
vi.mock("@/renderer/external/wcsc", () => ({
  listEditions: mocks.listEditions,
  listGames: mocks.listGames,
}));

const floodgateGames = [
  {
    id: "wdoor+floodgate-300-10F+Mimizuku_a003b+OneOH55V29+20261219200011",
    dateTime: new Date("2026-12-19T11:00:11.000Z"),
    rule: "floodgate-300-10F",
    url: "https://wdoor.c.u-tokyo.ac.jp/shogi/x/2026/12/19/wdoor+floodgate-300-10F+Mimizuku_a003b+OneOH55V29+20261219200011.csa",
    blackName: "Mimizuku_a003b",
    whiteName: "OneOH55V29",
    ply: 2,
  },
  {
    id: "wdoor+floodgate-300-10F+sailfish2+Gokaku-v2.4-b20c512-v500+20261219200004",
    dateTime: new Date("2026-12-19T11:00:04.000Z"),
    rule: "floodgate-300-10F",
    url: "https://wdoor.c.u-tokyo.ac.jp/shogi/x/2026/12/19/wdoor+floodgate-300-10F+sailfish2+Gokaku-v2.4-b20c512-v500+20261219200004.csa",
    blackName: "sailfish2",
    whiteName: "Gokaku-v2.4-b20c512-v500",
    ply: 19,
  },
];

describe("LoadRemoteFileDialog", () => {
  const wrappers: ReturnType<typeof mount>[] = [];
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocks.listFloodgatePlayingGames.mockResolvedValue(floodgateGames);
    mocks.listEditions.mockResolvedValue([
      { name: "WCSC36", year: 2026, url: "https://example.com/games.txt" },
    ]);
    mocks.listGames.mockResolvedValue([
      { title: "Engine A vs Engine B", url: "https://example.com/game.csa" },
    ]);
  });
  afterEach(() => {
    wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
    localStorage.clear();
    expect(useBusyState().isBusy).toBe(false);
  });

  async function dialog() {
    const wrapper = mount(LoadRemoteFileDialog, {
      // jsdom only reports computed styles (used by isVisible) for connected elements.
      attachTo: document.body,
      global: { stubs: { DialogFrame: { template: "<div><slot /></div>" } } },
    });
    wrappers.push(wrapper);
    await flushPromises();
    return wrapper;
  }

  it("opens a URL without requesting game lists", async () => {
    const wrapper = await dialog();
    await wrapper.get("input.url").setValue("https://example.com/record.kif");
    await wrapper.get('button[data-hotkey="Enter"]').trigger("click");
    expect(mocks.loadRemoteRecordFile).toHaveBeenCalledExactlyOnceWith(
      "https://example.com/record.kif",
    );
    expect(mocks.closeModalDialog).toHaveBeenCalledOnce();
    expect(mocks.listFloodgatePlayingGames).not.toHaveBeenCalled();
    expect(mocks.listEditions).not.toHaveBeenCalled();
    expect(mocks.listGames).not.toHaveBeenCalled();
  });

  it("loads Floodgate playing games and filters by player name", async () => {
    const wrapper = await dialog();
    await wrapper.get('input[type="radio"][value="floodgate"]').setValue();
    await flushPromises();
    expect(mocks.listFloodgatePlayingGames).toHaveBeenCalledOnce();
    expect(wrapper.findAll(".game-list-entry")).toHaveLength(2);
    expect(wrapper.text()).toContain("Mimizuku_a003b");
    expect(wrapper.text()).toContain("sailfish2");
    expect(wrapper.text()).toContain(`${t.plyPrefix}19${t.plySuffix}`);
    expect(wrapper.findAll(".player-name.bold")).toHaveLength(0);

    await wrapper.findAll(".player-name-filter input")[0].setValue("MIMIZUKU");
    expect(wrapper.findAll(".game-list-entry")).toHaveLength(1);
    expect(wrapper.get(".game-list-entry").text()).toContain("Mimizuku_a003b");
    expect(wrapper.get(".player-name.bold").text()).toBe("Mimizuku_a003b");
    expect(mocks.listEditions).not.toHaveBeenCalled();
    expect(mocks.listGames).not.toHaveBeenCalled();
  });

  it("restores the last Floodgate selection and opens a playing game", async () => {
    localStorage.setItem("LoadRemoteFileDialog.lastTab", "floodgate");
    localStorage.setItem("LoadRemoteFileDialog.lastFloodgatePlayerName", "sail");
    const wrapper = await dialog();
    await flushPromises();
    expect(
      wrapper.get<HTMLInputElement>('input[type="radio"][value="floodgate"]').element.checked,
    ).toBe(true);
    expect(wrapper.findAll<HTMLInputElement>(".player-name-filter input")[0].element.value).toBe(
      "sail",
    );
    expect(wrapper.findAll(".game-list-entry")).toHaveLength(1);
    expect(mocks.listEditions).not.toHaveBeenCalled();
    expect(mocks.listGames).not.toHaveBeenCalled();

    await wrapper.findAll("button.reload")[0].trigger("click");
    await flushPromises();
    expect(mocks.listFloodgatePlayingGames).toHaveBeenCalledTimes(2);

    await wrapper.get(".game-list-entry button").trigger("click");
    expect(mocks.loadRemoteRecordFile).toHaveBeenCalledExactlyOnceWith(floodgateGames[1].url);
    expect(mocks.closeModalDialog).toHaveBeenCalledOnce();
    expect(localStorage.getItem("LoadRemoteFileDialog.lastTab")).toBe("floodgate");
    expect(localStorage.getItem("LoadRemoteFileDialog.lastFloodgatePlayerName")).toBe("sail");
  });

  it("reports Floodgate list errors and shows the website link", async () => {
    mocks.listFloodgatePlayingGames.mockRejectedValue(new Error("network error"));
    const wrapper = await dialog();
    await wrapper.get('input[type="radio"][value="floodgate"]').setValue();
    await flushPromises();
    expect(mocks.addError).toHaveBeenCalledOnce();
    expect(wrapper.findAll(".game-list-entry")).toHaveLength(0);
    await wrapper.get(".reference .link").trigger("click");
    expect(mocks.openWebBrowser).toHaveBeenCalledExactlyOnceWith(floodgateTopURL);
  });

  it("still loads and opens WCSC games", async () => {
    const wrapper = await dialog();
    await wrapper.get('input[type="radio"][value="wcsc"]').setValue();
    await flushPromises();
    expect(mocks.listEditions).toHaveBeenCalled();
    expect(mocks.listGames).toHaveBeenCalledWith("https://example.com/games.txt");
    expect(wrapper.get(".game-header").text()).toBe("Engine A vs Engine B");
    await wrapper.get(".game-list-entry button").trigger("click");
    expect(mocks.loadRemoteRecordFile).toHaveBeenCalledExactlyOnceWith(
      "https://example.com/game.csa",
    );
    expect(mocks.addError).not.toHaveBeenCalled();
    expect(mocks.listFloodgatePlayingGames).not.toHaveBeenCalled();
  });
});
