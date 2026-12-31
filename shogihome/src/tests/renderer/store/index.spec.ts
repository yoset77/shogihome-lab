import api, { API, isMobileWebApp } from "@/renderer/ipc/api";
import {
  exportCSA,
  exportJKFString,
  exportKI2,
  exportKIF,
  ImmutablePosition,
  InitialPositionSFEN,
  Move,
  Position,
  Record,
  RecordMetadataKey,
  SpecialMoveType,
} from "tsshogi";
import fs from "node:fs";
import { ref, watch } from "vue";
import { createStore } from "@/renderer/store/index";
import { newGameResults } from "@/common/game/results";
import { RecordCustomData, RecordManager } from "@/renderer/store/record";
import { normalizeSfen } from "@/common/usi/sfen";
import * as audio from "@/renderer/devices/audio";
import { gameSettings10m30s } from "@/tests/mock/game";
import { GameManager } from "@/renderer/store/game";
import { AppState, ResearchState } from "@/common/control/state";
import { AnalysisManager } from "@/renderer/store/analysis";
import { analysisSettings } from "@/tests/mock/analysis";
import { researchSettings } from "@/tests/mock/research";
import { convert } from "encoding-japanese";
import { Mocked, MockedClass } from "vitest";
import { useAppSettings } from "@/renderer/store/settings";
import {
  buildUpdatedAppSettings,
  defaultAppSettings,
  Tab,
  TabPaneType,
} from "@/common/settings/app";
import { useMessageStore } from "@/renderer/store/message";
import { useBusyState } from "@/renderer/store/busy";
import { useErrorStore } from "@/renderer/store/error";
import { useConfirmationStore } from "@/renderer/store/confirm";
import { RecordFileFormat } from "@/common/file/record";
import { mateSearchSettings } from "@/tests/mock/mate";
import { MateSearchManager } from "@/renderer/store/mate";
import { ResearchManager } from "@/renderer/store/research";
import type { VisionEditSession } from "@/renderer/vision/types";
import { useToastStore } from "@/renderer/store/toast";
import { t } from "@/common/i18n";
import type { AnalysisJobStatus } from "@/common/analysis/types";
import type { GameSnapshot } from "@/common/game/protocol";
import type { JobSummary } from "@/common/jobs/types";
import { ApiResponseError } from "@/renderer/api/client";
import { snapshotRecord } from "@/common/record/snapshot";
import * as jobStorage from "@/renderer/store/job_storage";
import { flushRecordForWebApp } from "@/renderer/store/webapp";
import { issueTempFileURI } from "@/common/uri";

vi.mock("@/renderer/devices/audio.js");
vi.mock("@/renderer/ipc/api.js");
vi.mock("@/renderer/store/game.js");
vi.mock("@/renderer/store/analysis.js");
vi.mock("@/renderer/store/mate.js");
vi.mock("@/renderer/store/book.ts", () => ({
  useBookStore: vi.fn().mockReturnValue({
    openBook: vi.fn().mockResolvedValue(undefined),
    onChangePosition: vi.fn(),
    onShowBookSelectDialog: vi.fn(),
  }),
}));
vi.mock("@/renderer/store/research.js", () => {
  const mock = {
    on: vi.fn().mockReturnThis(),
    launch: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    updatePosition: vi.fn(),
    isPaused: vi.fn().mockReturnValue(false),
    pause: vi.fn(),
    unpause: vi.fn(),
    getMultiPV: vi.fn(),
    setMultiPV: vi.fn(),
    isSessionExists: vi.fn().mockReturnValue(false),
  };
  return {
    ResearchManager: vi.fn().mockImplementation(function () {
      return mock;
    }),
  };
});

const mockAudio = audio as Mocked<typeof audio>;
const mockAPI = api as Mocked<API>;
const mockGameManager = GameManager as MockedClass<typeof GameManager>;
const mockAnalysisManager = AnalysisManager as MockedClass<typeof AnalysisManager>;
const mockMateSearchManager = MateSearchManager as MockedClass<typeof MateSearchManager>;
const mockResearchManager = new ResearchManager() as Mocked<ResearchManager>;

const sampleKIF = `
手合割：平手
手数----指手---------消費時間--
   1 ２六歩(27)   ( 0:00/00:00:00)
*通常コメント
   2 ８四歩(83)   ( 0:00/00:00:00)
*#評価値=108
   3 ７六歩(77)   ( 0:00/00:00:00)
   4 ８五歩(84)   ( 0:00/00:00:00)
   5 ７七角(88)   ( 0:00/00:00:00)
   6 ３二金(41)   ( 0:00/00:00:00)
   7 ６八銀(79)   ( 0:00/00:00:00)
   8 ３四歩(33)   ( 0:00/00:00:00)
   9 ７八金(69)   ( 0:00/00:00:00)
  10 ４二銀(31)   ( 0:00/00:00:00)
`;

const sampleKIF2 = `
手合割：平手
手数----指手---------消費時間--
   1 １六歩(17)   ( 0:00/00:00:00)
   2 １四歩(13)   ( 0:00/00:00:00)
   3 ３八銀(39)   ( 0:00/00:00:00)
`;

const sampleCSA = `V2.2
P1 *  *  *  *  *  *  * -KE * 
P2 *  *  *  *  *  * -KI-OU * 
P3 *  *  *  *  *  * -KI-FU+KE
P4 *  *  *  *  *  *  *  *  * 
P5 *  *  *  *  *  *  *  *  * 
P6 *  *  *  *  *  * -KA * +FU
P7 *  *  *  *  *  *  *  *  * 
P8 *  *  *  *  *  *  *  *  * 
P9 *  *  *  *  *  *  *  *  * 
P+00HI00HI00KI00KI
P-00AL
+
+1321NK,T0
'読み飛ばすコメント
'*初手へのコメント
'** 30011 2b2a
-2221OU,T0
'** 30010
+0013KE,T0
'** 30009
-2122OU,T0
'** 30008
+0012KI,T0
'** 30007
-2212OU,T0
'** 30006
+0011HI,T0
'** 30005
-1211OU,T0
'** 30004
+0021KI,T0
'** 30003
-1112OU,T0
'** 30002
+0011HI,T0
'** 30001
%TSUMI,T0
`;

const sampleBranchKIF = `
手合割：平手
手数----指手---------消費時間--
1 ２六歩(27) ( 0:00/0:00:00)
2 ８四歩(83) ( 0:00/0:00:00)
3 ２五歩(26) ( 0:00/0:00:00)
4 ８五歩(84) ( 0:00/0:00:00)
5 ７八金(69) ( 0:00/0:00:00)
6 ３二金(41) ( 0:00/0:00:00)
7 ３八銀(39) ( 0:00/0:00:00)+
8 ７二銀(71) ( 0:00/0:00:00)
9 中断 ( 0:00/0:00:00)

変化：7手
7 ２四歩(25) ( 0:00/0:00:00)
`;

const sampleEncodingKIF = `手合割：平手
手数----指手---------消費時間--
   1 ２六歩(27)   ( 0:00/00:00:00)
   2 ８四歩(83)   ( 0:00/00:00:00)
**評価値=80
*
*#評価値=-60
   3 ７六歩(77)   ( 0:00/00:00:00)
**詰み=先手勝ち
*
*#詰み=後手勝ち
   4 ８五歩(84)   ( 0:00/00:00:00)
**詰み=先手勝ち:15手
*
*#詰み=後手勝ち:8手`;

describe("store/index", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    mockGameManager.prototype.on.mockReturnThis();
    mockAnalysisManager.prototype.on.mockReturnThis();
    mockMateSearchManager.prototype.on.mockReturnThis();
  });

  afterEach(async () => {
    flushRecordForWebApp(new Record(), { force: true });
    vi.useRealTimers();
    vi.clearAllMocks();
    while (useMessageStore().hasMessage) {
      useMessageStore().dequeue();
    }
    useErrorStore().clear();
    useToastStore().clear();
    await useAppSettings().updateAppSettings(defaultAppSettings());
  });

  it("uses the ordinary game action to reconnect instead of starting another game", async () => {
    const retained = vi
      .spyOn(GameManager.prototype, "hasRetainedSession", "get")
      .mockReturnValue(true);
    try {
      mockGameManager.prototype.resume.mockResolvedValue(true);
      const store = createStore();
      store.showGameDialog();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(mockGameManager.prototype.resume).toHaveBeenCalledOnce();
      expect(mockGameManager.prototype.start).not.toHaveBeenCalled();
      expect(store.appState).not.toBe(AppState.GAME_DIALOG);
    } finally {
      retained.mockRestore();
    }
  });

  it("offers a durable candidate through the ordinary game action without a new dialog", async () => {
    const retained = vi
      .spyOn(GameManager.prototype, "hasRetainedSession", "get")
      .mockReturnValue(false);
    const candidate = vi
      .spyOn(GameManager.prototype, "hasRecoveryCandidate", "get")
      .mockReturnValue(true);
    try {
      mockGameManager.prototype.recover.mockImplementation(async (confirm) => confirm());
      const store = createStore();
      expect(store.hasRetainedGame).toBe(false);
      expect(store.hasGameRecoveryCandidate).toBe(true);
      store.showGameDialog();
      expect(useConfirmationStore().message).toBe(t.gameReconnect);
      expect(store.appState).toBe(AppState.NORMAL);
      useConfirmationStore().cancel();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(mockGameManager.prototype.recover).toHaveBeenCalledOnce();
      expect(mockGameManager.prototype.start).not.toHaveBeenCalled();
      expect(mockGameManager.prototype.resume).not.toHaveBeenCalled();
      expect(useToastStore().toasts).toEqual([]);
    } finally {
      retained.mockRestore();
      candidate.mockRestore();
      mockGameManager.prototype.recover.mockReset();
    }
  });

  describe("durable game recovery feedback", () => {
    beforeEach(() => {
      vi.spyOn(GameManager.prototype, "hasRetainedSession", "get").mockReturnValue(false);
      vi.spyOn(GameManager.prototype, "hasRecoveryCandidate", "get").mockReturnValue(true);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      mockGameManager.prototype.recover.mockReset();
    });

    it("notifies when manual recovery is unavailable and the candidate remains", async () => {
      mockGameManager.prototype.recover.mockResolvedValue(false);
      const store = createStore();
      store.showGameDialog();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(store.appState).toBe(AppState.NORMAL);
      expect(useConfirmationStore().message).toBeUndefined();
      expect(useToastStore().toasts).toEqual([
        expect.objectContaining({
          type: "warning",
          message: t.gameRecoveryUnavailable,
          key: "game-recovery-unavailable",
          count: 1,
        }),
      ]);
      expect(mockGameManager.prototype.start).not.toHaveBeenCalled();

      store.showGameDialog();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(store.appState).toBe(AppState.NORMAL);
      expect(mockGameManager.prototype.recover).toHaveBeenCalledTimes(2);
      expect(useToastStore().toasts).toHaveLength(1);
      expect(useToastStore().toasts[0].count).toBe(2);
    });

    it("opens game settings on the first click after candidate cleanup without a toast", async () => {
      const candidate = vi.spyOn(GameManager.prototype, "hasRecoveryCandidate", "get");
      mockGameManager.prototype.recover.mockImplementation(async () => {
        candidate.mockReturnValue(false);
        return false;
      });
      const store = createStore();
      store.showGameDialog();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(store.appState).toBe(AppState.GAME_DIALOG);
      expect(useToastStore().toasts).toEqual([]);
      expect(mockGameManager.prototype.recover).toHaveBeenCalledOnce();
      expect(mockGameManager.prototype.start).not.toHaveBeenCalled();
    });

    it("does not notify when recovery starts, including while reconnection is pending", async () => {
      mockGameManager.prototype.recover.mockResolvedValue(true);
      const store = createStore();
      store.showGameDialog();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(mockGameManager.prototype.recover).toHaveBeenCalledOnce();
      expect(useToastStore().toasts).toEqual([]);
      expect(store.appState).not.toBe(AppState.GAME_DIALOG);
    });

    it.each([true, false])(
      "handles an unavailable recovery after confirmation (candidate retained: %s)",
      async (retained) => {
        const candidate = vi.spyOn(GameManager.prototype, "hasRecoveryCandidate", "get");
        mockGameManager.prototype.recover.mockImplementation(async (confirm) => {
          await confirm();
          candidate.mockReturnValue(retained);
          return false;
        });
        const store = createStore();
        store.showGameDialog();
        expect(useConfirmationStore().message).toBe(t.gameReconnect);
        useConfirmationStore().ok();
        await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
        expect(store.appState).toBe(retained ? AppState.NORMAL : AppState.GAME_DIALOG);
        expect(useToastStore().toasts).toEqual(
          retained ? [expect.objectContaining({ message: t.gameRecoveryUnavailable })] : [],
        );
        expect(mockGameManager.prototype.start).not.toHaveBeenCalled();
      },
    );

    it("does not open settings if a cancelled candidate is removed", async () => {
      const candidate = vi.spyOn(GameManager.prototype, "hasRecoveryCandidate", "get");
      mockGameManager.prototype.recover.mockImplementation(async (confirm) => {
        const confirmed = await confirm();
        candidate.mockReturnValue(false);
        return confirmed;
      });
      const store = createStore();
      store.showGameDialog();
      expect(useConfirmationStore().message).toBe(t.gameReconnect);
      useConfirmationStore().cancel();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(store.appState).toBe(AppState.NORMAL);
      expect(useToastStore().toasts).toEqual([]);
      expect(mockGameManager.prototype.start).not.toHaveBeenCalled();
    });

    it.each(["existing", "reported", "thrown"] as const)(
      "keeps an error as the only feedback after candidate cleanup (%s)",
      async (source) => {
        const candidate = vi.spyOn(GameManager.prototype, "hasRecoveryCandidate", "get");
        const error = new TypeError("Offline");
        if (source === "existing") useErrorStore().add(error);
        mockGameManager.prototype.recover.mockImplementation(async () => {
          candidate.mockReturnValue(false);
          if (source === "thrown") throw error;
          if (source === "reported") useErrorStore().add(error);
          return false;
        });
        const store = createStore();
        store.showGameDialog();
        await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
        expect(useErrorStore().errors).toEqual([{ message: error.message, count: 1 }]);
        expect(useToastStore().toasts).toEqual([]);
        expect(store.appState).toBe(AppState.NORMAL);
      },
    );

    it.each([false, true])(
      "does not notify or open settings after startup cleanup (reload: %s)",
      async (reload) => {
        vi.spyOn(jobStorage, "isReloadNavigation").mockReturnValue(reload);
        const candidate = vi.spyOn(GameManager.prototype, "hasRecoveryCandidate", "get");
        mockGameManager.prototype.recover.mockImplementation(async () => {
          candidate.mockReturnValue(false);
          return false;
        });
        const store = createStore();
        await store.initializeJobs();
        expect(mockGameManager.prototype.recover).toHaveBeenCalledOnce();
        expect(useToastStore().toasts).toEqual([]);
        expect(store.appState).toBe(AppState.NORMAL);
        expect(mockGameManager.prototype.start).not.toHaveBeenCalled();
      },
    );

    it("does not notify after the app leaves the normal state", async () => {
      const recovered = Promise.withResolvers<boolean>();
      mockGameManager.prototype.recover.mockReturnValue(recovered.promise);
      const store = createStore();
      store.showGameDialog();
      store.showMateSearchDialog();
      vi.spyOn(GameManager.prototype, "hasRecoveryCandidate", "get").mockReturnValue(false);
      recovered.resolve(false);
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(store.appState).toBe(AppState.MATE_SEARCH_DIALOG);
      expect(useToastStore().toasts).toEqual([]);
    });
  });

  it("offers recovery on ordinary startup and only prompts once during initialization", async () => {
    const navigation = vi.spyOn(jobStorage, "isReloadNavigation").mockReturnValue(false);
    const retained = vi
      .spyOn(GameManager.prototype, "hasRetainedSession", "get")
      .mockReturnValue(false);
    const candidate = vi
      .spyOn(GameManager.prototype, "hasRecoveryCandidate", "get")
      .mockReturnValue(true);
    try {
      mockGameManager.prototype.recover.mockImplementation(async (confirm) => confirm());
      const store = createStore();
      const initialized = store.initializeJobs();
      expect(useConfirmationStore().message).toBe(t.gameReconnect);
      useConfirmationStore().cancel();
      await initialized;
      expect(useConfirmationStore().message).toBeUndefined();
      expect(mockGameManager.prototype.recover).toHaveBeenCalledOnce();
      expect(mockGameManager.prototype.resume).not.toHaveBeenCalled();
      expect(mockGameManager.prototype.reconcilePending).toHaveBeenCalledOnce();
      expect(mockAnalysisManager.prototype.reconcilePending).toHaveBeenCalledOnce();
      expect(useBusyState().isBusy).toBe(false);
      store.showGameDialog();
      expect(useConfirmationStore().message).toBe(t.gameReconnect);
      useConfirmationStore().cancel();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(mockGameManager.prototype.recover).toHaveBeenCalledTimes(2);
      expect(mockGameManager.prototype.start).not.toHaveBeenCalled();
    } finally {
      navigation.mockRestore();
      retained.mockRestore();
      candidate.mockRestore();
      mockGameManager.prototype.recover.mockReset();
    }
  });

  it("retries a candidate through the ordinary game action after startup recovery fails", async () => {
    const navigation = vi.spyOn(jobStorage, "isReloadNavigation").mockReturnValue(false);
    const retained = vi
      .spyOn(GameManager.prototype, "hasRetainedSession", "get")
      .mockReturnValue(false);
    const candidate = vi
      .spyOn(GameManager.prototype, "hasRecoveryCandidate", "get")
      .mockReturnValue(true);
    const unreachable = vi
      .spyOn(GameManager.prototype, "recoveryUnreachable", "get")
      .mockReturnValue(true);
    try {
      // A transient recovery failure is converted to `false` by GameManager;
      // startup then reports it with a warning toast instead of a modal error.
      mockGameManager.prototype.recover
        .mockResolvedValueOnce(false)
        .mockImplementation(async (confirm) => confirm());
      const store = createStore();
      await store.initializeJobs();
      expect(useErrorStore().errors).toEqual([]);
      expect(useToastStore().toasts).toEqual([
        expect.objectContaining({
          type: "warning",
          message: t.gameRecoveryUnavailable,
          key: "game-recovery-unavailable",
        }),
      ]);
      expect(store.hasGameRecoveryCandidate).toBe(true);
      expect(mockGameManager.prototype.recover).toHaveBeenCalledOnce();
      store.showGameDialog();
      expect(useConfirmationStore().message).toBe(t.gameReconnect);
      useConfirmationStore().cancel();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(mockGameManager.prototype.recover).toHaveBeenCalledTimes(2);
      expect(mockGameManager.prototype.start).not.toHaveBeenCalled();
      expect(mockGameManager.prototype.resume).not.toHaveBeenCalled();
      expect(store.appState).toBe(AppState.NORMAL);
    } finally {
      navigation.mockRestore();
      retained.mockRestore();
      candidate.mockRestore();
      unreachable.mockRestore();
      mockGameManager.prototype.recover.mockReset();
    }
  });

  it("does not warn at startup when recovery is unavailable for a non-connectivity reason", async () => {
    const navigation = vi.spyOn(jobStorage, "isReloadNavigation").mockReturnValue(false);
    const retained = vi
      .spyOn(GameManager.prototype, "hasRetainedSession", "get")
      .mockReturnValue(false);
    const candidate = vi
      .spyOn(GameManager.prototype, "hasRecoveryCandidate", "get")
      .mockReturnValue(true);
    const unreachable = vi
      .spyOn(GameManager.prototype, "recoveryUnreachable", "get")
      .mockReturnValue(false);
    try {
      // Recover() also returns false for normal states (another tab holds the
      // guard, the game is finishing), which must stay silent at startup.
      mockGameManager.prototype.recover.mockResolvedValueOnce(false);
      const store = createStore();
      await store.initializeJobs();
      expect(useErrorStore().errors).toEqual([]);
      expect(useToastStore().toasts).toEqual([]);
      expect(store.hasGameRecoveryCandidate).toBe(true);
      expect(store.appState).toBe(AppState.NORMAL);
    } finally {
      navigation.mockRestore();
      retained.mockRestore();
      candidate.mockRestore();
      unreachable.mockRestore();
      mockGameManager.prototype.recover.mockReset();
    }
  });

  it("preserves automatic reload recovery without an extra durable-candidate prompt", async () => {
    const navigation = vi.spyOn(jobStorage, "isReloadNavigation").mockReturnValue(true);
    const retained = vi
      .spyOn(GameManager.prototype, "hasRetainedSession", "get")
      .mockReturnValue(true);
    try {
      mockGameManager.prototype.resume.mockResolvedValue(true);
      await createStore().initializeJobs();
      expect(mockGameManager.prototype.resume).toHaveBeenCalledOnce();
      expect(mockGameManager.prototype.recover).not.toHaveBeenCalled();
      expect(useConfirmationStore().message).toBeUndefined();
    } finally {
      navigation.mockRestore();
      retained.mockRestore();
    }
  });

  it("resets game PV monitors without removing the research monitor", async () => {
    vi.useFakeTimers();
    const store = createStore();
    const reset = mockGameManager.prototype.on.mock.calls.find(
      ([event]) => event === "resetMonitor",
    )![1] as (sessionID: number) => void;
    const position = new Position();
    store.updateUSIInfo(200200, position, "Old Black Engine", { pv: ["7g7f"] });
    store.updateUSIInfo(200201, position, "Old White Engine", { pv: ["2g2f"] });
    store.updateUSIInfo(200000, position, "Research Engine", { pv: ["2h3h"] });
    await vi.advanceTimersByTimeAsync(500);
    expect(store.usiMonitors).toHaveLength(3);
    reset(200200);
    reset(200201);
    expect(store.usiMonitors.map((monitor) => monitor.name)).toEqual(["Research Engine"]);
  });

  it.each([
    ["takeback", false],
    ["engine", true],
    [undefined, true],
  ] as const)(
    "suppresses the generic game-end message only after a failed takeback (%s)",
    (error, showsMessage) => {
      const status = {
        state: "failed",
        gameNumber: 1,
        ...(error ? { error } : {}),
      } as GameSnapshot;
      const isActive = vi.spyOn(GameManager.prototype, "isActive", "get").mockReturnValue(true);
      const snapshot = vi.spyOn(GameManager.prototype, "status", "get").mockReturnValue(status);
      try {
        const store = createStore();
        const onStatus = mockGameManager.prototype.on.mock.calls.find(
          ([event]) => event === "status",
        )![1] as () => void;
        onStatus();
        expect(store.appState).toBe(AppState.GAME);

        const onGameEnd = mockGameManager.prototype.on.mock.calls.find(
          ([event]) => event === "gameEnd",
        )![1] as (results: ReturnType<typeof newGameResults>, result: SpecialMoveType) => void;
        onGameEnd({ ...newGameResults("Black", "White"), total: 1 }, SpecialMoveType.INTERRUPT);

        expect(store.appState).toBe(AppState.NORMAL);
        expect(useMessageStore().hasMessage).toBe(showsMessage);
        if (showsMessage) expect(useMessageStore().message.text).toContain(t.gameEnded);
      } finally {
        isActive.mockRestore();
        snapshot.mockRestore();
      }
    },
  );

  it("uses the ordinary analysis action to recover existing work without a new POST", async () => {
    const retained = vi
      .spyOn(AnalysisManager.prototype, "hasRetainedJob", "get")
      .mockReturnValue(true);
    try {
      mockAnalysisManager.prototype.resume.mockResolvedValue(true);
      const store = createStore();
      store.showAnalysisDialog();
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(mockAnalysisManager.prototype.resume).toHaveBeenCalledOnce();
      expect(mockAnalysisManager.prototype.start).not.toHaveBeenCalled();
      expect(store.appState).not.toBe(AppState.ANALYSIS_DIALOG);
    } finally {
      retained.mockRestore();
    }
  });

  it("puzzle results, revealing the answer, and moving to another puzzle", async () => {
    const nextMoveSFEN = InitialPositionSFEN.STANDARD;
    const evaluationSFEN = nextMoveSFEN.replace(" b ", " w ");
    const puzzles = [
      { type: "next_move", sfen: nextMoveSFEN, correct_move: "7g7f", win_rate_best: 75 },
      { type: "evaluation", sfen: evaluationSFEN, correct_move: "8c8d", engine_eval: 0.7 },
    ];
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url === "/puzzles-manifest.json" ? [{ file: "test.json", count: 2 }] : puzzles,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const random = vi.spyOn(Math, "random").mockReturnValue(0);

    try {
      const store = createStore();
      await store.startPuzzle();
      expect(store.puzzle?.sfen).toBe(nextMoveSFEN);
      useMessageStore().dequeue();

      store.doMove(store.record.position.createMoveByUSI("2g2f")!);
      expect(store.puzzleResult).toMatchObject({ status: "incorrect", sfen: nextMoveSFEN });
      expect(store.appState).toBe(AppState.PUZZLE);
      expect(store.record.current.ply).toBe(0);
      store.nextPuzzle();
      expect(store.puzzle?.sfen).toBe(nextMoveSFEN);

      store.closePuzzleResult();
      expect(store.puzzleResult).toBeNull();
      expect(store.appState).toBe(AppState.PUZZLE);
      store.doMove(store.record.position.createMoveByUSI("2g2f")!);
      store.revealPuzzleAnswer();
      expect(store.puzzleResult).toMatchObject({
        status: "revealed",
        sfen: nextMoveSFEN,
      });
      expect(store.puzzleResult?.text).toContain(`${t.correctAnswer}: ▲`);
      expect(store.puzzleResult?.text).toContain("７六歩");
      expect(store.appState).toBe(AppState.NORMAL);
      expect(store.record.current.ply).toBe(0);
      expect(JSON.parse(localStorage.getItem("shogihome-puzzle-history") || "{}")).toEqual({});

      store.nextPuzzle();
      expect(store.puzzle?.sfen).toBe(evaluationSFEN);
      expect(store.puzzleResult).toBeNull();
      useMessageStore().dequeue();
      store.answerEvaluation(4);
      expect(store.puzzleResult?.status).toBe("evaluation");
      expect(store.appState).toBe(AppState.NORMAL);
      expect(JSON.parse(localStorage.getItem("shogihome-puzzle-history") || "{}")).toEqual({});

      store.nextPuzzle();
      expect(store.puzzle?.sfen).toBe(nextMoveSFEN);
      useMessageStore().dequeue();
      store.doMove(store.record.position.createMoveByUSI("7g7f")!);
      expect(store.puzzleResult?.status).toBe("correct");
      expect(store.appState).toBe(AppState.NORMAL);
      expect(store.record.current.ply).toBe(1);
      expect(JSON.parse(localStorage.getItem("shogihome-puzzle-history") || "{}")).toHaveProperty(
        nextMoveSFEN,
      );

      store.nextPuzzle();
      expect(store.puzzle?.sfen).toBe(evaluationSFEN);
      useMessageStore().dequeue();
      store.answerEvaluation(0);
      expect(store.puzzleResult?.status).toBe("evaluation");
      expect(JSON.parse(localStorage.getItem("shogihome-puzzle-history") || "{}")).toHaveProperty(
        evaluationSFEN,
      );

      store.nextPuzzle();
      expect(store.puzzle?.sfen).toBe(nextMoveSFEN);
      useMessageStore().dequeue();
      store.closePuzzleResult();
      expect(store.puzzleResult).toBeNull();
    } finally {
      random.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the puzzle result when starting the next puzzle fails", async () => {
    const sfen = InitialPositionSFEN.STANDARD;
    const puzzles = [
      { type: "next_move", sfen, correct_move: "7g7f" },
      { type: "evaluation", sfen: sfen.replace(" b ", " w "), correct_move: "8c8d" },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        json: async () =>
          url === "/puzzles-manifest.json" ? [{ file: "test.json", count: 2 }] : puzzles,
      })),
    );
    const random = vi.spyOn(Math, "random").mockReturnValue(0);

    try {
      const store = createStore();
      await store.startPuzzle();
      useMessageStore().dequeue();
      store.doMove(store.record.position.createMoveByUSI("7g7f")!);
      const result = store.puzzleResult;
      expect(result?.status).toBe("correct");

      localStorage.setItem("shogihome-puzzle-history", "invalid JSON");
      store.nextPuzzle();
      expect(useErrorStore().hasError).toBe(true);
      expect(store.puzzleResult).toEqual(result);
      expect(store.puzzle).toBeNull();
      expect(store.appState).toBe(AppState.NORMAL);

      localStorage.removeItem("shogihome-puzzle-history");
      store.nextPuzzle();
      expect(store.puzzleResult).toBeNull();
      expect(store.puzzle?.sfen).toBe(puzzles[1].sfen);
      expect(store.appState).toBe(AppState.PUZZLE);
    } finally {
      random.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("updateUSIInfo", () => {
    vi.useFakeTimers();
    const usi = "position startpos moves 7g7f";
    const position = Position.newBySFEN(
      "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2",
    ) as ImmutablePosition;
    const store = createStore();
    store.pasteRecord(usi);
    store.updateUSIInfo(101, position, "Engine A", {
      depth: 8,
      scoreCP: 138,
      pv: ["8c8d", "2g2f", "foo", "bar"],
    });
    vi.runOnlyPendingTimers();
    expect(store.usiMonitors).toHaveLength(1);
    expect(store.usiMonitors[0].sfen).toBe(
      "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 1",
    );
    expect(store.usiMonitors[0].infoList.length).toBe(1);
    expect(store.usiMonitors[0].infoList[0].depth).toBe(8);
    expect(store.usiMonitors[0].infoList[0].score).toBe(138);
    expect(store.usiMonitors[0].infoList[0].pv).toEqual(["8c8d", "2g2f", "foo", "bar"]);
    expect(store.usiMonitors[0].infoList[0].text).toBe("☖８四歩☗２六歩 ...");
    store.updateUSIInfo(101, position, "Engine A", {
      depth: 10,
      scoreCP: 213,
    });
    store.updateUSIInfo(
      102,
      position,
      "Engine B",
      { depth: 9, scoreCP: -89 },
      position.createMoveByUSI("8c8d") as Move,
    );
    vi.runOnlyPendingTimers();
    expect(store.usiMonitors).toHaveLength(2);
    expect(store.usiMonitors[0].infoList).toHaveLength(2);
    expect(store.usiMonitors[0].infoList[0].depth).toBe(10);
    expect(store.usiMonitors[0].infoList[0].score).toBe(213);
    expect(store.usiMonitors[0].latestInfo).toHaveLength(1);
    expect(store.usiMonitors[0].latestInfo[0].score).toBe(213);
    expect(store.usiMonitors[0].ponderMove).toBeUndefined();
    expect(store.usiMonitors[1].infoList).toHaveLength(1);
    expect(store.usiMonitors[1].infoList[0].depth).toBe(9);
    expect(store.usiMonitors[1].infoList[0].score).toBe(-89);
    expect(store.usiMonitors[1].latestInfo).toHaveLength(1);
    expect(store.usiMonitors[1].latestInfo[0].score).toBe(-89);
    expect(store.usiMonitors[1].ponderMove).toBe("☖８四歩");
  });

  it("updateUSIInfo with multipv", () => {
    vi.useFakeTimers();
    const usi = "position startpos moves 7g7f";
    const position = Position.newBySFEN(
      "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2",
    ) as ImmutablePosition;
    const store = createStore();
    store.pasteRecord(usi);

    store.updateUSIInfo(101, position, "Engine A", {
      depth: 11,
      scoreCP: 198,
      multipv: 1,
      pv: ["8c8d", "2g2f"],
    });
    store.updateUSIInfo(101, position, "Engine A", {
      depth: 11,
      scoreCP: 170,
      multipv: 2,
      pv: ["3c3e", "2g2f"],
    });
    store.updateUSIInfo(101, position, "Engine A", {
      depth: 11,
      scoreCP: 169,
      multipv: 3,
      pv: ["5c5d", "2g2f"],
    });
    vi.runOnlyPendingTimers();
    expect(store.usiMonitors[0].latestInfo).toHaveLength(3);
    expect(store.usiMonitors[0].latestInfo[0].score).toBe(198);
    expect(store.usiMonitors[0].latestInfo[1].score).toBe(170);
    expect(store.usiMonitors[0].latestInfo[2].score).toBe(169);

    store.updateUSIInfo(101, position, "Engine A", {
      depth: 12,
      scoreCP: 187,
      multipv: 1,
      pv: ["8c8d", "2g2f"],
    });
    store.updateUSIInfo(101, position, "Engine A", {
      depth: 12,
      scoreCP: 181,
      multipv: 2,
      pv: ["3c3e", "2g2f"],
    });
    vi.runOnlyPendingTimers();
    expect(store.usiMonitors[0].latestInfo).toHaveLength(3);
    expect(store.usiMonitors[0].latestInfo[0].score).toBe(187);
    expect(store.usiMonitors[0].latestInfo[1].score).toBe(181);
    expect(store.usiMonitors[0].latestInfo[2].score).toBe(169); // 3rd move is not updated

    store.updateUSIInfo(101, position, "Engine A", {
      depth: 13,
      scoreCP: 210,
      multipv: 1,
      pv: ["8c8d", "2g2f"],
    });
    store.updateUSIInfo(101, position, "Engine A", {
      depth: 13,
      scoreCP: 152,
      multipv: 2,
      pv: ["3c3e", "2g2f"],
    });
    vi.runOnlyPendingTimers();
    // 3rd move is ignored because it is not updated in the two previous infoList
    expect(store.usiMonitors[0].latestInfo).toHaveLength(2);
    expect(store.usiMonitors[0].latestInfo[0].score).toBe(210);
    expect(store.usiMonitors[0].latestInfo[1].score).toBe(152);

    store.updateUSIInfo(101, position, "Engine A", {
      depth: 13,
      scoreCP: 231,
      multipv: 1,
      pv: ["3c3e", "2g2f"],
    });
    vi.runOnlyPendingTimers();
    // 3c3e is promoted to the best move
    expect(store.usiMonitors[0].latestInfo).toHaveLength(1);
    expect(store.usiMonitors[0].latestInfo[0].score).toBe(231);
  });

  it("endUSIInfoIteration", () => {
    vi.useFakeTimers();
    const usi = "position startpos moves 7g7f";
    const position = Position.newBySFEN(
      "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2",
    ) as ImmutablePosition;
    const store = createStore();
    store.pasteRecord(usi);

    store.updateUSIInfo(101, position, "Engine A", { depth: 8, scoreCP: 65, pv: ["8c8d"] });
    store.updateUSIInfo(102, position, "Engine B", { depth: 6, scoreCP: -20, pv: ["3c3d"] });
    vi.runOnlyPendingTimers();

    store.updateUSIInfo(101, position, "Engine A", { depth: 11, scoreCP: 198, pv: ["8c8d"] });
    store.updateUSIInfo(102, position, "Engine B", { depth: 9, scoreCP: -89, pv: ["3c3d"] });
    store.endUSIIteration(101);
    vi.runOnlyPendingTimers();
    expect(store.usiMonitors).toHaveLength(2);
    expect(store.usiMonitors[0].infoList).toHaveLength(2);
    expect(store.usiMonitors[0].refreshOnNextUpdate).toBeTruthy();
    expect(store.usiMonitors[1].infoList).toHaveLength(2);
    expect(store.usiMonitors[1].refreshOnNextUpdate).toBeFalsy();

    store.updateUSIInfo(101, position, "Engine A", { depth: 12, scoreCP: 72, pv: ["5c5d"] });
    store.updateUSIInfo(102, position, "Engine B", { depth: 10, scoreCP: 32, pv: ["5c5d"] });
    vi.runOnlyPendingTimers();
    expect(store.usiMonitors).toHaveLength(2);
    expect(store.usiMonitors[0].infoList).toHaveLength(1);
    expect(store.usiMonitors[0].refreshOnNextUpdate).toBeFalsy();
    expect(store.usiMonitors[1].infoList).toHaveLength(3);
    expect(store.usiMonitors[1].refreshOnNextUpdate).toBeFalsy();
  });

  it("candidates", async () => {
    vi.useFakeTimers();
    const usi = "position startpos moves 7g7f";
    const position = Position.newBySFEN(
      "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w - 2",
    ) as ImmutablePosition;
    const store = createStore();
    store.pasteRecord(usi);
    expect(store.candidates).toHaveLength(0);

    store.updateUSIInfo(101, position, "Engine A", {
      multipv: 1,
      scoreCP: 83,
      pv: ["8c8d", "2g2f"],
    });
    store.updateUSIInfo(101, position, "Engine A", {
      multipv: 2,
      scoreCP: 0,
      pv: ["4a3b", "2g2f"],
    });
    store.updateUSIInfo(101, position, "Engine A", {
      multipv: 3,
      scoreCP: -5,
      pv: ["3c3d", "2g2f"],
    });
    store.updateUSIInfo(101, position, "Engine A", {
      multipv: 4,
      scoreCP: -21,
      pv: ["5c5d", "2g2f"],
    });
    store.updateUSIInfo(102, position, "Engine B", {
      scoreCP: -5,
      pv: ["9c9d", "9g9f"],
    });
    store.updateUSIInfo(103, position, "Engine C", {
      multipv: 1,
      scoreMate: 3,
      pv: ["3c3d", "5g5f"],
    });
    store.updateUSIInfo(103, position, "Engine C", {
      multipv: 2,
      scoreCP: 150,
      pv: ["1c1d", "5g5f"],
    });
    store.updateUSIInfo(103, position, "Engine C", {
      multipv: 3,
      scoreMate: -5,
      pv: ["7c7d", "5g5f"],
    });
    store.updateUSIInfo(
      104,
      position,
      "Engine D",
      { scoreCP: 7, pv: ["5c5d", "2g2f"] },
      position.createMoveByUSI("8c8d") as Move,
    );
    vi.runOnlyPendingTimers();

    await useAppSettings().updateAppSettings({ maxArrowsPerEngine: 3 });
    expect(store.candidates).toHaveLength(4);
    expect(store.candidates[0].usi).toBe("8c8d");
    expect(store.candidates[1].usi).toBe("4a3b");
    expect(store.candidates[2].usi).toBe("3c3d");
    expect(store.candidates[3].usi).toBe("9c9d");

    await useAppSettings().updateAppSettings({ maxArrowsPerEngine: 1 });
    expect(store.candidates).toHaveLength(3);
    expect(store.candidates[0].usi).toBe("8c8d");
    expect(store.candidates[1].usi).toBe("9c9d");
    expect(store.candidates[2].usi).toBe("3c3d");

    await useAppSettings().updateAppSettings({ maxArrowsPerEngine: 0 });
    expect(store.candidates).toHaveLength(0);
  });

  it("ignores terminal-only PVs when selecting and filtering candidate arrows", async () => {
    vi.useFakeTimers();
    const store = createStore();
    const position = store.record.position;
    store.updateUSIInfo(101, position, "Engine", { multipv: 1, scoreCP: 9999, pv: ["win"] });
    store.updateUSIInfo(101, position, "Engine", {
      multipv: 2,
      scoreCP: 0,
      pv: ["7g7f", "rep_draw"],
    });
    vi.runOnlyPendingTimers();
    await useAppSettings().updateAppSettings({ maxArrowsPerEngine: 3, arrowScoreDiffRange: 100 });
    expect(store.candidates.map((move) => move.usi)).toEqual(["7g7f"]);
  });

  it("uses the game display position without changing the record or showing stale candidate arrows", async () => {
    vi.useFakeTimers();
    mockAPI.saveGameSettings.mockResolvedValue();
    mockGameManager.prototype.start.mockResolvedValue();
    const store = createStore();
    const confirmed = store.record.position;
    const preview = confirmed.clone();
    const move = preview.createMoveByUSI("7g7f")!;
    preview.doMove(move);
    const displayPosition = vi
      .spyOn(GameManager.prototype, "displayPosition", "get")
      .mockReturnValue(preview);
    const displayLastMove = vi
      .spyOn(GameManager.prototype, "displayLastMove", "get")
      .mockReturnValue(move);
    try {
      store.updateUSIInfo(101, confirmed, "Engine", { depth: 8, scoreCP: 65, pv: ["7g7f"] });
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.candidates.map((candidate) => candidate.usi)).toEqual(["7g7f"]);
      expect(store.boardPosition.sfen).toBe(confirmed.sfen);
      expect(store.boardLastMove).toBeUndefined();
      store.startGame(gameSettings10m30s);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.appState).toBe(AppState.GAME);
      expect(store.boardPosition.sfen).toBe(preview.sfen);
      expect(store.boardLastMove?.usi).toBe("7g7f");
      expect(store.record.current.ply).toBe(0);
      expect(store.record.position.sfen).toBe(confirmed.sfen);
      expect(store.candidates).toEqual([]);
    } finally {
      displayPosition.mockRestore();
      displayLastMove.mockRestore();
    }
  });

  it("startGame/success", async () => {
    mockAPI.saveGameSettings.mockResolvedValue();
    mockGameManager.prototype.start.mockResolvedValue();
    const store = createStore();
    store.showGameDialog();
    store.startGame(gameSettings10m30s);
    expect(useBusyState().isBusy).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve));
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.appState).toBe(AppState.GAME);
    expect(mockAPI.saveGameSettings).toBeCalledTimes(1);
    expect(mockAPI.saveGameSettings.mock.calls[0][0]).toBe(gameSettings10m30s);
    expect(mockGameManager.prototype.start).toBeCalledTimes(1);
    expect(mockGameManager.prototype.start.mock.calls[0][0]).toBe(gameSettings10m30s);
  });

  it("startGame/invalidState", () => {
    const store = createStore();
    store.showAnalysisDialog();
    store.startGame(gameSettings10m30s);
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.appState).toBe(AppState.ANALYSIS_DIALOG);
  });

  describe("game view", () => {
    let playing = ref(false);
    let status = ref<GameSnapshot>();
    const settings = useAppSettings();

    beforeEach(() => {
      const currentGame = (playing = ref(false));
      const currentStatus = (status = ref({ state: "running", gameNumber: 1 } as GameSnapshot));
      vi.spyOn(GameManager.prototype, "isHumanVsEngine", "get").mockImplementation(
        () => currentGame.value,
      );
      vi.spyOn(GameManager.prototype, "status", "get").mockImplementation(
        () => currentStatus.value,
      );
      vi.mocked(isMobileWebApp).mockReturnValue(false);
      settings.setTemporaryUpdate({ hideEngineThinkingInHumanGames: true });
    });

    afterEach(() => {
      playing.value = false;
      vi.restoreAllMocks();
      settings.clearTemporaryUpdate();
      vi.mocked(isMobileWebApp).mockReset();
    });

    it.each([false, true])("hides thinking in both UIs (mobile=%s)", (mobile) => {
      vi.mocked(isMobileWebApp).mockReturnValue(mobile);
      const original = settings.clone;
      const store = createStore();
      expect(store.isHidingEngineThinking).toBe(false);
      expect(store.gameViewSettings).toBeUndefined();
      playing.value = true;
      expect(store.isHidingEngineThinking).toBe(true);
      // The preserved PC layout stays undefined on mobile, which keeps its own tab state.
      expect(store.gameViewSettings?.topPaneHeightPercentage).toBe(mobile ? undefined : 100);
      expect(store.updateGameViewSettings({ showCommentInRecordView: true })).toBe(!mobile);
      expect(settings.clone).toEqual(original);
      playing.value = false;
      expect(store.isHidingEngineThinking).toBe(false);
      expect(store.gameViewSettings).toBeUndefined();
      playing.value = true;
      expect(store.gameViewSettings?.topPaneHeightPercentage).toBe(mobile ? undefined : 100);
      settings.clearTemporaryUpdate();
      expect(store.isHidingEngineThinking).toBe(false);
      expect(store.gameViewSettings).toBeUndefined();
      settings.setTemporaryUpdate({ hideEngineThinkingInHumanGames: true });
      expect(store.isHidingEngineThinking).toBe(true);
      expect(store.gameViewSettings?.topPaneHeightPercentage).toBe(mobile ? undefined : 100);
      expect(mockAPI.saveAppSettings).not.toHaveBeenCalled();
    });

    it.each([false, true])("waits for the server to prepare a game (mobile=%s)", (mobile) => {
      vi.mocked(isMobileWebApp).mockReturnValue(mobile);
      status.value = undefined;
      const original = settings.clone;
      const store = createStore();
      playing.value = true;
      expect(store.isHidingEngineThinking).toBe(false);
      expect(store.gameViewSettings).toBeUndefined();

      status.value = { state: "preparing", gameNumber: 0 } as GameSnapshot;
      expect(store.isHidingEngineThinking).toBe(false);
      expect(store.gameViewSettings).toBeUndefined();

      status.value = { state: "preparing", gameNumber: 1 } as GameSnapshot;
      expect(store.isHidingEngineThinking).toBe(true);
      expect(store.gameViewSettings?.topPaneHeightPercentage).toBe(mobile ? undefined : 100);
      store.updateGameViewSettings({ tab: Tab.PV, topPaneHeightPercentage: 55 });
      const preset = store.gameViewSettings;
      for (const state of ["running", "paused", "takingBack", "finishing", "preparing"] as const) {
        status.value = { state, gameNumber: 1 } as GameSnapshot;
        expect(store.isHidingEngineThinking).toBe(true);
        expect(store.gameViewSettings).toBe(preset);
      }

      playing.value = false;
      expect(store.isHidingEngineThinking).toBe(false);
      expect(store.gameViewSettings).toBeUndefined();
      expect(settings.clone).toEqual(original);
      expect(mockAPI.saveAppSettings).not.toHaveBeenCalled();
    });

    it.each([false, true])("never applies the preset on startup failure (mobile=%s)", (mobile) => {
      vi.mocked(isMobileWebApp).mockReturnValue(mobile);
      status.value = undefined;
      const original = settings.clone;
      const store = createStore();
      const hidingChanged = vi.fn();
      const stop = watch(() => store.isHidingEngineThinking, hidingChanged, { flush: "sync" });
      try {
        // A rejected creation has no snapshot; a budget failure follows initial acceptance.
        playing.value = true;
        playing.value = false;
        expect(hidingChanged).not.toHaveBeenCalled();
        playing.value = true;
        status.value = { state: "preparing", gameNumber: 0 } as GameSnapshot;
        status.value = { state: "failed", gameNumber: 0, error: "capacity" } as GameSnapshot;
        playing.value = false;
        expect(hidingChanged).not.toHaveBeenCalled();
        expect(store.gameViewSettings).toBeUndefined();
        expect(settings.clone).toEqual(original);
        expect(mockAPI.saveAppSettings).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    });

    it.each([
      [TabPaneType.SINGLE, TabPaneType.DOUBLE, { tab: Tab.COMMENT }, { tab: Tab.RECORD_INFO }],
      [TabPaneType.DOUBLE, TabPaneType.DOUBLE_V2, { tab2: Tab.COMMENT }, { tab2: Tab.CHART }],
      [TabPaneType.DOUBLE_V2, TabPaneType.GRID_2X2, { tab: Tab.ANALYSIS_DB }, { tab: Tab.PV }],
    ])("revalidates game-only tabs when switching from %s to %s", (from, to, tabs, expected) => {
      settings.setTemporaryUpdate({ tabPaneType: from });
      const original = settings.clone;
      const store = createStore();
      playing.value = true;
      const manual = {
        ...tabs,
        topPaneHeightPercentage: 55,
        bottomLeftPaneWidthPercentage: 40,
        showCommentInRecordView: true,
      };
      store.updateGameViewSettings(manual);
      settings.setTemporaryUpdate({ tabPaneType: to });
      expect(store.gameViewSettings).toMatchObject({ ...manual, ...expected });
      playing.value = false;
      expect(store.gameViewSettings).toBeUndefined();
      expect(settings.clone).toEqual(buildUpdatedAppSettings(original, { tabPaneType: to }));
      expect(mockAPI.saveAppSettings).not.toHaveBeenCalled();
    });

    describe.each([false, true])("recovery (mobile=%s)", (mobile) => {
      beforeEach(() => {
        vi.mocked(isMobileWebApp).mockReturnValue(mobile);
      });

      it.each([false, true])(
        "hides a retained game's initial view until its players are known (human vs engine=%s)",
        (humanVsEngine) => {
          vi.spyOn(GameManager.prototype, "hasRetainedSession", "get").mockReturnValue(true);
          vi.spyOn(GameManager.prototype, "isActive", "get").mockReturnValue(true);
          status.value = undefined;
          const store = createStore();
          const preset = store.gameViewSettings;
          expect(store.isHidingEngineThinking).toBe(true);
          expect(preset?.topPaneHeightPercentage).toBe(mobile ? undefined : 100);
          expect(preset?.showCommentInRecordView).toBe(mobile ? undefined : false);
          const hidingChanged = vi.fn();
          const stop = watch(() => store.isHidingEngineThinking, hidingChanged, { flush: "sync" });
          try {
            playing.value = humanVsEngine;
            status.value = { state: "running", gameNumber: 1 } as GameSnapshot;
            const onStatus = mockGameManager.prototype.on.mock.calls.find(
              ([event]) => event === "status",
            )![1] as () => void;
            onStatus();
            expect(store.isHidingEngineThinking).toBe(humanVsEngine);
            expect(store.gameViewSettings).toBe(humanVsEngine ? preset : undefined);
            // Learning the players must not restart the preset and reset manual tabs.
            expect(hidingChanged).toHaveBeenCalledTimes(humanVsEngine ? 0 : 1);
          } finally {
            stop();
          }
        },
      );

      it.each(["cancelled or unavailable", "failed"])(
        "restores the ordinary view when reload recovery is %s",
        async (outcome) => {
          vi.spyOn(GameManager.prototype, "hasRetainedSession", "get").mockReturnValue(true);
          if (outcome === "failed")
            mockGameManager.prototype.resume.mockRejectedValueOnce(new Error("Recovery failed"));
          else mockGameManager.prototype.resume.mockResolvedValueOnce(false);
          const store = createStore();
          expect(store.isHidingEngineThinking).toBe(true);
          await store.restoreGame();
          expect(store.isHidingEngineThinking).toBe(false);
          expect(store.gameViewSettings).toBeUndefined();
        },
      );
    });
  });

  it.each(["game", "analysis"])(
    "keeps the busy dialog locked through foreground %s preparation",
    async (kind) => {
      vi.useFakeTimers();
      const starting = ref(false);
      const Manager = kind === "game" ? GameManager : AnalysisManager;
      const isStarting = vi
        .spyOn(Manager.prototype, "isStarting", "get")
        .mockImplementation(() => starting.value);
      const start = vi.mocked(Manager.prototype.start).mockImplementation(async () => {
        starting.value = true;
      });
      mockAPI.saveGameSettings.mockResolvedValue();
      mockAPI.saveAnalysisSettings.mockResolvedValue();
      try {
        const store = createStore();
        if (kind === "game") store.startGame(gameSettings10m30s);
        else {
          store.showAnalysisDialog();
          store.startAnalysis(analysisSettings);
        }
        expect(useBusyState().isBusy).toBe(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(start).toHaveBeenCalledOnce();
        expect(useBusyState().isBusy).toBe(true);
        useBusyState().retain();
        starting.value = false;
        expect(useBusyState().isBusy).toBe(true);
        useBusyState().release();
        expect(useBusyState().isBusy).toBe(false);
      } finally {
        starting.value = false;
        isStarting.mockRestore();
        start.mockResolvedValue();
      }
    },
  );

  it("startGame/backgroundNotifiesWithToast", async () => {
    mockAPI.saveGameSettings.mockResolvedValue();
    mockGameManager.prototype.start.mockResolvedValue();
    const store = createStore();
    store.showGameDialog();
    store.startGame(gameSettings10m30s, true);
    await new Promise((resolve) => setTimeout(resolve));
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.appState).toBe(AppState.NORMAL);
    expect(useToastStore().toasts).toMatchObject([
      { type: "success", message: t.gameStartedInBackground },
    ]);
  });

  it("keeps parallel game settings open and shows budget errors instead of a success toast", async () => {
    mockAPI.saveGameSettings.mockResolvedValue();
    const message = t.resourceGroupCapacity("CPU", 8, 2, 8);
    mockGameManager.prototype.start.mockRejectedValueOnce(new ApiResponseError(503, message));
    const store = createStore();
    store.showGameDialog();
    store.startGame({ ...gameSettings10m30s, parallelism: 2 }, true);
    await new Promise((resolve) => setTimeout(resolve));
    expect(useBusyState().isBusy).toBe(false);
    expect(store.appState).toBe(AppState.GAME_DIALOG);
    expect(useToastStore().toasts).toEqual([]);
    expect(useErrorStore().errors).toEqual([{ message, count: 1 }]);
  });

  it("startResearch/success", async () => {
    mockAPI.saveResearchSettings.mockResolvedValue();
    const store = createStore();
    store.showResearchDialog();
    store.startResearch(researchSettings);
    await new Promise((resolve) => setTimeout(resolve));
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.researchState).toBe(ResearchState.RUNNING);
    expect(mockAPI.saveResearchSettings).toBeCalledTimes(1);
    expect(mockResearchManager.launch).toBeCalledTimes(1);
    expect(mockResearchManager.launch.mock.calls[0][0]).toStrictEqual(researchSettings);
  });

  it("startResearch/withoutDialog", async () => {
    mockAPI.saveResearchSettings.mockResolvedValue();
    const store = createStore();
    store.startResearch(researchSettings);
    await new Promise((resolve) => setTimeout(resolve));
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.researchState).toBe(ResearchState.RUNNING);
    expect(mockAPI.saveResearchSettings).toBeCalledTimes(1);
    expect(mockResearchManager.launch).toBeCalledTimes(1);
    expect(mockResearchManager.launch.mock.calls[0][0]).toStrictEqual(researchSettings);
  });

  it("startResearch/withoutEngineShouldNotLeakBusyState", () => {
    const store = createStore();
    store.showResearchDialog();

    store.startResearch({
      ...researchSettings,
      usi: undefined,
    });

    expect(useBusyState().isBusy).toBeFalsy();
  });

  it.each([false, true])("startResearch/launchFailure with dialog=%s", async (withDialog) => {
    mockAPI.saveResearchSettings.mockResolvedValue();
    mockResearchManager.launch.mockRejectedValueOnce(new Error("Engine startup failed"));
    const store = createStore();
    if (withDialog) {
      store.showResearchDialog();
    }
    const previousState = store.researchState;

    store.startResearch(researchSettings);
    await new Promise((resolve) => setTimeout(resolve));

    expect(store.researchState).toBe(previousState);
    expect(mockResearchManager.updatePosition).not.toHaveBeenCalled();
    expect(useBusyState().isBusy).toBeFalsy();
    expect(useErrorStore().hasError).toBeTruthy();
  });

  it("does not start an engine if cancelled while saving the settings", async () => {
    const saving = Promise.withResolvers<void>();
    mockAPI.saveResearchSettings.mockReturnValueOnce(saving.promise);
    const store = createStore();
    store.startResearch(researchSettings);
    expect(store.engineStartupState).toBe("starting");

    store.cancelEngineStartup();
    expect(store.engineStartupState).toBe("cancelling");
    saving.resolve();
    await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
    expect(mockResearchManager.launch).not.toHaveBeenCalled();
    expect(store.researchState).toBe(ResearchState.IDLE);
    expect(useErrorStore().hasError).toBe(false);
  });

  it.each(["research", "mate"] as const)(
    "keeps the %s settings dialog and ignores late startup completion after cancellation",
    async (mode) => {
      const completion = Promise.withResolvers<void>();
      const aborted = vi.fn();
      const store = createStore();
      const waitForCleanup = (signal?: AbortSignal) => {
        signal?.addEventListener("abort", aborted);
        return completion.promise;
      };
      if (mode === "research") {
        mockAPI.saveResearchSettings.mockResolvedValue();
        mockResearchManager.launch.mockImplementationOnce((_, signal) => waitForCleanup(signal));
        store.showResearchDialog();
        store.startResearch(researchSettings);
      } else {
        mockAPI.saveMateSearchSettings.mockResolvedValue();
        mockMateSearchManager.prototype.start.mockImplementationOnce((_, _record, signal) =>
          waitForCleanup(signal),
        );
        store.showMateSearchDialog();
        store.startMateSearch(mateSearchSettings);
      }
      await Promise.resolve();
      expect(store.engineStartupState).toBe("starting");
      store.cancelEngineStartup();
      store.cancelEngineStartup();
      expect(aborted).toHaveBeenCalledOnce();
      expect(store.engineStartupState).toBe("cancelling");
      expect(useBusyState().isBusy).toBe(true);

      if (mode === "research") completion.resolve();
      else completion.reject(new Error("Engine startup interrupted"));
      await vi.waitFor(() => expect(useBusyState().isBusy).toBe(false));
      expect(store.engineStartupState).toBeUndefined();
      expect(store.researchState).toBe(
        mode === "research" ? ResearchState.STARTUP_DIALOG : ResearchState.IDLE,
      );
      expect(store.appState).toBe(mode === "mate" ? AppState.MATE_SEARCH_DIALOG : AppState.NORMAL);
      expect(mockResearchManager.updatePosition).not.toHaveBeenCalled();
      expect(useErrorStore().hasError).toBe(false);
    },
  );

  it("startAnalysis/success", async () => {
    mockAPI.saveAnalysisSettings.mockResolvedValue();
    mockAnalysisManager.prototype.start.mockResolvedValue();
    const store = createStore();
    store.showAnalysisDialog();
    store.startAnalysis(analysisSettings);
    await new Promise((resolve) => setTimeout(resolve));
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.appState).toBe(AppState.ANALYSIS);
    expect(mockAPI.saveAnalysisSettings).toBeCalledTimes(1);
    expect(mockAPI.saveAnalysisSettings.mock.calls[0][0]).toBe(analysisSettings);
    expect(mockAnalysisManager).toBeCalledTimes(1);
    expect(mockAnalysisManager.prototype.start).toBeCalledTimes(1);
    expect(mockAnalysisManager.prototype.start.mock.calls[0][0]).toBe(analysisSettings);
  });

  it("startAnalysis/browsingLockedWhileAttached", async () => {
    mockAPI.saveAnalysisSettings.mockResolvedValue();
    mockAnalysisManager.prototype.start.mockResolvedValue();
    const store = createStore();
    store.pasteRecord(sampleBranchKIF);
    store.changePly(8);
    store.showAnalysisDialog();
    store.startAnalysis(analysisSettings);
    await new Promise((resolve) => setTimeout(resolve));
    expect(store.appState).toBe(AppState.ANALYSIS);
    store.goBack();
    store.changePly(0);
    store.changeBranch(1);
    expect(store.record.current.ply).toBe(8);
  });

  it("startAnalysis/invalidState", () => {
    const store = createStore();
    store.startAnalysis(analysisSettings);
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.appState).toBe(AppState.NORMAL);
  });

  it("startAnalysis/backgroundNotifiesWithToast", async () => {
    mockAPI.saveAnalysisSettings.mockResolvedValue();
    mockAnalysisManager.prototype.start.mockResolvedValue();
    const store = createStore();
    store.showAnalysisDialog();
    store.startAnalysis(analysisSettings, true);
    await new Promise((resolve) => setTimeout(resolve));
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.appState).toBe(AppState.NORMAL);
    expect(useToastStore().toasts).toMatchObject([
      { type: "success", message: t.analysisStartedInBackground },
    ]);
  });

  it("detachJob/movesToBackgroundWithToast", () => {
    const active = vi.spyOn(AnalysisManager.prototype, "isActive", "get").mockReturnValue(true);
    try {
      const store = createStore();
      store.detachJob();
      expect(mockAnalysisManager.prototype.detach).toHaveBeenCalledOnce();
      expect(useToastStore().toasts).toMatchObject([
        { type: "success", message: t.jobMovedToBackground },
      ]);
    } finally {
      active.mockRestore();
    }
  });

  it.each(["analysis", "game"] as const)(
    "detachJob/onlyDetachesTheListedLocalJob kind=%s",
    (kind) => {
      const job: JobSummary = {
        kind,
        id: "job",
        requestId: "request",
        serverInstanceId: "server",
        createdAt: 1000,
        state: "running",
        engines: ["Engine"],
        completed: 1,
        total: 3,
        attachment: { attached: true, epoch: 1 },
      };
      const active = vi
        .spyOn(AnalysisManager.prototype, "isActive", "get")
        .mockReturnValue(kind === "analysis");
      const detachable = vi
        .spyOn(GameManager.prototype, "canDetach", "get")
        .mockReturnValue(kind === "game");
      const analysisStatus = vi.spyOn(AnalysisManager.prototype, "status", "get").mockReturnValue({
        jobId: job.id,
        serverInstanceId: job.serverInstanceId,
      } as AnalysisJobStatus);
      const gameStatus = vi.spyOn(GameManager.prototype, "status", "get").mockReturnValue({
        sessionId: job.id,
        serverInstanceId: job.serverInstanceId,
      } as GameSnapshot);
      try {
        const store = createStore();
        expect(store.canDetachListedJob(job)).toBe(true);
        const otherJobs: JobSummary[] = [
          { ...job, kind: kind === "analysis" ? "game" : "analysis" },
          { ...job, id: "other-job" },
          { ...job, serverInstanceId: "other-server" },
          { ...job, attachment: { attached: false, epoch: 1 } },
        ];
        for (const other of otherJobs) {
          expect(store.canDetachListedJob(other)).toBe(false);
          store.detachJob(other);
        }
        expect(mockAnalysisManager.prototype.detach).not.toHaveBeenCalled();
        expect(mockGameManager.prototype.detachJob).not.toHaveBeenCalled();
        expect(useToastStore().toasts).toHaveLength(0);
        store.detachJob(job);
        if (kind === "analysis") {
          expect(mockAnalysisManager.prototype.detach).toHaveBeenCalledOnce();
          expect(mockGameManager.prototype.detachJob).not.toHaveBeenCalled();
        } else {
          expect(mockGameManager.prototype.detachJob).toHaveBeenCalledOnce();
          expect(mockAnalysisManager.prototype.detach).not.toHaveBeenCalled();
        }
        expect(useToastStore().toasts).toMatchObject([
          { type: "success", message: t.jobMovedToBackground },
        ]);
        active.mockReturnValue(false);
        detachable.mockReturnValue(false);
        expect(store.canDetachListedJob(job)).toBe(false);
        store.detachJob(job);
        expect(mockAnalysisManager.prototype.detach).toHaveBeenCalledTimes(
          kind === "analysis" ? 1 : 0,
        );
        expect(mockGameManager.prototype.detachJob).toHaveBeenCalledTimes(kind === "game" ? 1 : 0);
        active.mockReturnValue(kind === "analysis");
        detachable.mockReturnValue(kind === "game");
        analysisStatus.mockReturnValue(undefined);
        gameStatus.mockReturnValue(undefined);
        expect(store.canDetachListedJob(job)).toBe(false);
      } finally {
        active.mockRestore();
        detachable.mockRestore();
        analysisStatus.mockRestore();
        gameStatus.mockRestore();
      }
    },
  );

  it("startMateSearch/success", async () => {
    mockAPI.saveMateSearchSettings.mockResolvedValue();
    mockMateSearchManager.prototype.start.mockResolvedValue();
    const store = createStore();
    store.showMateSearchDialog();
    expect(store.appState).toBe(AppState.MATE_SEARCH_DIALOG);
    store.startMateSearch(mateSearchSettings);
    expect(useBusyState().isBusy).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve));
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.appState).toBe(AppState.MATE_SEARCH);
    expect(mockAPI.saveMateSearchSettings).toBeCalledWith(mateSearchSettings);
    expect(mockMateSearchManager.prototype.start).toBeCalledTimes(1);
    expect(mockMateSearchManager.prototype.start.mock.calls[0][0]).toBe(mateSearchSettings);
  });

  it("leaves mate search on timeout and reports it separately from no mate", async () => {
    mockAPI.saveMateSearchSettings.mockResolvedValue();
    mockMateSearchManager.prototype.start.mockResolvedValue();
    const store = createStore();
    store.showMateSearchDialog();
    store.startMateSearch(mateSearchSettings);
    await vi.waitFor(() => expect(store.appState).toBe(AppState.MATE_SEARCH));
    const timeout = mockMateSearchManager.prototype.on.mock.calls.find(
      ([event]: [string, unknown]) => event === "timeout",
    )?.[1] as () => void;
    timeout();
    expect(store.appState).toBe(AppState.NORMAL);
    expect(useMessageStore().message.text).toBe(t.mateSearchTimedOut);
    useMessageStore().dequeue();
    timeout();
    expect(useMessageStore().hasMessage).toBe(false);
  });

  it("startMateSearch/withoutEngineShouldNotLeakBusyState", () => {
    const store = createStore();
    store.showMateSearchDialog();

    store.startMateSearch({
      ...mateSearchSettings,
      usi: undefined,
    });

    expect(useBusyState().isBusy).toBeFalsy();
  });

  it("doMove", () => {
    mockAudio.playPieceBeat.mockReturnValue();
    const store = createStore();
    store.doMove(store.record.position.createMoveByUSI("7g7f") as Move);
    store.doMove(store.record.position.createMoveByUSI("3c3d") as Move);
    store.doMove(store.record.position.createMoveByUSI("2g2f") as Move);
    expect(store.record.current.ply).toBe(3);
    expect(store.record.position.sfen).toBe(
      "lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P4P1/PP1PPPP1P/1B5R1/LNSGKGSNL w - 1",
    );
  });

  it("resetRecord", async () => {
    mockAPI.showOpenRecordDialog.mockResolvedValueOnce({
      path: "/test/sample.kif",
      data: new Uint8Array(convert(sampleKIF, { type: "arraybuffer", to: "SJIS" })),
    });
    const store = createStore();
    await store.openRecord();
    expect(store.record.moves.length).not.toBe(1);
    expect(store.recordFilePath).not.toBeUndefined();
    store.resetRecord();
    expect(useConfirmationStore().message).toBe("現在の棋譜は削除されます。よろしいですか？");
    useConfirmationStore().ok();
    expect(store.record.moves.length).toBe(1);
    expect(store.recordFilePath).toBeUndefined();
  });

  it("startPositionEditing opens a sandbox without clearing the record", () => {
    mockAudio.playPieceBeat.mockReturnValue();
    const store = createStore();
    store.doMove(store.record.position.createMoveByUSI("7g7f") as Move);
    const sfen = store.record.position.sfen;
    const moves = store.record.moves.length;

    store.startPositionEditing();

    const confirmationMessage = useConfirmationStore().message;
    if (confirmationMessage) {
      useConfirmationStore().cancel();
    }
    expect(store.appState).toBe(AppState.POSITION_EDITING_DIALOG);
    expect(confirmationMessage).toBeUndefined();
    expect(store.record.position.sfen).toBe(sfen);
    expect(store.record.moves.length).toBe(moves);
  });

  it("closePositionEditingDialog applies the snapshot only after confirmation", () => {
    mockAudio.playPieceBeat.mockReturnValue();
    const store = createStore();
    store.doMove(store.record.position.createMoveByUSI("7g7f") as Move);
    const originalSFEN = store.record.position.sfen;
    const originalMoves = store.record.moves.length;
    store.startPositionEditing();

    store.closePositionEditingDialog(InitialPositionSFEN.HANDICAP_BISHOP);
    expect(useConfirmationStore().message).toBe("現在の棋譜は削除されます。よろしいですか？");
    useConfirmationStore().cancel();
    expect(store.appState).toBe(AppState.POSITION_EDITING_DIALOG);
    expect(store.record.position.sfen).toBe(originalSFEN);
    expect(store.record.moves.length).toBe(originalMoves);

    store.closePositionEditingDialog(InitialPositionSFEN.HANDICAP_BISHOP);
    useConfirmationStore().ok();
    expect(store.appState).toBe(AppState.NORMAL);
    expect(store.record.position.sfen).toBe(InitialPositionSFEN.HANDICAP_BISHOP);
    expect(store.record.moves.length).toBe(1);
    expect(store.isRecordFileUnsaved).toBeTruthy();
  });

  it.each(Object.values(AppState))("record operation permissions in %s", (state) => {
    const store = createStore();
    const appState = vi.spyOn(store, "appState", "get").mockReturnValue(state);
    expect(store.canNavigateRecord).toBe(
      state === AppState.NORMAL || state === AppState.ELAPSED_TIME_CHART_DIALOG,
    );
    expect(store.canDeleteRecordMove).toBe(state === AppState.NORMAL);
    expect(store.canReloadForUpdate).toBe(state === AppState.NORMAL);
    appState.mockRestore();
  });

  it("blocks web updates while features or editing dialogs are open", () => {
    const store = createStore();
    expect(store.canReloadForUpdate).toBe(true);
    for (const getter of ["hasRetainedGame", "hasRetainedAnalysis", "isStartingJob"] as const) {
      const state = vi.spyOn(store, getter, "get").mockReturnValue(true);
      expect(store.canReloadForUpdate).toBe(false);
      state.mockRestore();
    }
    for (const state of Object.values(ResearchState)) {
      const research = vi.spyOn(store, "researchState", "get").mockReturnValue(state);
      expect(store.canReloadForUpdate).toBe(state === ResearchState.IDLE);
      research.mockRestore();
    }
    store.showAppSettingsDialog();
    expect(store.canReloadForUpdate).toBe(false);
    store.closeAppSettingsDialog();
    store.showAnalysisDBManagerDialog();
    expect(store.canReloadForUpdate).toBe(false);
    store.closeAnalysisDBManagerDialog();
    expect(store.canReloadForUpdate).toBe(true);
  });

  it("removeCurrentMove", () => {
    const store = createStore();
    store.pasteRecord(sampleBranchKIF);
    store.changePly(8);
    store.removeCurrentMove();
    expect(useConfirmationStore().message).toBeUndefined();
    expect(store.record.current.ply).toBe(7);
    expect(store.record.moves.length).toBe(8);
    store.removeCurrentMove();
    expect(useConfirmationStore().message).toBeUndefined();
    expect(store.record.current.ply).toBe(6);
    expect(store.record.moves.length).toBe(8);
    store.removeCurrentMove();
    expect(useConfirmationStore().message).toBe("6手目以降を削除します。よろしいですか？");
    useConfirmationStore().cancel();
    expect(store.record.current.ply).toBe(6);
    expect(store.record.moves.length).toBe(8);
    store.removeCurrentMove();
    expect(useConfirmationStore().message).toBe("6手目以降を削除します。よろしいですか？");
    useConfirmationStore().ok();
    expect(store.record.current.ply).toBe(5);
    expect(store.record.moves.length).toBe(6);
  });

  it("copyRecordKIF", () => {
    const writeText = vi.fn();
    vi.spyOn(global, "navigator", "get").mockReturnValueOnce(
      Object.assign(navigator, {
        clipboard: {
          writeText,
        },
      }),
    );
    const store = createStore();
    store.copyRecordKIF();
    expect(writeText).toBeCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe(
      "手合割：平手\r\n" + "手数----指手---------消費時間--\r\n",
    );
  });

  it("copyRecordCSA", () => {
    const writeText = vi.fn();
    vi.spyOn(global, "navigator", "get").mockReturnValueOnce(
      Object.assign(navigator, {
        clipboard: {
          writeText,
        },
      }),
    );
    const store = createStore();
    store.copyRecordCSA();
    expect(writeText).toBeCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe("V2.2\r\nPI\r\n+\r\n");
  });

  it("copyRecordCSA/v3", async () => {
    const writeText = vi.fn();
    vi.spyOn(global, "navigator", "get").mockReturnValueOnce(
      Object.assign(navigator, {
        clipboard: {
          writeText,
        },
      }),
    );
    await useAppSettings().updateAppSettings({ useCSAV3: true });
    const store = createStore();
    store.copyRecordCSA();
    expect(writeText).toBeCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe("'CSA encoding=UTF-8\r\nV3.0\r\nPI\r\n+\r\n");
  });

  it("copyRecordUSEN", () => {
    const writeText = vi.fn();
    vi.spyOn(global, "navigator", "get").mockReturnValueOnce(
      Object.assign(navigator, {
        clipboard: {
          writeText,
        },
      }),
    );
    const store = createStore();
    store.copyRecordUSEN();
    expect(writeText).toBeCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe("~0..");
  });

  it("copyBoardBOD", () => {
    const writeText = vi.fn();
    vi.spyOn(global, "navigator", "get").mockReturnValueOnce(
      Object.assign(navigator, {
        clipboard: {
          writeText,
        },
      }),
    );
    const store = createStore();
    store.pasteRecord(sampleKIF);
    store.copyBoardBOD();
    expect(writeText).toBeCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe(`後手の持駒：なし
  ９ ８ ７ ６ ５ ４ ３ ２ １
+---------------------------+
|v香v桂v銀v金v玉v金v銀v桂v香|一
| ・v飛 ・ ・ ・ ・ ・v角 ・|二
|v歩v歩v歩v歩v歩v歩v歩v歩v歩|三
| ・ ・ ・ ・ ・ ・ ・ ・ ・|四
| ・ ・ ・ ・ ・ ・ ・ ・ ・|五
| ・ ・ ・ ・ ・ ・ ・ ・ ・|六
| 歩 歩 歩 歩 歩 歩 歩 歩 歩|七
| ・ 角 ・ ・ ・ ・ ・ 飛 ・|八
| 香 桂 銀 金 玉 金 銀 桂 香|九
+---------------------------+
先手の持駒：なし
先手番
手数＝0    まで
`);
  });

  it("pasteRecord/kif/success", () => {
    const store = createStore();
    store.pasteRecord(sampleKIF);
    const moves = store.record.moves;
    expect(moves.length).toBe(11);
    expect(moves[1].comment).toBe("通常コメント\n");
    expect(moves[1].customData).toStrictEqual({});
    expect(moves[2].comment).toBe("#評価値=108\n");
    const customData = moves[2].customData as RecordCustomData;
    expect(customData.researchInfo?.score).toBe(108);
    expect(useErrorStore().hasError).toBeFalsy();
    expect(store.isRecordFileUnsaved).toBeTruthy();

    store.changePly(6);

    store.pasteRecord(sampleKIF2, "mergeIntoRoot");
    expect(exportKI2(store.record)).toBe(`手合割：平手
▲２六歩
*通常コメント
△８四歩
*#評価値=108
▲７六歩    △８五歩    ▲７七角    △３二金    ▲６八銀    △３四歩
▲７八金    △４二銀

変化：1手
▲１六歩    △１四歩    ▲３八銀`);

    store.pasteRecord(sampleKIF2, "mergeIntoCurrent");
    expect(exportKI2(store.record)).toBe(`手合割：平手
▲２六歩
*通常コメント
△８四歩
*#評価値=108
▲７六歩    △８五歩    ▲７七角    △３二金    ▲６八銀    △３四歩
▲７八金    △４二銀

変化：7手
▲１六歩    △１四歩    ▲３八銀

変化：1手
▲１六歩    △１四歩    ▲３八銀`);
  });

  it("pasteRecord/csa/success", () => {
    const store = createStore();
    store.pasteRecord(sampleCSA);
    const moves = store.record.moves;
    expect(moves.length).toBe(13);
    store.changePly(1);
    expect(store.record.current.comment).toBe("初手へのコメント\n* 30011 2b2a\n");
    const customData1 = store.record.current.customData as RecordCustomData;
    expect(customData1.playerSearchInfo?.score).toBe(30011);
    store.changePly(2);
    expect(store.record.current.comment).toBe("* 30010\n");
    const customData2 = store.record.current.customData as RecordCustomData;
    expect(customData2.playerSearchInfo?.score).toBe(30010);
    expect(useErrorStore().hasError).toBeFalsy();
    expect(store.isRecordFileUnsaved).toBeTruthy();
  });

  it("pasteRecord/usen/success", () => {
    const store = createStore();
    store.pasteRecord("~0.6y236e7ku4be.r");
    expect(store.record.getUSI({ allMoves: true })).toBe(
      "position startpos moves 2g2f 8c8d 7g7f 8d8e",
    );
  });

  it("pasteRecord/invalidState", () => {
    const store = createStore();
    store.showGameDialog();
    store.pasteRecord(sampleKIF);
    const moves = store.record.moves;
    expect(moves.length).toBe(1);
    expect(useErrorStore().hasError).toBeFalsy();
    expect(store.isRecordFileUnsaved).toBeFalsy();
  });

  it("openRecord/kif/success", async () => {
    mockAPI.showOpenRecordDialog.mockResolvedValueOnce({
      path: "/test/sample.kif",
      data: new Uint8Array(convert(sampleKIF, { type: "arraybuffer", to: "SJIS" })),
    });
    const store = createStore();
    const promise = store.openRecord();
    expect(useBusyState().isBusy).toBeTruthy();
    await promise;
    expect(useBusyState().isBusy).toBeFalsy();
    expect(useErrorStore().errors).toStrictEqual([]);
    expect(store.recordFilePath).toBe("/test/sample.kif");
    const moves = store.record.moves;
    expect(moves.length).toBe(11);
    expect(moves[1].comment).toBe("通常コメント\n");
    expect(moves[1].customData).toStrictEqual({});
    expect(moves[2].comment).toBe("#評価値=108\n");
    const customData = moves[2].customData as RecordCustomData;
    expect(customData.researchInfo?.score).toBe(108);
    expect(useErrorStore().hasError).toBeFalsy();
    expect(store.isRecordFileUnsaved).toBeFalsy();
  });

  it("openRecord/kif-utf8/success", async () => {
    mockAPI.showOpenRecordDialog.mockResolvedValueOnce({
      path: "/test/sample.kif",
      data: new TextEncoder().encode(sampleKIF),
    });
    const store = createStore();
    await store.openRecord();
    expect(useBusyState().isBusy).toBeFalsy();
    expect(useErrorStore().errors).toStrictEqual([]);
    expect(store.recordFilePath).toBe("/test/sample.kif");
    const moves = store.record.moves;
    expect(moves.length).toBe(11);
    expect(moves[1].comment).toBe("通常コメント\n");
    expect(moves[1].customData).toStrictEqual({});
    expect(moves[2].comment).toBe("#評価値=108\n");
    const customData = moves[2].customData as RecordCustomData;
    expect(customData.researchInfo?.score).toBe(108);
    expect(useErrorStore().hasError).toBeFalsy();
    expect(store.isRecordFileUnsaved).toBeFalsy();
  });

  it("selects an explicitly matched initial position at ply zero", async () => {
    mockAPI.openRecord.mockResolvedValue(new TextEncoder().encode(sampleKIF));
    const select = vi.spyOn(RecordManager.prototype, "changePlyBySFEN");
    try {
      const store = createStore();
      const sfen = normalizeSfen(InitialPositionSFEN.STANDARD);
      await store.openRecord("server://sample.kif", { ply: 0, sfen });
      expect(select).toHaveBeenCalledWith(0, sfen);
      expect(store.record.current.ply).toBe(0);
    } finally {
      select.mockRestore();
    }
  });

  it("openRecord/kifu/success", async () => {
    mockAPI.showOpenRecordDialog.mockResolvedValueOnce({
      path: "/test/sample.kifu",
      data: new TextEncoder().encode(sampleKIF),
    });
    const store = createStore();
    await store.openRecord();
    expect(useBusyState().isBusy).toBeFalsy();
    expect(useErrorStore().errors).toStrictEqual([]);
    expect(store.recordFilePath).toBe("/test/sample.kifu");
    const moves = store.record.moves;
    expect(moves.length).toBe(11);
    expect(moves[1].comment).toBe("通常コメント\n");
    expect(moves[1].customData).toStrictEqual({});
    expect(moves[2].comment).toBe("#評価値=108\n");
    const customData = moves[2].customData as RecordCustomData;
    expect(customData.researchInfo?.score).toBe(108);
    expect(useErrorStore().hasError).toBeFalsy();
    expect(store.isRecordFileUnsaved).toBeFalsy();
  });
  it("opens a saved batch result from the original file rather than a retained snapshot", async () => {
    const store = createStore();
    mockAPI.openRecord.mockResolvedValue(new TextEncoder().encode(sampleKIF));
    expect(await store.openBatchAnalysisFile("games/saved.kifu")).toBe(true);
    expect(mockAPI.openRecord).toHaveBeenCalledWith("server://games/saved.kifu");
    expect(store.serverKifuPath).toBe("games/saved.kifu");
    expect(store.record.moves[2].comment).toContain("#評価値=108");
    expect(store.isRecordFileUnsaved).toBe(false);
  });
  it.each(["ply", "nodes"])(
    "opens a saved batch result after backing up a document exceeding the analysis %s limit",
    async (limit) => {
      const record = new Record();
      if (limit === "ply") {
        for (let index = 0; index < 513; index++) {
          for (const move of ["5i5h", "5a5b", "5h5i", "5b5a"])
            record.append(record.position.createMoveByUSI(move)!);
        }
        expect(record.current.ply).toBe(2052);
      } else {
        for (const first of [
          "1g1f",
          "2g2f",
          "3g3f",
          "4g4f",
          "5g5f",
          "6g6f",
          "7g7f",
          "8g8f",
          "9g9f",
          "6i6h",
        ]) {
          record.goto(0);
          record.append(record.position.createMoveByUSI(first)!);
          for (let index = 0; index < 250; index++) {
            for (const move of ["5a5b", "5i5h", "5b5a", "5h5i"])
              record.append(record.position.createMoveByUSI(move)!);
          }
        }
        let nodeCount = 0;
        record.forEach(() => nodeCount++);
        expect(nodeCount).toBe(10011);
        expect(record.current.ply).toBe(1001);
      }
      const store = createStore();
      store.pasteRecord(exportKIF(record));
      store.updateRecordComment("large unsaved draft");
      expect(() => snapshotRecord(store.record)).toThrow("Record is too large");
      mockAPI.saveRecordFileBackup.mockClear();
      mockAPI.saveRecordFileBackup.mockResolvedValue(undefined);
      mockAPI.openRecord.mockResolvedValue(new TextEncoder().encode(sampleKIF));

      const opening = store.openBatchAnalysisFile("games/saved.kifu");
      useConfirmationStore().ok();

      expect(await opening).toBe(true);
      expect(mockAPI.saveRecordFileBackup).toHaveBeenCalledOnce();
      expect(mockAPI.saveRecordFileBackup.mock.calls[0][0]).toContain("large unsaved draft");
      expect(store.serverKifuPath).toBe("games/saved.kifu");
      expect(store.record.moves[2].comment).toContain("#評価値=108");
      expect(store.isRecordFileUnsaved).toBe(false);
      expect(useErrorStore().hasError).toBe(false);
      expect(useBusyState().isBusy).toBe(false);
    },
  );
  it("preserves local edits made while fetching a saved batch result", async () => {
    const store = createStore();
    const original = store.record;
    mockAPI.openRecord.mockImplementationOnce(async () => {
      store.updateRecordComment("edited while fetching");
      return new TextEncoder().encode(sampleKIF);
    });

    expect(await store.openBatchAnalysisFile("saved.kifu")).toBe(false);
    expect(store.record).toBe(original);
    expect(store.record.first.comment).toBe("edited while fetching");
    expect(useErrorStore().errors).toEqual([{ message: t.analysisJobInvalid, count: 1 }]);
    expect(useBusyState().isBusy).toBe(false);
  });
  it("does not overwrite a replacement document with identical content while fetching a saved batch result", async () => {
    const store = createStore();
    const original = store.record;
    mockAPI.openRecord.mockImplementationOnce(async () => {
      store.pasteRecord("position startpos");
      return new TextEncoder().encode(sampleKIF);
    });

    expect(await store.openBatchAnalysisFile("saved.kifu")).toBe(false);
    expect(store.record).not.toBe(original);
    expect(store.record.moves).toHaveLength(1);
    expect(store.serverKifuPath).toBeUndefined();
    expect(useBusyState().isBusy).toBe(false);
  });
  it("preserves local metadata edits made while backing up before opening a saved batch result", async () => {
    const store = createStore();
    store.updateRecordComment("draft");
    const original = store.record;
    mockAPI.openRecord.mockResolvedValue(new TextEncoder().encode(sampleKIF));
    mockAPI.saveRecordFileBackup.mockImplementationOnce(async () => {
      store.updateStandardRecordMetadata({ key: RecordMetadataKey.TITLE, value: "new title" });
    });

    const opening = store.openBatchAnalysisFile("saved.kifu");
    useConfirmationStore().ok();

    expect(await opening).toBe(false);
    expect(store.record).toBe(original);
    expect(store.record.metadata.getStandardMetadata(RecordMetadataKey.TITLE)).toBe("new title");
    expect(store.record.first.comment).toBe("draft");
    expect(store.isRecordFileUnsaved).toBe(true);
    expect(useBusyState().isBusy).toBe(false);
  });
  it("allows navigation while fetching and backing up before opening a saved batch result", async () => {
    const store = createStore();
    store.pasteRecord(sampleBranchKIF);
    mockAPI.openRecord.mockImplementationOnce(async () => {
      store.changePly(7);
      store.changeBranch(1);
      return new TextEncoder().encode(sampleKIF);
    });
    mockAPI.saveRecordFileBackup.mockImplementationOnce(async () => {
      store.changePly(0);
      store.backToMainBranch();
    });

    const opening = store.openBatchAnalysisFile("saved.kifu");
    useConfirmationStore().ok();

    expect(await opening).toBe(true);
    expect(store.serverKifuPath).toBe("saved.kifu");
    expect(store.isRecordFileUnsaved).toBe(false);
    expect(useErrorStore().hasError).toBe(false);
    expect(useBusyState().isBusy).toBe(false);
  });
  it("requires confirmation and a successful backup before opening a saved batch result", async () => {
    const store = createStore();
    store.updateRecordComment("draft");
    const denied = store.openBatchAnalysisFile("saved.kifu");
    useConfirmationStore().cancel();
    expect(await denied).toBe(false);
    expect(mockAPI.openRecord).not.toHaveBeenCalled();
    mockAPI.openRecord.mockResolvedValue(new TextEncoder().encode(sampleKIF));
    mockAPI.saveRecordFileBackup.mockRejectedValueOnce(new Error("backup failed"));
    const accepted = store.openBatchAnalysisFile("saved.kifu");
    useConfirmationStore().ok();
    expect(await accepted).toBe(false);
    expect(store.record.first.comment).toBe("draft");
    expect(store.isRecordFileUnsaved).toBe(true);
  });

  it("openRecord/csa/success", async () => {
    mockAPI.showOpenRecordDialog.mockResolvedValueOnce({
      path: "/test/sample.csa",
      data: new TextEncoder().encode(sampleCSA),
    });
    const store = createStore();
    await store.openRecord();
    expect(useBusyState().isBusy).toBeFalsy();
    expect(useErrorStore().errors).toStrictEqual([]);
    expect(store.recordFilePath).toBe("/test/sample.csa");
    const moves = store.record.moves;
    expect(moves.length).toBe(13);
    expect(useErrorStore().hasError).toBeFalsy();
    expect(mockAPI.showOpenRecordDialog).toBeCalledTimes(1);
    expect(mockAPI.openRecord).not.toHaveBeenCalled();
    expect(store.isRecordFileUnsaved).toBeFalsy();
  });

  it("openRecord/invalidState", () => {
    const store = createStore();
    store.showGameDialog();
    store.openRecord();
    const moves = store.record.moves;
    expect(moves.length).toBe(1);
    expect(useErrorStore().hasError).toBeTruthy();
    expect(store.recordFilePath).toBeUndefined();
  });

  it("openRecord/cancel", async () => {
    mockAPI.showOpenRecordDialog.mockResolvedValueOnce(undefined);
    const store = createStore();
    const opening = store.openRecord();
    expect(useBusyState().isBusy).toBeTruthy();
    expect(await opening).toBe(false);
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.recordFilePath).toBeUndefined();
    expect(useErrorStore().hasError).toBeFalsy();
  });

  describe("local record history", () => {
    const formats = [
      { extension: ".csa", exportText: exportCSA },
      { extension: ".jkf", exportText: exportJKFString },
      { extension: ".ki2", exportText: exportKI2 },
    ];
    const usi = "position startpos moves 7g7f";
    const sourceRecord = () => {
      const record = Record.newByUSI(usi);
      if (record instanceof Error) throw record;
      return record;
    };

    it.each(formats)(
      "registers a picked $extension file as a restorable KIF",
      async ({ extension, exportText }) => {
        const text = exportText(sourceRecord());
        const path = issueTempFileURI("local" + extension);
        const data =
          extension === ".ki2"
            ? new Uint8Array(convert(text, { type: "arraybuffer", to: "SJIS" }))
            : new TextEncoder().encode(text);
        mockAPI.showOpenRecordDialog.mockResolvedValueOnce({ path, data });
        const store = createStore();

        expect(await store.openRecord()).toBe(true);
        expect(store.recordFilePath).toBe(path);
        expect(store.isRecordFileUnsaved).toBe(false);
        expect(store.record.getUSI({ startpos: true, allMoves: true })).toBe(usi);
        expect(mockAPI.openRecord).not.toHaveBeenCalled();
        expect(mockAPI.addRecordFileHistory).not.toHaveBeenCalled();
        expect(mockAPI.saveRecordFileBackup).toHaveBeenCalledOnce();
        const [[kif]] = mockAPI.saveRecordFileBackup.mock.calls;
        expect(kif).toContain("手数----指手---------消費時間--");

        store.showRecordFileHistoryDialog();
        store.restoreFromBackupV2(kif);
        expect(store.record.getUSI({ startpos: true, allMoves: true })).toBe(usi);
        expect(store.recordFilePath).toBeUndefined();
        expect(store.appState).toBe(AppState.NORMAL);
        expect(useErrorStore().hasError).toBe(false);
      },
    );

    it.each(formats)(
      "restores a legacy backup containing raw $extension text",
      ({ exportText }) => {
        const store = createStore();
        store.showRecordFileHistoryDialog();
        store.restoreFromBackupV2(exportText(sourceRecord()));

        expect(store.record.getUSI({ startpos: true, allMoves: true })).toBe(usi);
        expect(store.appState).toBe(AppState.NORMAL);
        expect(useErrorStore().hasError).toBe(false);
      },
    );

    it("restores a KIF backup with zero moves", () => {
      const store = createStore();
      store.pasteRecord(usi);
      const empty = new Record();
      empty.first.comment = "初期局面のコメント";
      store.showRecordFileHistoryDialog();
      store.restoreFromBackupV2(exportKIF(empty));

      expect(store.record.length).toBe(0);
      expect(store.record.first.comment).toBe("初期局面のコメント\n");
      expect(store.appState).toBe(AppState.NORMAL);
      expect(useErrorStore().hasError).toBe(false);
    });

    it("leaves the current record intact when a legacy JKF backup is invalid", () => {
      const store = createStore();
      store.pasteRecord(usi);
      store.showRecordFileHistoryDialog();
      store.restoreFromBackupV2('{"moves":[]}');

      expect(store.record.getUSI({ startpos: true, allMoves: true })).toBe(usi);
      expect(store.appState).toBe(AppState.RECORD_FILE_HISTORY_DIALOG);
      expect(useErrorStore().hasError).toBe(true);
    });

    it("does not register an invalid local file", async () => {
      mockAPI.showOpenRecordDialog.mockResolvedValueOnce({
        path: issueTempFileURI("bad.jkf"),
        data: new TextEncoder().encode("{}"),
      });
      const store = createStore();

      expect(await store.openRecord()).toBe(false);
      expect(store.recordFilePath).toBeUndefined();
      expect(mockAPI.saveRecordFileBackup).not.toHaveBeenCalled();
      expect(mockAPI.addRecordFileHistory).not.toHaveBeenCalled();
      expect(useErrorStore().hasError).toBe(true);
    });
  });

  it("saveRecord/success", async () => {
    mockAPI.showSaveRecordDialog.mockResolvedValue("/test/sample.csa");
    mockAPI.saveRecord.mockResolvedValue();
    const store = createStore();
    await store.saveRecord();
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.recordFilePath).toBe("/test/sample.csa");
    expect(useErrorStore().hasError).toBeFalsy();
    expect(mockAPI.showSaveRecordDialog).toBeCalledTimes(1);
    expect(mockAPI.saveRecord).toBeCalledTimes(1);
    expect(mockAPI.saveRecord.mock.calls[0][0]).toBe("/test/sample.csa");
    const data = new TextDecoder().decode(mockAPI.saveRecord.mock.calls[0][1]);
    expect(data).toMatch(/^V2\.2/);
    expect(store.isRecordFileUnsaved).toBeFalsy();
    expect(useToastStore().toasts).toMatchObject([
      { type: "success", message: t.recordDataWasSaved },
    ]);
  });

  it("saveRecord/restores local downloads from history rather than reopening their filename", async () => {
    mockAPI.showSaveRecordDialog.mockResolvedValueOnce("saved.kifu");
    mockAPI.saveRecord.mockResolvedValueOnce(undefined);
    const store = createStore();
    const usi = "position startpos moves 7g7f";
    store.pasteRecord(usi);

    await store.saveRecord();

    expect(store.recordFilePath).toBe("saved.kifu");
    expect(store.isRecordFileUnsaved).toBe(false);
    expect(mockAPI.addRecordFileHistory).not.toHaveBeenCalled();
    expect(mockAPI.saveRecordFileBackup).toHaveBeenCalledOnce();
    const [[kif]] = mockAPI.saveRecordFileBackup.mock.calls;

    store.pasteRecord("position startpos moves 2g2f");
    store.showRecordFileHistoryDialog();
    store.restoreFromBackupV2(kif);

    expect(store.record.getUSI({ startpos: true, allMoves: true })).toBe(usi);
    expect(store.recordFilePath).toBeUndefined();
    expect(store.appState).toBe(AppState.NORMAL);
    expect(mockAPI.openRecord).not.toHaveBeenCalled();
    expect(useErrorStore().hasError).toBe(false);
  });

  it("saveRecord/serverOverwrite", async () => {
    mockAPI.openRecord.mockResolvedValue(
      new Uint8Array(convert(sampleKIF, { type: "arraybuffer", to: "SJIS" })),
    );
    mockAPI.saveServerKifu.mockResolvedValue("games/sample.kif");
    const store = createStore();
    await store.openRecord("server://games/sample.kif");

    await store.saveRecord({ overwrite: true });

    expect(mockAPI.showSaveRecordDialog).not.toHaveBeenCalled();
    expect(mockAPI.saveServerKifu).toHaveBeenCalledWith(
      "games/sample.kif",
      expect.any(Uint8Array),
      true,
    );
    expect(store.serverKifuPath).toBe("games/sample.kif");
    expect(store.isRecordFileUnsaved).toBeFalsy();
    expect(useToastStore().toasts).toMatchObject([
      { type: "success", message: t.recordDataWasSaved },
    ]);
  });

  it("saveRecord uses the canonical path returned by the server for tracking and history", async () => {
    mockAPI.openRecord.mockResolvedValue(new TextEncoder().encode(sampleKIF));
    mockAPI.saveServerKifu.mockResolvedValue("Games/sample.kif");
    const store = createStore();
    await store.openRecord("server://games/sample.kif");

    await store.saveRecord({ path: "server://games/sample.kif" });

    // A plain save to the open path asks before overwriting; only the explicit overwrite skips it.
    expect(mockAPI.saveServerKifu).toHaveBeenCalledWith(
      "games/sample.kif",
      expect.any(Uint8Array),
      false,
    );
    expect(store.serverKifuPath).toBe("Games/sample.kif");
    expect(mockAPI.addRecordFileHistory).toHaveBeenLastCalledWith("server://Games/sample.kif");
  });

  it("saveRecord/does not treat the previous server path as current after a paste", async () => {
    mockAPI.openRecord.mockResolvedValue(new TextEncoder().encode(sampleKIF));
    mockAPI.showSaveRecordDialog.mockResolvedValue("");
    mockAPI.saveServerKifu.mockResolvedValue(undefined);
    const store = createStore();
    const original = "server://games/original.kifu";
    await store.openRecord(original);

    store.pasteRecord("position startpos moves 7g7f");

    expect(store.recordFilePath).toBeUndefined();
    expect(store.serverKifuPath).toBeUndefined();
    expect(store.isRecordFileUnsaved).toBe(true);
    await store.saveRecord({ overwrite: true });
    expect(mockAPI.showSaveRecordDialog).toHaveBeenCalledOnce();
    expect(mockAPI.showSaveRecordDialog).not.toHaveBeenCalledWith(original);
    expect(mockAPI.saveServerKifu).not.toHaveBeenCalled();

    await store.saveRecord({ path: original });
    expect(mockAPI.saveServerKifu).toHaveBeenCalledOnce();
    const [path, data, overwrite] = mockAPI.saveServerKifu.mock.calls[0];
    expect(path).toBe("games/original.kifu");
    expect(new TextDecoder().decode(data)).toContain("７六歩");
    expect(overwrite).toBe(false);
    expect(store.serverKifuPath).toBeUndefined();
    expect(store.isRecordFileUnsaved).toBe(true);
  });

  it("saveRecord/does not mark a replacement as saved when a previous save completes", async () => {
    mockAPI.openRecord.mockResolvedValue(new TextEncoder().encode(sampleKIF));
    const write = Promise.withResolvers<string | undefined>();
    mockAPI.saveServerKifu.mockReturnValue(write.promise);
    const store = createStore();
    await store.openRecord("server://games/original.kifu");

    const saving = store.saveRecord({ overwrite: true });
    store.pasteRecord("position startpos moves 7g7f");
    write.resolve("games/original.kifu");
    await saving;

    expect(store.record.length).toBe(1);
    expect(store.serverKifuPath).toBeUndefined();
    expect(store.isRecordFileUnsaved).toBe(true);
    expect(useToastStore().toasts).toHaveLength(0);
  });

  it.each(["mergeIntoRoot", "mergeIntoCurrent"] as const)(
    "pasteRecord/%s keeps the current server path",
    async (mode) => {
      mockAPI.openRecord.mockResolvedValue(new TextEncoder().encode(sampleKIF));
      const store = createStore();
      await store.openRecord("server://games/original.kifu");

      store.pasteRecord("position startpos moves 7g7f", mode);

      expect(store.serverKifuPath).toBe("games/original.kifu");
      expect(store.isRecordFileUnsaved).toBe(true);
      expect(useErrorStore().hasError).toBe(false);
    },
  );

  it("saveRecord/serverSaveAs does not silently overwrite another destination", async () => {
    mockAPI.openRecord.mockResolvedValue(
      new Uint8Array(convert(sampleKIF, { type: "arraybuffer", to: "SJIS" })),
    );
    mockAPI.saveServerKifu.mockResolvedValue("games/other.kif");
    const store = createStore();
    await store.openRecord("server://games/original.kif");

    await store.saveRecord({ path: "server://games/other.kif" });

    expect(mockAPI.saveServerKifu).toHaveBeenCalledWith(
      "games/other.kif",
      expect.any(Uint8Array),
      false,
    );
    expect(mockAPI.addRecordFileHistory).toHaveBeenLastCalledWith("server://games/other.kif");
    expect(mockAPI.saveRecordFileBackup).not.toHaveBeenCalled();
  });

  it("saveRecord/failureKeepsRecordUnsavedAndOriginalPath", async () => {
    mockAPI.openRecord.mockResolvedValue(
      new Uint8Array(convert(sampleKIF, { type: "arraybuffer", to: "SJIS" })),
    );
    mockAPI.saveServerKifu.mockRejectedValue(new Error("write failed"));
    const store = createStore();
    await store.openRecord("server://games/original.kif");
    const move = store.record.position.createMoveByUSI("2g2f");
    if (!move) throw new Error("Failed to create a test move");
    store.doMove(move);

    await store.saveRecord({ path: "server://games/new.kif" });

    expect(store.serverKifuPath).toBe("games/original.kif");
    expect(store.isRecordFileUnsaved).toBeTruthy();
    expect(useToastStore().toasts).toHaveLength(0);
    expect(useErrorStore().hasError).toBeTruthy();
  });

  it("saveRecord/cancelledOverwriteKeepsEditsWithoutErrorOrSuccess", async () => {
    mockAPI.openRecord.mockResolvedValue(
      new Uint8Array(convert(sampleKIF, { type: "arraybuffer", to: "SJIS" })),
    );
    mockAPI.saveServerKifu.mockResolvedValue(undefined);
    const store = createStore();
    await store.openRecord("server://games/original.kif");
    store.doMove(store.record.position.createMoveByUSI("2g2f")!);
    await store.saveRecord({ path: "server://games/other.kif" });
    expect(store.serverKifuPath).toBe("games/original.kif");
    expect(store.isRecordFileUnsaved).toBe(true);
    expect(useToastStore().toasts).toHaveLength(0);
    expect(useErrorStore().hasError).toBe(false);
    expect(useBusyState().isBusy).toBe(false);
  });

  it("saveRecord/csaV3", async () => {
    mockAPI.showSaveRecordDialog.mockResolvedValue("/test/sample.csa");
    mockAPI.saveRecord.mockResolvedValue();
    await useAppSettings().updateAppSettings({ useCSAV3: true });
    const store = createStore();

    await store.saveRecord();

    const data = new TextDecoder().decode(mockAPI.saveRecord.mock.calls[0][1]);
    expect(data).toMatch(/^'CSA encoding=UTF-8\r\nV3\.0\r\n/);
  });

  it("saveRecord/invalidState", () => {
    const store = createStore();
    store.showGameDialog();
    store.saveRecord();
    expect(useErrorStore().hasError).toBeFalsy();
    expect(store.recordFilePath).toBeUndefined();
  });

  it("saveRecord/cancel", async () => {
    mockAPI.showSaveRecordDialog.mockResolvedValue("");
    const store = createStore();
    await store.saveRecord();
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.recordFilePath).toBeUndefined();
    expect(useErrorStore().hasError).toBeFalsy();
    expect(mockAPI.showSaveRecordDialog).toBeCalledTimes(1);
    expect(mockAPI.saveRecord).toBeCalledTimes(0);
    expect(mockAPI.saveRecordFileBackup).not.toHaveBeenCalled();
  });

  it("saveRecord/noOverwrite", async () => {
    mockAPI.openRecord.mockResolvedValue(
      new Uint8Array(convert(sampleKIF, { type: "arraybuffer", to: "SJIS" })),
    );
    mockAPI.showSaveRecordDialog.mockResolvedValue("/test/sample2.csa");
    mockAPI.saveRecord.mockResolvedValue();
    const store = createStore();
    await store.openRecord("/test/sample1.csa");
    await store.saveRecord();
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.recordFilePath).toBe("/test/sample2.csa");
    expect(useErrorStore().hasError).toBeFalsy();
    expect(store.isRecordFileUnsaved).toBeFalsy();
    expect(mockAPI.showSaveRecordDialog).toBeCalledTimes(1);
    expect(mockAPI.saveRecord).toBeCalledTimes(1);
  });

  it("saveRecord/overwrite", async () => {
    mockAPI.openRecord.mockResolvedValue(
      new Uint8Array(convert(sampleKIF, { type: "arraybuffer", to: "SJIS" })),
    );
    mockAPI.showSaveRecordDialog.mockResolvedValue("/test/sample2.csa");
    mockAPI.saveRecord.mockResolvedValue();
    const store = createStore();
    await store.openRecord("/test/sample1.csa");
    await store.saveRecord({ overwrite: true });
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.recordFilePath).toBe("/test/sample1.csa");
    expect(useErrorStore().hasError).toBeFalsy();
    expect(store.isRecordFileUnsaved).toBeFalsy();
    expect(mockAPI.showSaveRecordDialog).toBeCalledTimes(0);
    expect(mockAPI.saveRecord).toBeCalledTimes(1);
  });

  it("saveRecord/specificFormat", async () => {
    mockAPI.showSaveRecordDialog.mockResolvedValue("/test/sample.jkf");
    mockAPI.saveRecord.mockResolvedValue();
    const store = createStore();
    await store.saveRecord({ format: RecordFileFormat.JKF });
    expect(useBusyState().isBusy).toBeFalsy();
    expect(store.recordFilePath).toBe("/test/sample.jkf");
    expect(useErrorStore().hasError).toBeFalsy();
    expect(mockAPI.showSaveRecordDialog).toBeCalledTimes(1);
    expect(mockAPI.showSaveRecordDialog.mock.calls[0][0]).toMatch(/\.jkf$/);
    expect(mockAPI.saveRecord).toBeCalledTimes(1);
    expect(mockAPI.saveRecord.mock.calls[0][0]).toBe("/test/sample.jkf");
    const data = new TextDecoder().decode(mockAPI.saveRecord.mock.calls[0][1]);
    expect(data).toMatch(/^\{.*\}$/);
    expect(store.isRecordFileUnsaved).toBeFalsy();
  });

  it("showJishogiPoints", () => {
    const store = createStore();
    // https://denryu-sen.jp/denryusen/dr3_production/dist/#/dr3prd+t_test1_test2-600-2F+aobazero+aobazerotest+20221201210630
    store.pasteRecord(
      "2GK1+L3/2+P+S+R1G+N1/3+B1GG2/9/+r8/1+bs6/+p+p3+n3/2+n2k3/6+p2 b 2SN7P3l7p 375",
    );
    store.showJishogiPoints();
    expect(useMessageStore().message).toStrictEqual({
      text: "持将棋の点数",
      attachments: [
        {
          type: "list",
          items: [
            {
              text: "先手",
              children: [
                "Points (Total): 28",
                "Points (Declaration): 28",
                "Rule-24: DRAW",
                "Rule-27: WIN",
              ],
            },
            {
              text: "後手",
              children: [
                "Points (Total): 26",
                "Points (Declaration): 15",
                "Rule-24: LOSE",
                "Rule-27: LOSE",
              ],
            },
          ],
        },
      ],
    });
  });

  it("openRecord/book/success", async () => {
    const { useBookStore } = await import("@/renderer/store/book.js");
    const mockBookStore = useBookStore();
    const store = createStore();
    await store.openRecord("/test/sample.db");
    expect(useBusyState().isBusy).toBeFalsy();
    expect(useErrorStore().errors).toStrictEqual([]);
    expect(mockBookStore.openBook).toBeCalledTimes(1);
    expect(mockBookStore.openBook).toBeCalledWith("/test/sample.db");
  });

  it("saveRecord/useUTF8ForKifAndKi2/disabled", async () => {
    await useAppSettings().updateAppSettings({ returnCode: "\n" });
    const store = createStore();
    mockAPI.saveRecord.mockResolvedValue();

    store.pasteRecord(sampleEncodingKIF);

    mockAPI.showSaveRecordDialog.mockResolvedValueOnce("/test/output.kif");
    store.saveRecord();
    await new Promise((resolve) => setTimeout(resolve));
    expect(useErrorStore().hasError).toBeFalsy();
    expect(new Uint8Array(mockAPI.saveRecord.mock.calls[0][1])).toEqual(
      new Uint8Array(fs.readFileSync("src/tests/testdata/encoding/sjis.kif")),
    );

    mockAPI.showSaveRecordDialog.mockResolvedValueOnce("/test/output.ki2");
    store.saveRecord();
    await new Promise((resolve) => setTimeout(resolve));
    expect(useErrorStore().hasError).toBeFalsy();
    expect(new Uint8Array(mockAPI.saveRecord.mock.calls[1][1])).toEqual(
      new Uint8Array(fs.readFileSync("src/tests/testdata/encoding/sjis.ki2")),
    );
  });

  it("saveRecord/useUTF8ForKifAndKi2/enabled", async () => {
    await useAppSettings().updateAppSettings({ returnCode: "\n", useUTF8ForKifAndKi2: true });
    const store = createStore();
    mockAPI.saveRecord.mockResolvedValue();

    store.pasteRecord(sampleEncodingKIF);

    mockAPI.showSaveRecordDialog.mockResolvedValueOnce("/test/output.kif");
    store.saveRecord();
    await new Promise((resolve) => setTimeout(resolve));
    expect(useErrorStore().hasError).toBeFalsy();
    expect(new Uint8Array(mockAPI.saveRecord.mock.calls[0][1])).toEqual(
      new Uint8Array(fs.readFileSync("src/tests/testdata/encoding/utf8.kif")),
    );

    mockAPI.showSaveRecordDialog.mockResolvedValueOnce("/test/output.ki2");
    store.saveRecord();
    await new Promise((resolve) => setTimeout(resolve));
    expect(useErrorStore().hasError).toBeFalsy();
    expect(new Uint8Array(mockAPI.saveRecord.mock.calls[1][1])).toEqual(
      new Uint8Array(fs.readFileSync("src/tests/testdata/encoding/utf8.ki2")),
    );
  });

  describe("pasteRecord", () => {
    it("should call onPaste handler when registered", () => {
      const store = createStore();
      const onPaste = vi.fn();
      store.setOnPasteHandler(onPaste);
      store.pasteRecord("test-data");
      expect(onPaste).toHaveBeenCalledWith("test-data");
      expect(store.record.moves).toHaveLength(1); // Main record should not be updated
    });

    it("should buffer data as pending when not in NORMAL state and no handler exists", () => {
      const store = createStore();
      store.showServerKifuDialog();
      expect(store.appState).toBe(AppState.SERVER_KIFU_DIALOG);

      store.pasteRecord("pending-data");
      expect(store.dequeuePendingPasteData()).toBe("pending-data");
      expect(store.dequeuePendingPasteData()).toBeUndefined();
    });

    it("should update main record when in NORMAL state and no handler exists", () => {
      const store = createStore();
      expect(store.appState).toBe(AppState.NORMAL);
      store.pasteRecord("position startpos moves 7g7f");
      expect(store.record.moves).toHaveLength(2);
    });
  });

  describe("vision scan", () => {
    const createVisionEditSession = (): VisionEditSession => ({
      sourceImage: new Blob(["image"], { type: "image/jpeg" }),
      response: {
        ok: true,
        sfen: "9/9/9/9/9/9/9/9/9 w - 1",
        confidence: 0.9,
        candidates: [],
        warnings: [],
      },
      viewpoint: "white",
      positionType: "mate",
    });

    it("keeps the scan session for the position edit dialog", () => {
      const store = createStore();
      const session = createVisionEditSession();

      store.showVisionScanDialog();
      store.showVisionPositionEditDialog(session);

      expect(store.appState).toBe(AppState.VISION_POSITION_EDIT_DIALOG);
      expect(store.visionEditSession).toBe(session);
    });

    it("clears the scan session when the position edit dialog is cancelled", () => {
      const store = createStore();

      store.showVisionScanDialog();
      store.showVisionPositionEditDialog(createVisionEditSession());
      store.destroyModalDialog();

      expect(store.visionEditSession).toBeNull();
    });

    it("returns to normal after importing from the position edit dialog", () => {
      const store = createStore();
      const session = createVisionEditSession();

      store.showVisionScanDialog();
      store.showVisionPositionEditDialog(session);
      store.importVisionSFEN(session.response.sfen);

      expect(store.appState).toBe(AppState.NORMAL);
      expect(store.visionEditSession).toBeNull();
    });
  });

  describe("showPasteDialog nested support", () => {
    it("should save current state and restore it after closing", async () => {
      const store = createStore();
      await useAppSettings().updateAppSettings({ showPasteDialog: true });

      // Open ServerKifuDialog first
      store.showServerKifuDialog();
      expect(store.appState).toBe(AppState.SERVER_KIFU_DIALOG);

      // Open PasteDialog from ServerKifuDialog
      store.showPasteDialog();
      expect(store.appState).toBe(AppState.PASTE_DIALOG);

      // Close PasteDialog
      store.closeModalDialog();
      expect(store.appState).toBe(AppState.SERVER_KIFU_DIALOG);

      // Close ServerKifuDialog
      store.closeModalDialog();
      expect(store.appState).toBe(AppState.NORMAL);
    });
  });

  describe("kifu preview", () => {
    it("keeps the main record unchanged while preview is open", () => {
      const store = createStore();
      const originalSfen = store.record.position.sfen;
      const request = {
        path: "games/example.kif",
        matchedPly: 4,
        matchedSfen: "position",
      };

      store.showKifuPreviewDialog(request);

      expect(store.kifuPreview).toEqual(request);
      expect(store.appState).toBe(AppState.NORMAL);
      expect(store.record.position.sfen).toBe(originalSfen);

      store.closeKifuPreviewDialog();

      expect(store.kifuPreview).toBeUndefined();
      expect(store.appState).toBe(AppState.NORMAL);
      expect(store.record.position.sfen).toBe(originalSfen);

      store.showServerKifuDialog();
      store.showKifuPreviewDialog(request);

      expect(store.kifuPreview).toEqual(request);

      store.closeKifuPreviewDialog();

      expect(store.kifuPreview).toBeUndefined();
      expect(store.appState).toBe(AppState.SERVER_KIFU_DIALOG);
      expect(store.record.position.sfen).toBe(originalSfen);
    });

    it("moves within the preview targets without changing the main record", () => {
      const store = createStore();
      const originalSfen = store.record.position.sfen;
      store.showServerKifuDialog();
      store.showKifuPreviewDialog({
        path: "games/second.kif",
        targets: [{ path: "games/first.kif" }, { path: "games/second.kif" }],
        targetIndex: 1,
      });

      store.moveKifuPreview(-1);
      expect(store.kifuPreview).toMatchObject({ path: "games/first.kif", targetIndex: 0 });

      store.moveKifuPreview(-1);
      expect(store.kifuPreview).toMatchObject({ path: "games/first.kif", targetIndex: 0 });

      store.moveKifuPreview(1);
      expect(store.kifuPreview).toMatchObject({ path: "games/second.kif", targetIndex: 1 });
      expect(store.record.position.sfen).toBe(originalSfen);
    });

    it("opens the preview target at the matched ply and closes the dialogs on success", async () => {
      mockAPI.openRecord.mockResolvedValueOnce(new TextEncoder().encode(sampleKIF));
      const store = createStore();
      store.showServerKifuDialog();
      store.showKifuPreviewDialog({ path: "games/example.kifu", matchedPly: 4 });

      await store.openKifuPreviewRecord();

      expect(mockAPI.openRecord).toHaveBeenCalledExactlyOnceWith("server://games/example.kifu");
      expect(store.serverKifuPath).toBe("games/example.kifu");
      expect(store.record.current.ply).toBe(4);
      expect(store.kifuPreview).toBeUndefined();
      expect(store.appState).toBe(AppState.NORMAL);
    });

    it("keeps the preview and the current record if opening the target fails", async () => {
      mockAPI.openRecord.mockRejectedValueOnce(new Error("file not found"));
      const store = createStore();
      const request = { path: "games/missing.kifu" };
      store.showServerKifuDialog();
      store.showKifuPreviewDialog(request);

      await store.openKifuPreviewRecord();

      expect(store.kifuPreview).toEqual(request);
      expect(store.appState).toBe(AppState.SERVER_KIFU_DIALOG);
      expect(store.serverKifuPath).toBeUndefined();
      expect(store.record.length).toBe(0);
      expect(useErrorStore().hasError).toBe(true);
    });
  });
});
