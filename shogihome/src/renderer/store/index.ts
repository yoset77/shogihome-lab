import api, { isMobileWebApp } from "@/renderer/ipc/api";
import {
  Color,
  exportCSA,
  ImmutableRecord,
  ImmutableNode,
  Move,
  Record,
  formatSpecialMove,
  exportKIF,
  RecordMetadataKey,
  ImmutablePosition,
  DoMoveOption,
  SpecialMoveType,
  exportKI2,
  RecordFormatType,
  exportJKFString,
  countJishogiDeclarationPoint,
  judgeJishogiDeclaration,
  JishogiDeclarationRule,
  countJishogiPoint,
  Position,
  InitialPositionType,
  exportBOD,
  formatKIFMove,
} from "tsshogi";
import { markRaw, reactive, UnwrapNestedRefs, watch } from "vue";
import { GameSettings } from "@/common/settings/game";
import { ClockSoundTarget, Tab, TextDecodingRule } from "@/common/settings/app";
import { beepShort, beepUnlimited, playPieceBeat, stopBeep } from "@/renderer/devices/audio";
import {
  RecordManager,
  SearchInfoSenderType,
  SearchInfo as SearchInfoParam,
  ChangePositionHandler,
  UpdateCustomDataHandler,
  UpdateTreeHandler,
} from "./record.js";
import { calculateGameStatistics, GameManager, GameResults } from "./game.js";
import { GameViewState, type GameViewSettings } from "./game_view";
import { generateRecordFileName } from "@/renderer/helpers/path";
import { ResearchSettings } from "@/common/settings/research";
import { USIPlayerMonitor, USIMonitor } from "./usi.js";
import { AppState, ResearchState } from "@/common/control/state";
import { useMessageStore } from "./message.js";
import { useToastStore } from "./toast.js";
import { AnalysisManager } from "./analysis.js";
import type { AnalysisJobStatus } from "@/common/analysis/types";
import { AnalysisSettings } from "@/common/settings/analysis";
import { MateSearchSettings } from "@/common/settings/mate";
import { LogLevel } from "@/common/log";
import { GameClockDisplay } from "./game_clock.js";
import type { GameSnapshot } from "@/common/game/protocol";
import { hasUSIPVMoves, type USIInfoCommand, type USIPVEnd } from "@/common/game/usi";
import { ResearchManager } from "./research.js";
import { SearchInfo } from "@/renderer/players/player";
import { useAppSettings } from "./settings.js";
import { t } from "@/common/i18n/index";
import { MateSearchManager } from "./mate.js";
import {
  detectUnsupportedRecordProperties,
  getRecordDocumentContent,
} from "@/renderer/helpers/record";
import {
  RecordFileFormat,
  detectRecordFileFormatByPath,
  getStandardRecordFileFormats,
  KifuPreviewRequest,
} from "@/common/file/record";
import { setOnStartSearchHandler, setOnUpdateUSIInfoHandler } from "@/renderer/players/usi_events";
import { useErrorStore } from "./error.js";
import { useBusyState } from "./busy.js";
import { Confirmation, useConfirmationStore } from "./confirm.js";
import { clearURLParams, loadRecordForWebApp, saveRecordForWebApp } from "./webapp.js";
import { useBookStore } from "./book.js";
import { CommentBehavior } from "@/common/settings/comment";
import { Attachment, ListItem } from "@/common/message";
import type { VisionEditSession } from "@/renderer/vision/types";
import type { JobSummary } from "@/common/jobs/types";
import { isReloadNavigation } from "./job_storage";
import { guardJobRecovery, releaseJobTab } from "./job_tab_guard";
import type { BatchAnalysisSource, BatchAnalysisPlan } from "@/common/analysis/batch";
import type { BatchAnalysisSettings } from "@/common/settings/batch_analysis";
import { saveBatchAnalysisSettings } from "./batch_analysis";

const puzzleHistoryKey = "shogihome-puzzle-history";
const puzzleHistoryExpirationDays = 28;

type PuzzleHistory = { [sfen: string]: number };

function loadPuzzleHistory(): PuzzleHistory {
  const data = localStorage.getItem(puzzleHistoryKey);
  return data ? JSON.parse(data) : {};
}

function savePuzzleHistory(history: PuzzleHistory) {
  // Remove expired entries
  const now = Date.now();
  const expirationTime = puzzleHistoryExpirationDays * 24 * 60 * 60 * 1000;
  Object.keys(history).forEach((sfen) => {
    if (now - history[sfen] > expirationTime) {
      delete history[sfen];
    }
  });
  localStorage.setItem(puzzleHistoryKey, JSON.stringify(history));
}

export type Puzzle = {
  type?: "next_move" | "evaluation";
  sfen: string;
  correct_move: string;
  info?: string;
  win_rate_best?: number;
  win_rate_second?: number;
  engine_eval?: number; // 0.0 - 1.0
  eval_diff?: number;
};

export type PuzzleResult = {
  status: "correct" | "incorrect" | "evaluation" | "revealed";
  text: string;
  sfen: string;
};

let cachedPuzzles: Puzzle[] | undefined;
let cachedManifest: { file: string; count: number }[] | undefined;
let isUpdatingPuzzles = false;

async function fetchPuzzles(
  manifest?: { file: string; count: number }[],
): Promise<{ manifest: { file: string; count: number }[]; puzzles: Puzzle[] }> {
  if (!manifest) {
    const manifestResponse = await fetch("/puzzles-manifest.json");
    if (!manifestResponse.ok) {
      throw new Error(t.failedToLoadPuzzleManifest);
    }
    manifest = await manifestResponse.json();
  }
  if (!manifest || !manifest.length) {
    throw new Error(t.noPuzzlesFoundInManifest);
  }

  const puzzles: Puzzle[] = [];
  for (const item of manifest) {
    const response = await fetch(`/puzzles/${item.file}`);
    if (!response.ok) {
      api.log(LogLevel.ERROR, t.failedToLoadPuzzleFile(item.file));
      continue;
    }
    const data: Puzzle[] = await response.json();
    puzzles.push(...data);
  }
  return { manifest, puzzles };
}

export type PVPreview = {
  position: ImmutablePosition;
  engineName?: string;
  multiPV?: number;
  depth?: number;
  selectiveDepth?: number;
  timeMs?: number;
  nodes?: number;
  score?: number;
  mate?: number;
  lowerBound?: boolean;
  upperBound?: boolean;
  pv: Move[];
  pvEnd?: USIPVEnd;
};

export enum EvaluationArea {
  ADVANTAGE_BIG = 0, // >= 0.70
  ADVANTAGE = 1, // 0.56 - 0.69
  EVEN = 2, // 0.45 - 0.55
  DISADVANTAGE = 3, // 0.31 - 0.44
  DISADVANTAGE_BIG = 4, // <= 0.30
}

function getMessageAttachmentsByGameResults(results: GameResults): Attachment[] {
  const statistics = calculateGameStatistics(results);
  return [
    {
      type: "list",
      items: [
        {
          text: results.player1.name,
          children: [
            `${t.wins}: ${results.player1.win}`,
            `${t.winsOnBlack}: ${results.player1.winBlack}`,
            `${t.winsOnWhite}: ${results.player1.winWhite}`,
          ],
        },
        {
          text: results.player2.name,
          children: [
            `${t.wins}: ${results.player2.win}`,
            `${t.winsOnBlack}: ${results.player2.winBlack}`,
            `${t.winsOnWhite}: ${results.player2.winWhite}`,
          ],
        },
        { text: `${t.draws}: ${results.draw}` },
        { text: `${t.validGames}: ${results.total - results.invalid}` },
        { text: `${t.invalidGames}: ${results.invalid}` },
        {
          text: `${t.eloRatingDiff} (${t.ignoreDraws})`,
          children: [
            `${statistics.rating.toFixed(2)}`,
            `95% CI: [${statistics.ratingLower.toFixed(1)}, ${statistics.ratingUpper.toFixed(1)}]`,
          ],
        },
        {
          text: "二項検定", // TODO: i18n
          children: [
            `np > 5: ${statistics.npIsGreaterThan5 ? "True" : "False"}`,
            `${t.zValue}: ${statistics.zValue.toFixed(2)}`,
            `${t.significance5pc}: ${statistics.significance5pc ? "True" : "False"}`,
            `${t.significance1pc}: ${statistics.significance1pc ? "True" : "False"}`,
          ],
        },
      ],
    },
  ];
}

class Store {
  analysisSource?: BatchAnalysisSource;
  isJobsDialogVisible = false;
  private recordManager = new RecordManager(loadRecordForWebApp());
  private _appState = AppState.NORMAL;
  private _lastAppState = AppState.NORMAL;
  private _isAppSettingsDialogVisible = false;
  private _isAnalysisDBManagerDialogVisible = false;
  private _isServerSideKifuEnabled = false;
  private _pvPreview?: PVPreview;
  private _kifuPreview?: KifuPreviewRequest;
  private usiMonitor = new USIMonitor();
  private blackClock = new GameClockDisplay();
  private whiteClock = new GameClockDisplay();
  private gameManager = new GameManager(this.recordManager, this.blackClock, this.whiteClock);
  private gameView = new GameViewState();
  // Restored comments must not flash before the retained game's players are known.
  private gameViewRecoveryPending = !!this.gameManager.hasRetainedSession;
  private analysisManager = new AnalysisManager(this.recordManager);
  private mateSearchManager = new MateSearchManager();
  private _researchState = ResearchState.IDLE;
  private researchManager = new ResearchManager();
  private engineStartup?: AbortController;
  private cancellingEngineStartup = false;
  private _duplicatePositionsSFEN = "";
  private _visionEditSession: VisionEditSession | null = null;
  private isForceStopping = false;
  private _puzzle: Puzzle | null = null;
  private _puzzleResult: PuzzleResult | null = null;
  private _reactive: UnwrapNestedRefs<Store>;
  private garbledNotified = false;
  private onChangePositionHandlers: ChangePositionHandler[] = [];
  private onUpdateRecordTreeHandlers: UpdateTreeHandler[] = [];
  private onUpdateCustomDataHandlers: UpdateCustomDataHandler[] = [];
  private onPaste?: (data: string) => void;
  private _pendingPasteData?: string;
  private _pasteMode: "standard" | "mergeIntoRoot" | "mergeIntoCurrent" = "standard";

  constructor() {
    const refs = reactive(this);
    this._reactive = refs;
    // Keep the initial startup lock separate from the creation request's lock.
    watch(
      () => refs.isStartingJob,
      (starting) => {
        if (starting) useBusyState().retain();
        else useBusyState().release();
      },
      { flush: "sync" },
    );
    watch(() => refs.isHidingEngineThinking, this.onGameViewChange.bind(refs), {
      immediate: true,
      flush: "sync",
    });
    watch(
      () => useAppSettings().tabPaneType,
      () => refs.updateGameViewSettings({}),
      { flush: "sync" },
    );
    this.recordManager
      .on("changePosition", () => {
        this.onChangePositionHandlers.forEach((handler) => handler());
        saveRecordForWebApp(this.record);
        this.updateResearchPosition();
      })
      .on("updateTree", () => {
        this.onUpdateRecordTreeHandlers.forEach((handler) => handler());
        saveRecordForWebApp(this.record);
        clearURLParams();
      })
      .on("updateComment", () => {
        saveRecordForWebApp(this.record);
      })
      .on("updateBookmark", () => {
        saveRecordForWebApp(this.record);
      })
      .on("updateCustomData", () => {
        this.onUpdateCustomDataHandlers.forEach((handler) => handler());
        saveRecordForWebApp(this.record);
      })
      .on("backup", () => {
        return {
          returnCode: useAppSettings().returnCode,
        };
      });
    this.gameManager
      .on("gameEnd", this.onGameEnd.bind(refs))
      .on("flipBoard", this.onFlipBoard.bind(refs))
      .on("pieceBeat", () => playPieceBeat(useAppSettings().pieceVolume))
      .on("beepShort", this.onBeepShort.bind(refs))
      .on("beepUnlimited", this.onBeepUnlimited.bind(refs))
      .on("stopBeep", stopBeep)
      .on("resetMonitor", this.resetUSIMonitor.bind(refs))
      .on("error", (e) => {
        useErrorStore().add(e);
      })
      .on("status", this.onGameStatus.bind(refs));
    this.researchManager
      .on("updateSearchInfo", this.onUpdateSearchInfo.bind(refs))
      .on("error", (e) => {
        useErrorStore().add(e);
        refs.stopResearch();
      });
    this.analysisManager
      .on("finish", this.onFinish.bind(refs))
      .on("error", (e) => {
        useErrorStore().add(e);
      })
      .on("status", this.onAnalysisStatus.bind(refs));
    this.mateSearchManager
      .on("checkmate", this.onCheckmate.bind(refs))
      .on("notImplemented", this.onNotImplemented.bind(refs))
      .on("noMate", this.onNoMate.bind(refs))
      .on("timeout", this.onMateTimeout.bind(refs))
      .on("error", this.onCheckmateError.bind(refs));
    setOnStartSearchHandler(this.endUSIIteration.bind(refs));
    setOnUpdateUSIInfoHandler(this.updateUSIInfo.bind(refs));

    const bookStore = useBookStore(this.recordManager.record);
    this.addEventListener("changePosition", () => {
      bookStore.onChangePosition(this.recordManager.record);
    });
    bookStore.onShowBookSelectDialog(() => {
      this.showBookSelectDialog();
    });
  }

  addEventListener(event: "changePosition", handler: ChangePositionHandler): void;
  addEventListener(event: "updateRecordTree", handler: UpdateTreeHandler): void;
  addEventListener(event: "updateCustomData", handler: UpdateCustomDataHandler): void;
  addEventListener(event: string, handler: unknown): void {
    switch (event) {
      case "changePosition":
        this.onChangePositionHandlers.push(handler as ChangePositionHandler);
        break;
      case "updateRecordTree":
        this.onUpdateRecordTreeHandlers.push(handler as UpdateTreeHandler);
        break;
      case "updateCustomData":
        this.onUpdateCustomDataHandlers.push(handler as UpdateCustomDataHandler);
        break;
    }
  }

  removeEventListener(event: "changePosition", handler: ChangePositionHandler): void;
  removeEventListener(event: "updateRecordTree", handler: UpdateTreeHandler): void;
  removeEventListener(event: "updateCustomData", handler: UpdateCustomDataHandler): void;
  removeEventListener(event: string, handler: unknown): void {
    switch (event) {
      case "changePosition":
        this.onChangePositionHandlers = this.onChangePositionHandlers.filter((h) => h !== handler);
        break;
      case "updateRecordTree":
        this.onUpdateRecordTreeHandlers = this.onUpdateRecordTreeHandlers.filter(
          (h) => h !== handler,
        );
        break;
      case "updateCustomData":
        this.onUpdateCustomDataHandlers = this.onUpdateCustomDataHandlers.filter(
          (h) => h !== handler,
        );
        break;
    }
  }

  get reactive(): UnwrapNestedRefs<Store> {
    return this._reactive;
  }

  get record(): ImmutableRecord {
    return this.recordManager.record;
  }

  get boardPosition(): ImmutablePosition {
    return this.appState === AppState.GAME
      ? this.gameManager.displayPosition
      : this.record.position;
  }

  get boardLastMove(): Move | undefined {
    if (this.appState === AppState.GAME) return this.gameManager.displayLastMove;
    const move = this.record.current.move;
    return move instanceof Move ? move : undefined;
  }

  get recordFilePath(): string | undefined {
    return this.recordManager.recordFilePath;
  }

  get isRecordFileUnsaved(): boolean {
    return this.recordManager.unsaved;
  }

  get canReloadForUpdate(): boolean {
    return (
      this.appState === AppState.NORMAL &&
      this.researchState === ResearchState.IDLE &&
      !this.isStartingJob &&
      !this.hasRetainedGame &&
      !this.hasRetainedAnalysis &&
      !this.isAppSettingsDialogVisible &&
      !this.isAnalysisDBManagerDialogVisible &&
      !this.isJobsDialogVisible &&
      !this.pvPreview &&
      !this.kifuPreview &&
      !this.puzzleResult &&
      !this._pendingPasteData
    );
  }

  get serverKifuPath(): string | undefined {
    return this.recordManager.serverKifuPath;
  }

  get positionCounts(): ReadonlyMap<string, number> {
    return this.recordManager.positionCounts;
  }

  changeNode(node: ImmutableNode): void {
    if (this.appState === AppState.ANALYSIS) return;
    this.recordManager.changeNode(node);
  }

  get duplicatePositions(): ImmutableNode[] {
    const sfen = this.record.position.sfen;
    const result: ImmutableNode[] = [];
    this.record.forEach((node) => {
      if (node.sfen === sfen && node !== this.record.current) {
        result.push(node);
      }
    });
    return result;
  }

  get duplicatePositionsSFEN(): string {
    return this._duplicatePositionsSFEN;
  }

  get visionEditSession(): VisionEditSession | null {
    return this._visionEditSession;
  }

  get inCommentPVs(): Move[][] {
    return this.recordManager.inCommentPVs;
  }

  updateStandardRecordMetadata(update: { key: RecordMetadataKey; value: string }): void {
    this.recordManager.updateStandardMetadata(update);
  }

  appendSearchComment(
    type: SearchInfoSenderType,
    searchInfo: SearchInfoParam,
    behavior: CommentBehavior,
    options?: {
      header?: string;
      engineName?: string;
    },
  ): void {
    const appSettings = useAppSettings();
    this.recordManager.appendSearchComment(
      type,
      appSettings.searchCommentFormat,
      searchInfo,
      behavior,
      options,
    );
  }

  appendMovesSilently(moves: Move[], opt?: DoMoveOption): number {
    return this.recordManager.appendMovesSilently(moves, opt);
  }

  get appState(): AppState {
    return this._appState;
  }

  get puzzle(): Puzzle | null {
    return this._puzzle;
  }

  get puzzleResult(): PuzzleResult | null {
    return this._puzzleResult;
  }

  get researchState(): ResearchState {
    return this._researchState;
  }

  get pvPreview(): PVPreview | undefined {
    return this._pvPreview;
  }

  showPVPreviewDialog(pvPreview: PVPreview): void {
    this._pvPreview = pvPreview;
  }

  setOnPasteHandler(handler?: (data: string) => void): void {
    this.onPaste = handler;
  }

  closePVPreviewDialog(): void {
    this._pvPreview = undefined;
  }

  get kifuPreview(): KifuPreviewRequest | undefined {
    return this._kifuPreview;
  }

  showKifuPreviewDialog(request: KifuPreviewRequest): void {
    if (this.appState === AppState.NORMAL || this.appState === AppState.SERVER_KIFU_DIALOG) {
      this._kifuPreview = request;
    }
  }

  closeKifuPreviewDialog(): void {
    this._kifuPreview = undefined;
  }

  moveKifuPreview(offset: -1 | 1): void {
    const preview = this._kifuPreview;
    if (!preview?.targets) return;

    const targetIndex = (preview.targetIndex ?? 0) + offset;
    const target = preview.targets[targetIndex];
    if (!target) return;

    this._kifuPreview = {
      ...preview,
      ...target,
      targetIndex,
    };
  }

  async openKifuPreviewRecord(): Promise<void> {
    const preview = this._kifuPreview;
    if (!preview) return;

    const opened = await this.openRecord("server://" + preview.path, {
      ply: preview.matchedPly,
      sfen: preview.matchedSfen,
    });
    if (opened) {
      this.closeKifuPreviewDialog();
      this.closeModalDialog();
    }
  }

  showPasteDialog(mode: "standard" | "mergeIntoRoot" | "mergeIntoCurrent" = "standard"): void {
    if (this.appState !== AppState.NORMAL && this.appState !== AppState.SERVER_KIFU_DIALOG) {
      return;
    }
    const prevAppState = this.appState;
    const appSettings = useAppSettings();
    if (appSettings.showPasteDialog) {
      this._lastAppState = prevAppState;
      this._pasteMode = mode;
      this._appState = AppState.PASTE_DIALOG;
      return;
    }
    navigator.clipboard
      .readText()
      .then((text) => {
        if (this.appState !== prevAppState) {
          return;
        }
        if (text) {
          this.pasteRecord(text, mode);
        } else {
          // Open the dialog if the clipboard is empty.
          this._lastAppState = prevAppState;
          this._pasteMode = mode;
          this._appState = AppState.PASTE_DIALOG;
        }
      })
      .catch(() => {
        if (this.appState !== prevAppState) {
          return;
        }
        // For example, if the user has not given permission.
        this._lastAppState = prevAppState;
        this._pasteMode = mode;
        this._appState = AppState.PASTE_DIALOG;
      });
  }

  showGameDialog(): void {
    if (this.appState === AppState.NORMAL) {
      if (this.hasRetainedGame || this.hasGameRecoveryCandidate)
        void this.restoreGame({ notifyUnavailable: true });
      else this._appState = AppState.GAME_DIALOG;
    }
  }

  showAnalysisDialog(): void {
    if (this.appState === AppState.NORMAL) {
      if (this.hasRetainedAnalysis) void this.restoreAnalysis();
      else {
        this.analysisSource = undefined;
        this._appState = AppState.ANALYSIS_DIALOG;
      }
    }
  }

  showBatchAnalysisDialog(source: BatchAnalysisSource): void {
    if (
      (this.appState === AppState.NORMAL || this.appState === AppState.SERVER_KIFU_DIALOG) &&
      !useBusyState().isBusy
    ) {
      this.analysisSource = structuredClone(source);
      this._appState = AppState.ANALYSIS_DIALOG;
    }
  }

  showMateSearchDialog(): void {
    if (this.appState === AppState.NORMAL) {
      this._appState = AppState.MATE_SEARCH_DIALOG;
    }
  }

  showRecordFileHistoryDialog(): void {
    if (this.appState === AppState.NORMAL) {
      this._appState = AppState.RECORD_FILE_HISTORY_DIALOG;
    }
  }

  showExportBoardImageDialog() {
    if (this.appState === AppState.NORMAL) {
      this._appState = AppState.EXPORT_POSITION_IMAGE_DIALOG;
    }
  }

  showLoadRemoteFileDialog(): void {
    if (this.appState === AppState.NORMAL || this.appState === AppState.GAME) {
      this._lastAppState = this.appState;
      this._appState = AppState.LOAD_REMOTE_FILE_DIALOG;
    }
  }

  showShareDialog(): void {
    if (this.appState === AppState.NORMAL) {
      this._appState = AppState.SHARE_DIALOG;
    }
  }

  showAddBookMovesDialog(): void {
    if (this.appState === AppState.NORMAL) {
      this._appState = AppState.ADD_BOOK_MOVES_DIALOG;
    }
  }

  showServerKifuDialog(): void {
    if (this.appState === AppState.NORMAL || this.appState === AppState.GAME) {
      this._lastAppState = this.appState;
      this._appState = AppState.SERVER_KIFU_DIALOG;
    }
  }

  showServerFileManagementDialog(): void {
    if (this.appState === AppState.NORMAL) {
      this._appState = AppState.SERVER_FILE_MANAGEMENT_DIALOG;
    }
  }

  applyServerKifuRename(oldPath: string, newPath: string): void {
    this.recordManager.followServerKifuRename(oldPath, newPath);
  }

  applyServerKifuDeletion(path: string): void {
    this.recordManager.handleServerKifuDeleted(path);
  }

  showDuplicatePositionsDialog(sfen: string): void {
    if (this.appState === AppState.NORMAL) {
      this._duplicatePositionsSFEN = sfen;
      this._appState = AppState.DUPLICATE_POSITIONS_DIALOG;
    }
  }

  showSearchDuplicatePositionsDialog(): void {
    if (this.appState === AppState.NORMAL) {
      this._appState = AppState.SEARCH_DUPLICATE_POSITIONS_DIALOG;
    }
  }

  showVisionScanDialog(): void {
    if (this.appState === AppState.NORMAL) {
      this._visionEditSession = null;
      this._lastAppState = this.appState;
      this._appState = AppState.VISION_SCAN_DIALOG;
    }
  }

  showVisionPositionEditDialog(session: VisionEditSession): void {
    if (this.appState === AppState.VISION_SCAN_DIALOG) {
      this._visionEditSession = markRaw(session);
      this._appState = AppState.VISION_POSITION_EDIT_DIALOG;
    }
  }

  importVisionSFEN(sfen: string): void {
    if (
      this.appState !== AppState.VISION_SCAN_DIALOG &&
      this.appState !== AppState.VISION_POSITION_EDIT_DIALOG
    ) {
      return;
    }
    if (!this.recordManager.resetBySFEN(sfen)) {
      useErrorStore().add(new Error(t.failedToParseSFEN));
      return;
    }
    this._visionEditSession = null;
    this._appState = AppState.NORMAL;
    this._lastAppState = AppState.NORMAL;
  }

  showBookSelectDialog(): void {
    if (this.appState === AppState.NORMAL || this.appState === AppState.GAME) {
      this._lastAppState = this.appState;
      this._appState = AppState.BOOK_SELECT_DIALOG;
    }
  }

  get isAppSettingsDialogVisible(): boolean {
    return this._isAppSettingsDialogVisible;
  }

  get isAnalysisDBManagerDialogVisible(): boolean {
    return this._isAnalysisDBManagerDialogVisible;
  }

  get isServerSideKifuEnabled(): boolean {
    return this._isServerSideKifuEnabled;
  }

  updateServerSideKifuEnabled(enabled: boolean): void {
    this._isServerSideKifuEnabled = enabled;
  }

  showAppSettingsDialog(): void {
    this._isAppSettingsDialogVisible = true;
  }

  closeAppSettingsDialog(): void {
    this._isAppSettingsDialogVisible = false;
  }
  showElapsedTimeChartDialog(): void {
    if (this.appState === AppState.NORMAL) {
      this._appState = AppState.ELAPSED_TIME_CHART_DIALOG;
    }
  }

  showAnalysisDBManagerDialog(): void {
    this._isAnalysisDBManagerDialogVisible = true;
  }

  closeAnalysisDBManagerDialog(): void {
    this._isAnalysisDBManagerDialogVisible = false;
  }

  destroyModalDialog(): void {
    if (
      this.appState === AppState.PASTE_DIALOG ||
      this.appState === AppState.GAME_DIALOG ||
      this.appState === AppState.ANALYSIS_DIALOG ||
      this.appState === AppState.MATE_SEARCH_DIALOG ||
      this.appState === AppState.EXPORT_POSITION_IMAGE_DIALOG ||
      this.appState === AppState.RECORD_FILE_HISTORY_DIALOG ||
      this.appState === AppState.LOAD_REMOTE_FILE_DIALOG ||
      this.appState === AppState.SHARE_DIALOG ||
      this.appState === AppState.ADD_BOOK_MOVES_DIALOG ||
      this.appState === AppState.SERVER_KIFU_DIALOG ||
      this.appState === AppState.SERVER_FILE_MANAGEMENT_DIALOG ||
      this.appState === AppState.BOOK_SELECT_DIALOG ||
      this.appState === AppState.DUPLICATE_POSITIONS_DIALOG ||
      this.appState === AppState.SEARCH_DUPLICATE_POSITIONS_DIALOG ||
      this.appState === AppState.VISION_SCAN_DIALOG ||
      this.appState === AppState.VISION_POSITION_EDIT_DIALOG ||
      this.appState === AppState.ELAPSED_TIME_CHART_DIALOG
    ) {
      if (this.appState === AppState.VISION_POSITION_EDIT_DIALOG) {
        this._visionEditSession = null;
      }
      const nextState = this._lastAppState;
      this._appState = nextState;
      this._lastAppState = AppState.NORMAL;
    }
  }

  closeModalDialog(): void {
    if (!useBusyState().isBusy) {
      this.destroyModalDialog();
    }
  }

  get usiMonitors(): USIPlayerMonitor[] {
    return this.usiMonitor.sessions;
  }

  get candidates(): Move[] {
    const appSettings = useAppSettings();
    const maxScoreDiff = appSettings.arrowScoreDiffRange;
    const sfen = this.boardPosition.sfen;
    const candidates: Move[] = [];
    const usiSet = new Set<string>();
    for (const session of this.usiMonitor.sessions) {
      if (session.ponderMove) {
        continue;
      }
      let entryCount = 0;
      let maxScore = -Infinity;
      for (const info of session.latestInfo) {
        if (entryCount >= appSettings.maxArrowsPerEngine) {
          break;
        }
        if (info.multiPV && info.multiPV > appSettings.maxArrowsPerEngine) {
          break;
        }
        if (!hasUSIPVMoves(info.pv)) {
          continue;
        }
        const score =
          info.score !== undefined
            ? info.score
            : info.scoreMate
              ? info.scoreMate > 0
                ? 1e8 - info.scoreMate
                : -1e8 - info.scoreMate
              : undefined;
        if (score !== undefined) {
          if (score < maxScore - maxScoreDiff) {
            continue;
          } else if (score > maxScore) {
            maxScore = score;
          }
        }
        const usi = info.pv[0];
        if (usiSet.has(usi)) {
          continue;
        }
        if (info.position !== sfen) {
          continue;
        }
        const pos = Position.newBySFEN(info.position);
        if (!pos) {
          continue;
        }
        const move = pos.createMoveByUSI(usi);
        if (!move || !pos.doMove(move)) {
          continue;
        }
        candidates.push(move);
        usiSet.add(usi);
        entryCount++;
      }
    }
    return candidates;
  }

  isPausedResearchEngine(sessionID: number): boolean {
    return this.researchManager.isPaused(sessionID);
  }

  pauseResearchEngine(sessionID: number): void {
    this.researchManager.pause(sessionID);
  }

  unpauseResearchEngine(sessionID: number): void {
    this.researchManager.unpause(sessionID);
  }

  getResearchMultiPV(sessionID: number): number | undefined {
    return this.researchManager.getMultiPV(sessionID);
  }

  setResearchMultiPV(sessionID: number, multiPV: number): void {
    this.researchManager.setMultiPV(sessionID, multiPV);
  }

  endUSIIteration(sessionID: number): void {
    this.usiMonitor.endIteration(sessionID);
  }

  clearUSISession(sessionID: number): void {
    this.usiMonitor.clearSession(sessionID);
  }

  private resetUSIMonitor(sessionID: number): void {
    this.usiMonitor.removeSession(sessionID);
  }

  updateUSIInfo(
    sessionID: number,
    position: ImmutablePosition,
    name: string,
    info: USIInfoCommand,
    ponderMove?: Move,
  ): void {
    const appSettings = useAppSettings();
    this.usiMonitor.update(
      sessionID,
      position,
      name,
      info,
      appSettings.maxPVTextLength,
      ponderMove,
    );
  }

  get blackTime(): number {
    return this.blackClock.time;
  }

  get blackByoyomi(): number {
    return this.blackClock.byoyomi;
  }

  get whiteTime(): number {
    return this.whiteClock.time;
  }

  get whiteByoyomi(): number {
    return this.whiteClock.byoyomi;
  }

  startGame(settings: GameSettings, background = false): void {
    if (useBusyState().isBusy) {
      return;
    }
    if (this.appState !== AppState.NORMAL && this.appState !== AppState.GAME_DIALOG) {
      return;
    }
    useBusyState().retain();
    api
      .saveGameSettings(settings)
      .then(() => this.gameManager.start(settings, background))
      .then(() => {
        if (background) {
          this._appState = AppState.NORMAL;
          useToastStore().success(t.gameStartedInBackground);
        } else if (!this.gameManager.status || this.gameManager.isActive)
          this._appState = AppState.GAME;
      })
      .catch((e) => {
        useErrorStore().add(e);
      })
      .finally(() => {
        useBusyState().release();
      });
  }

  get gameSettings(): GameSettings {
    return this.gameManager.settings;
  }

  get gameViewSettings(): GameViewSettings | undefined {
    return this.gameView.settings;
  }

  get isHidingEngineThinking(): boolean {
    return (
      useAppSettings().hideEngineThinkingInHumanGames &&
      // Initial creation snapshots precede resource checks and player initialization.
      ((this.gameManager.isHumanVsEngine && (this.gameManager.status?.gameNumber ?? 0) > 0) ||
        this.gameViewRecoveryPending)
    );
  }

  private onGameViewChange(active: boolean): void {
    // The preserved layout is specific to the PC UI. Mobile keeps its own tab state.
    this.gameView.setActive(active && !isMobileWebApp(), useAppSettings().clone);
  }

  updateGameViewSettings(update: Partial<GameViewSettings>): boolean {
    return this.gameView.update(useAppSettings().clone, update);
  }

  get gameResults(): GameResults {
    return this.gameManager.results;
  }

  get supportsTakeback(): boolean {
    return this.appState === AppState.GAME && this.gameManager.supportsTakeback;
  }
  get canTakeback(): boolean {
    return this.appState === AppState.GAME && this.gameManager.canTakeback;
  }
  get isTakingBack(): boolean {
    return this.gameManager.isTakingBack;
  }
  get gameStatus(): GameSnapshot | undefined {
    return this.gameManager.status;
  }
  get isStartingJob(): boolean {
    return this.gameManager.isStarting || this.analysisManager.isStarting;
  }
  get hasRetainedGame(): boolean {
    return this.gameManager.hasRetainedSession;
  }
  get hasGameRecoveryCandidate(): boolean {
    return this.gameManager.hasRecoveryCandidate;
  }
  showJobsDialog(): void {
    this.isJobsDialogVisible = true;
  }
  closeJobsDialog(): void {
    this.isJobsDialogVisible = false;
  }
  get canAttachJob(): boolean {
    return this.appState === AppState.NORMAL && !useBusyState().isBusy;
  }
  get canDetachJob(): boolean {
    return this.analysisManager.isActive || this.gameManager.canDetach;
  }
  canDetachListedJob(job: JobSummary): boolean {
    if (!job.attachment.attached) return false;
    if (job.kind === "analysis") {
      const status = this.analysisManager.status;
      return (
        this.analysisManager.isActive &&
        status?.jobId === job.id &&
        status.serverInstanceId === job.serverInstanceId
      );
    }
    const status = this.gameManager.status;
    return (
      this.gameManager.canDetach &&
      status?.sessionId === job.id &&
      status.serverInstanceId === job.serverInstanceId
    );
  }
  detachJob(job?: JobSummary): void {
    if (job && !this.canDetachListedJob(job)) return;
    const detachable = this.canDetachJob;
    try {
      if (this.analysisManager.isActive) this.analysisManager.detach();
      else this.gameManager.detachJob();
      if (detachable) useToastStore().success(t.jobMovedToBackground);
    } catch (error) {
      useErrorStore().add(error);
    }
  }
  private confirmJob(message: string): Promise<boolean> {
    return new Promise((resolve) =>
      useConfirmationStore().show({
        message,
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      }),
    );
  }
  async attachJob(job: JobSummary): Promise<void> {
    if (!this.canAttachJob) return;
    useBusyState().retain();
    try {
      const attached =
        job.kind === "analysis"
          ? await this.analysisManager.attach(
              job,
              () => this.confirmJob(t.analysisRecover),
              () => this.confirmJob(t.jobsTakeover),
            )
          : await this.gameManager.attach(
              job,
              () => this.confirmJob(t.gameRecover),
              () => this.confirmJob(t.jobsTakeover),
            );
      if (attached) this.closeJobsDialog();
    } catch (error) {
      useErrorStore().add(error);
    } finally {
      useBusyState().release();
    }
  }
  prepareJobNavigation(): void {
    try {
      if (!isReloadNavigation()) {
        sessionStorage.removeItem("shogihome-job-attachment:analysis");
        sessionStorage.removeItem("shogihome-job-attachment:game");
      }
    } catch (error) {
      useErrorStore().add(error);
    }
  }
  suspendJobs(): void {
    this.analysisManager.suspend();
    this.gameManager.dispose();
    releaseJobTab("analysis");
    releaseJobTab("game");
  }
  async initializeJobs(): Promise<void> {
    try {
      if (isReloadNavigation()) {
        await this.restoreGame();
        await this.restoreAnalysis();
      } else await this.restoreGame();
      await Promise.all([
        this.analysisManager.reconcilePending(),
        this.gameManager.reconcilePending(),
      ]);
    } catch (error) {
      useErrorStore().add(error);
    } finally {
      if (!this.gameManager.isActive || this.gameManager.status)
        this.gameViewRecoveryPending = false;
    }
  }
  private onGameStatus(): void {
    if (!this.gameManager.isActive || this.gameManager.status) this.gameViewRecoveryPending = false;
    if (this.gameManager.isActive) this._appState = AppState.GAME;
    else if (this.appState === AppState.GAME) this._appState = AppState.NORMAL;
  }
  async restoreGame(options?: { notifyUnavailable: boolean }): Promise<void> {
    if (this.appState !== AppState.NORMAL || useBusyState().isBusy) return;
    useBusyState().retain();
    try {
      if (!this.gameManager.hasRetainedSession) {
        let cancelled = false;
        const restored = await this.gameManager.recover(async () => {
          const confirmed = await this.confirmJob(t.gameReconnect);
          cancelled = !confirmed;
          return confirmed;
        });
        if (
          !restored &&
          !cancelled &&
          this.appState === AppState.NORMAL &&
          !useErrorStore().hasError
        ) {
          if (this.hasGameRecoveryCandidate) {
            if (options?.notifyUnavailable || this.gameManager.recoveryUnreachable)
              useToastStore().warning(t.gameRecoveryUnavailable, {
                key: "game-recovery-unavailable",
              });
          } else if (options?.notifyUnavailable) this._appState = AppState.GAME_DIALOG;
        }
        return;
      }
      this.gameViewRecoveryPending = true;
      if (!(await guardJobRecovery("game"))) {
        sessionStorage.removeItem("shogihome-job-attachment:game");
        return;
      }
      await this.gameManager.resume(
        () =>
          new Promise<boolean>((resolve) => {
            useConfirmationStore().show({
              message: t.gameRecover,
              onOk: () => resolve(true),
              onCancel: () => resolve(false),
            });
          }),
      );
    } catch (error) {
      useErrorStore().add(error);
    } finally {
      if (!this.gameManager.isActive || this.gameManager.status)
        this.gameViewRecoveryPending = false;
      useBusyState().release();
    }
  }
  doGameMove(move: Move): void {
    void this.gameManager.move(move).catch((error) => useErrorStore().add(error));
  }
  async takeback(): Promise<void> {
    if (this.canTakeback) await this.gameManager.takeback();
  }

  stopGame(options?: { force: boolean }): void {
    if (options?.force) {
      this.isForceStopping = true;
    }
    switch (this.appState) {
      case AppState.GAME:
        // 連続対局の場合は確認ダイアログを表示する。
        if (this.gameManager.settings.repeat >= 2 && !options?.force) {
          this.showConfirmation({
            message: t.areYouSureWantToQuitGames,
            onOk: () => this.gameManager.stop(),
          });
        } else {
          this.gameManager.stop();
        }
        break;
    }
  }

  showGameResults(): void {
    if (this.appState !== AppState.GAME) {
      return;
    }
    const results = this.gameManager.results;
    useMessageStore().enqueue({
      text: t.gameProgress,
      attachments: getMessageAttachmentsByGameResults(results),
    });
  }

  private onGameEnd(results: GameResults, specialMoveType: SpecialMoveType): void {
    if (this.appState !== AppState.GAME) {
      return;
    }
    // Suppress the generic message if it was already explained by a force stop or failed takeback.
    if (this.isForceStopping) {
      this.isForceStopping = false; // Reset flag
      this._appState = AppState.NORMAL;
      return;
    }
    api.log(LogLevel.INFO, `game end: ${JSON.stringify(results)}`);
    if (results && results.total >= 2) {
      useMessageStore().enqueue({
        text: t.allGamesCompleted,
        attachments: getMessageAttachmentsByGameResults(results),
      });
    } else if (specialMoveType && this.gameManager.status?.error !== "takeback") {
      useMessageStore().enqueue({
        text: `${t.gameEnded}（${formatSpecialMove(specialMoveType)})`,
      });
    }
    this._appState = AppState.NORMAL;
  }

  resign(): void {
    if (this.appState === AppState.GAME && this.isMovableByUser) {
      const interaction = this.gameManager.interactionId;
      this.showConfirmation({
        message: t.areYouSureWantToResign,
        onOk: () => {
          if (this.isMovableByUser && interaction === this.gameManager.interactionId)
            void this.gameManager.resign().catch((error) => useErrorStore().add(error));
        },
      });
    }
  }

  declareWin(): void {
    if (this.appState !== AppState.GAME || !this.isMovableByUser) return;
    const interaction = this.gameManager.interactionId;
    this.showConfirmation({
      message: t.areYouSureWantToDoDeclaration,
      onOk: () => {
        if (this.isMovableByUser && interaction === this.gameManager.interactionId)
          void this.gameManager.declareWin().catch((error) => useErrorStore().add(error));
      },
    });
  }

  private onFlipBoard(flip: boolean): void {
    const appSettings = useAppSettings();
    if (appSettings.boardFlipping !== flip) {
      useAppSettings().flipBoard();
    }
  }

  private onBeepShort(): void {
    const appSettings = useAppSettings();
    if (appSettings.clockSoundTarget === ClockSoundTarget.ONLY_USER && !this.isMovableByUser) {
      return;
    }
    beepShort({
      frequency: appSettings.clockPitch,
      volume: appSettings.clockVolume,
    });
  }

  private onBeepUnlimited(): void {
    const appSettings = useAppSettings();
    if (appSettings.clockSoundTarget === ClockSoundTarget.ONLY_USER && !this.isMovableByUser) {
      return;
    }
    beepUnlimited({
      frequency: appSettings.clockPitch,
      volume: appSettings.clockVolume,
    });
  }

  async startPuzzle(excludedSFEN?: string): Promise<void> {
    if (useBusyState().isBusy) {
      return;
    }

    // Background update (Stale-While-Revalidate)
    if (cachedPuzzles) {
      this.backgroundUpdatePuzzles().catch((e) => {
        api.log(LogLevel.ERROR, `Failed to update puzzles in background: ${String(e)}`);
      });
    }

    useBusyState().retain();
    try {
      if (!cachedPuzzles) {
        const data = await fetchPuzzles();
        cachedManifest = data.manifest;
        cachedPuzzles = data.puzzles;
      }

      if (!cachedPuzzles.length) {
        throw new Error(t.noPuzzlesCouldBeLoaded);
      }

      // Filter out recently solved puzzles
      const history = loadPuzzleHistory();
      const availablePuzzles = cachedPuzzles.filter((p) => !history[p.sfen]);

      const puzzleSource = availablePuzzles.length > 0 ? availablePuzzles : cachedPuzzles;
      const otherPuzzles = puzzleSource.filter((p) => p.sfen !== excludedSFEN);
      const otherCachedPuzzles = cachedPuzzles.filter((p) => p.sfen !== excludedSFEN);
      const candidates =
        otherPuzzles.length > 0
          ? otherPuzzles
          : otherCachedPuzzles.length > 0
            ? otherCachedPuzzles
            : puzzleSource;
      const puzzle = candidates[Math.floor(Math.random() * candidates.length)];

      this._puzzle = puzzle;
      this._puzzleResult = null;
      this.recordManager.resetBySFEN(puzzle.sfen);
      this._appState = AppState.PUZZLE;

      // Determine turn from SFEN
      const turn = puzzle.sfen.split(" ")[1] === "b" ? Color.BLACK : Color.WHITE;
      const turnText = turn === Color.BLACK ? t.sente : t.gote;
      if (puzzle.type === "evaluation") {
        useMessageStore().enqueue({ text: t.evaluationPuzzle });
      } else {
        useMessageStore().enqueue({ text: t.findBestMoveFor(turnText) });
      }

      // Flip board if necessary
      const appSettings = useAppSettings();
      const isBlackTurn = turn === Color.BLACK;
      if (
        (isBlackTurn && appSettings.boardFlipping) ||
        (!isBlackTurn && !appSettings.boardFlipping)
      ) {
        appSettings.flipBoard();
      }
    } catch (e) {
      useErrorStore().add(e);
    } finally {
      useBusyState().release();
    }
  }

  private async backgroundUpdatePuzzles(): Promise<void> {
    if (isUpdatingPuzzles) {
      return;
    }
    isUpdatingPuzzles = true;
    try {
      const response = await fetch("/puzzles-manifest.json");
      if (!response.ok) {
        return;
      }
      const manifest: { file: string; count: number }[] = await response.json();
      if (JSON.stringify(manifest) !== JSON.stringify(cachedManifest)) {
        const data = await fetchPuzzles(manifest);
        cachedManifest = data.manifest;
        cachedPuzzles = data.puzzles;
      }
    } finally {
      isUpdatingPuzzles = false;
    }
  }

  answerPuzzle(move: Move): void {
    if (this.appState !== AppState.PUZZLE || !this._puzzle) {
      return;
    }
    const correctMove = this.record.position.createMoveByUSI(this._puzzle.correct_move);

    if (correctMove && move.usi === correctMove.usi) {
      // Correct
      let message = t.correct;
      if (this._puzzle.win_rate_best !== undefined) {
        message += t.winRate(this._puzzle.win_rate_best);
      }
      if (this._puzzle.info) {
        message += `\n${this._puzzle.info}`;
      }
      this._puzzleResult = { status: "correct", text: message, sfen: this._puzzle.sfen };
      this.recordManager.appendMove({ move });

      // Save to history
      const history = loadPuzzleHistory();
      history[this._puzzle.sfen] = Date.now();
      savePuzzleHistory(history);

      this._appState = AppState.NORMAL;
      this._puzzle = null;
    } else {
      // Incorrect
      this._puzzleResult = {
        status: "incorrect",
        text: t.incorrectMovePleaseTryAgain,
        sfen: this._puzzle.sfen,
      };
      // The user's move is not appended, so the board remains in the puzzle state.
    }
  }

  answerEvaluation(userIndex: number): void {
    if (this.appState !== AppState.PUZZLE || !this._puzzle || this._puzzle.type !== "evaluation") {
      return;
    }

    const engineEval = this._puzzle.engine_eval || 0;
    const turn = this.record.position.color;
    // engine_eval represents the win rate for the turn player.
    const myEval = engineEval;

    let correctIndex = EvaluationArea.DISADVANTAGE_BIG;
    if (myEval >= 0.7) {
      correctIndex = EvaluationArea.ADVANTAGE_BIG;
    } else if (myEval >= 0.56) {
      correctIndex = EvaluationArea.ADVANTAGE;
    } else if (myEval >= 0.45) {
      correctIndex = EvaluationArea.EVEN;
    } else if (myEval >= 0.31) {
      correctIndex = EvaluationArea.DISADVANTAGE;
    }

    const diff = Math.abs(userIndex - correctIndex);
    const messages = [diff === 0 ? t.correct : diff === 1 ? t.almostCorrect : t.incorrect];
    messages.push(t.winRate(Math.round(myEval * 100)));

    // Show the correct move without playing it
    const correctMove = this.record.position.createMoveByUSI(this._puzzle.correct_move);
    if (correctMove) {
      const moveText = (turn === Color.BLACK ? "▲" : "△") + formatKIFMove(correctMove);
      messages.push(`${t.referenceBestMove}: ${moveText}`);
    }

    if (this._puzzle.info) {
      messages.push(this._puzzle.info);
    }
    this._puzzleResult = {
      status: "evaluation",
      text: messages.join("\n"),
      sfen: this._puzzle.sfen,
    };

    // Save to history if correct
    if (diff === 0) {
      const history = loadPuzzleHistory();
      history[this._puzzle.sfen] = Date.now();
      savePuzzleHistory(history);
    }

    this._appState = AppState.NORMAL;
    this._puzzle = null;
  }

  revealPuzzleAnswer(): void {
    if (
      this._puzzleResult?.status !== "incorrect" ||
      this.appState !== AppState.PUZZLE ||
      !this._puzzle ||
      this._puzzle.sfen !== this._puzzleResult.sfen
    ) {
      return;
    }
    const correctMove = this.record.position.createMoveByUSI(this._puzzle.correct_move);
    const moveText = correctMove
      ? (this.record.position.color === Color.BLACK ? "▲" : "△") + formatKIFMove(correctMove)
      : this._puzzle.correct_move;
    this._puzzleResult = {
      ...this._puzzleResult,
      status: "revealed",
      text: `${t.correctAnswer}: ${moveText}`,
    };
    this._appState = AppState.NORMAL;
    this._puzzle = null;
  }

  closePuzzleResult(): void {
    this._puzzleResult = null;
  }

  nextPuzzle(): void {
    if (!this._puzzleResult || this._puzzleResult.status === "incorrect" || useBusyState().isBusy) {
      return;
    }
    const previousSFEN = this._puzzleResult.sfen;
    void this.startPuzzle(previousSFEN);
  }

  doMove(move: Move): void {
    if (this.appState === AppState.PUZZLE) {
      if (this._puzzle?.type === "evaluation") {
        return;
      }
      this.answerPuzzle(move);
      return;
    }
    if (this.appState !== AppState.NORMAL) {
      return;
    }
    if (!this.recordManager.appendMove({ move })) {
      return;
    }
    const appSettings = useAppSettings();
    playPieceBeat(appSettings.pieceVolume);
  }

  private onFinish(status?: AnalysisJobStatus): void {
    if (this.appState === AppState.ANALYSIS || status) {
      if (status?.batch)
        useMessageStore().enqueue({
          text: `${t.batchAnalysis}\n${t.batchAnalysisSummary(status.batch.successTotal, status.batch.failedTotal, status.batch.skippedTotal)}`,
        });
      else if (!status || status.state === "completed")
        useMessageStore().enqueue({ text: t.recordAnalysisCompleted });
      this._appState = AppState.NORMAL;
    }
  }

  get engineStartupState(): "starting" | "cancelling" | undefined {
    if (!this.engineStartup) return;
    return this.cancellingEngineStartup ? "cancelling" : "starting";
  }

  cancelEngineStartup(): void {
    if (!this.engineStartup || this.cancellingEngineStartup) return;
    this.cancellingEngineStartup = true;
    this.engineStartup.abort();
  }

  private async startInteractiveEngine(
    saveSettings: () => Promise<void>,
    start: (signal: AbortSignal) => Promise<void>,
    onStarted: () => void,
    onError: (error: unknown) => void,
  ): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    this.engineStartup = controller;
    const busy = useBusyState();
    busy.retain();
    try {
      await saveSettings();
      signal.throwIfAborted();
      await start(signal);
      if (!signal.aborted) onStarted();
    } catch (error) {
      if (!signal.aborted) onError(error);
    } finally {
      this.engineStartup = undefined;
      this.cancellingEngineStartup = false;
      busy.release();
    }
  }

  showResearchDialog(): void {
    if (this._researchState === ResearchState.IDLE) {
      this._researchState = ResearchState.STARTUP_DIALOG;
    }
  }

  closeResearchDialog(): void {
    if (this._researchState === ResearchState.STARTUP_DIALOG) {
      this._researchState = ResearchState.IDLE;
    }
  }

  startResearch(researchSettings: ResearchSettings): void {
    if (
      (this._researchState !== ResearchState.STARTUP_DIALOG &&
        this._researchState !== ResearchState.IDLE) ||
      useBusyState().isBusy
    ) {
      return;
    }
    if (!researchSettings.usi) {
      useErrorStore().add(new Error("エンジンが設定されていません。"));
      return;
    }
    void this.startInteractiveEngine(
      () => api.saveResearchSettings(researchSettings),
      (signal) => this.researchManager.launch(researchSettings, signal),
      () => {
        this._researchState = ResearchState.RUNNING;
        this.updateResearchPosition();
        const appSettings = useAppSettings();
        if (
          appSettings.tab !== Tab.SEARCH &&
          appSettings.tab !== Tab.PV &&
          appSettings.tab !== Tab.CHART &&
          appSettings.tab !== Tab.PERCENTAGE_CHART &&
          appSettings.tab !== Tab.MONITOR
        ) {
          useAppSettings().updateAppSettings({ tab: Tab.PV });
        }
      },
      (e) => {
        useErrorStore().add("検討の初期化中にエラーが出ました: " + e);
      },
    );
  }

  stopResearch(): void {
    if (
      this._researchState !== ResearchState.RUNNING &&
      this._researchState !== ResearchState.PAUSED
    ) {
      return;
    }
    this._researchState = ResearchState.STOPPING;
    this.researchManager
      .close()
      .catch((e) => {
        useErrorStore().add(e);
      })
      .finally(() => {
        if (this._researchState === ResearchState.STOPPING) {
          this._researchState = ResearchState.IDLE;
        }
      });
  }

  pauseResearch(): void {
    if (this._researchState === ResearchState.RUNNING) {
      this.researchManager.pause();
      this._researchState = ResearchState.PAUSED;
    }
  }

  resumeResearch(): void {
    if (this._researchState === ResearchState.PAUSED) {
      this.researchManager.unpause();
      this._researchState = ResearchState.RUNNING;
    }
  }

  isResearchEngineSessionID(sessionID: number): boolean {
    return this.researchManager.isSessionExists(sessionID);
  }

  private onUpdateSearchInfo(type: SearchInfoSenderType, info: SearchInfo): void {
    if (this.gameManager.isActive) this.gameManager.annotate(type, info);
    else this.recordManager.updateSearchInfo(type, info);
  }

  startAnalysis(analysisSettings: AnalysisSettings, background = false): void {
    if (this.appState !== AppState.ANALYSIS_DIALOG || useBusyState().isBusy) {
      return;
    }
    useBusyState().retain();
    api
      .saveAnalysisSettings(analysisSettings)
      .then(() => this.analysisManager.start(analysisSettings, background))
      .then(() => {
        this._appState = background ? AppState.NORMAL : AppState.ANALYSIS;
        if (background) useToastStore().success(t.analysisStartedInBackground);
      })
      .catch((e) => {
        useErrorStore().add(e);
      })
      .finally(() => {
        useBusyState().release();
      });
  }

  async startBatchAnalysis(
    settings: BatchAnalysisSettings,
    analysisSettings: AnalysisSettings,
    plan: BatchAnalysisPlan,
    background = false,
  ): Promise<void> {
    if (this.appState !== AppState.ANALYSIS_DIALOG || useBusyState().isBusy) return;
    if (!background && this.recordManager.unsaved && !(await this.confirmJob(t.analysisRecover)))
      return;
    if (this.appState !== AppState.ANALYSIS_DIALOG || useBusyState().isBusy) return;
    useBusyState().retain();
    try {
      saveBatchAnalysisSettings(settings);
      await api.saveAnalysisSettings(analysisSettings);
      await this.analysisManager.startBatch(
        analysisSettings,
        plan,
        settings.skipAnalyzed,
        background,
        settings.parallelism,
      );
      this._appState = background ? AppState.NORMAL : AppState.ANALYSIS;
      if (background) useToastStore().success(t.analysisStartedInBackground);
    } catch (error) {
      useErrorStore().add(error);
    } finally {
      useBusyState().release();
    }
  }

  async openBatchAnalysisFile(path: string): Promise<boolean> {
    return this.openJobRecordFile(path, "analysis");
  }
  async openJobRecordFile(path: string, kind: "analysis" | "game"): Promise<boolean> {
    if (!this.canAttachJob) return false;
    if (
      this.recordManager.unsaved &&
      !(await this.confirmJob(kind === "game" ? t.gameRecover : t.analysisRecover))
    )
      return false;
    if (!this.canAttachJob) return false;
    useBusyState().retain();
    try {
      const record = this.recordManager.record;
      const content = getRecordDocumentContent(record, false);
      const uri = "server://" + path;
      const data = await api.openRecord(uri);
      if (
        record !== this.recordManager.record ||
        content !== getRecordDocumentContent(this.recordManager.record, false)
      )
        throw new Error(t.analysisJobInvalid);
      await this.recordManager.openSavedRecord(
        data,
        uri,
        { autoDetect: useAppSettings().textDecodingRule === TextDecodingRule.AUTO_DETECT },
        () => this.appState === AppState.NORMAL,
      );
      if (this.appState !== AppState.NORMAL) return false;
      this.closeJobsDialog();
      return true;
    } catch (error) {
      useErrorStore().add(error);
      return false;
    } finally {
      useBusyState().release();
    }
  }
  stopAnalysis(): void {
    if (this.appState !== AppState.ANALYSIS) {
      return;
    }
    this.analysisManager.close();
  }

  get isAnalysisCancelling(): boolean {
    return this.analysisManager.isCancelling;
  }
  get hasRetainedAnalysis(): boolean {
    return this.analysisManager.hasRetainedJob;
  }

  private onAnalysisStatus(status: AnalysisJobStatus | null): void {
    if (status || this.analysisManager.isActive) this._appState = AppState.ANALYSIS;
    else if (this.appState === AppState.ANALYSIS) this._appState = AppState.NORMAL;
  }

  async restoreAnalysis(): Promise<void> {
    if (this.appState !== AppState.NORMAL || useBusyState().isBusy) return;
    useBusyState().retain();
    try {
      if (!(await guardJobRecovery("analysis"))) {
        sessionStorage.removeItem("shogihome-job-attachment:analysis");
        return;
      }
      await this.analysisManager.resume(
        () =>
          new Promise<boolean>((resolve) => {
            useConfirmationStore().show({
              message: t.analysisRecover,
              onOk: () => resolve(true),
              onCancel: () => resolve(false),
            });
          }),
      );
    } catch (error) {
      useErrorStore().add(error);
    } finally {
      useBusyState().release();
    }
  }

  startMateSearch(mateSearchSettings: MateSearchSettings): void {
    if (this.appState !== AppState.MATE_SEARCH_DIALOG || useBusyState().isBusy) {
      return;
    }
    if (!mateSearchSettings.usi) {
      useErrorStore().add(new Error(t.engineNotSelected));
      return;
    }
    void this.startInteractiveEngine(
      () => api.saveMateSearchSettings(mateSearchSettings),
      (signal) =>
        this.mateSearchManager.start(mateSearchSettings, this.recordManager.record, signal),
      () => {
        this._appState = AppState.MATE_SEARCH;
        const appSettings = useAppSettings();
        if (appSettings.tab !== Tab.SEARCH && appSettings.tab !== Tab.PV) {
          useAppSettings().updateAppSettings({ tab: Tab.SEARCH });
        }
      },
      (e) => {
        useErrorStore().add(e);
      },
    );
  }

  stopMateSearch(): void {
    if (this.appState !== AppState.MATE_SEARCH) {
      return;
    }
    this.mateSearchManager.close();
    this._appState = AppState.NORMAL;
  }

  private onCheckmate(moves: Move[]): void {
    if (this.appState !== AppState.MATE_SEARCH) {
      return;
    }
    this._appState = AppState.NORMAL;
    const position = this.recordManager.record.position;
    this.showConfirmation({
      message: t.mateInNPlyDoYouWantToDisplay(moves.length),
      onOk: () => {
        this.showPVPreviewDialog({
          position,
          mate: moves.length,
          pv: moves,
        });
      },
    });
  }

  private onNotImplemented(): void {
    if (this.appState !== AppState.MATE_SEARCH) {
      return;
    }
    useErrorStore().add(new Error(t.thisEngineNotSupportsMateSearch));
    this._appState = AppState.NORMAL;
  }

  private onNoMate(): void {
    if (this.appState !== AppState.MATE_SEARCH) {
      return;
    }
    useMessageStore().enqueue({ text: t.noMateFound });
    this._appState = AppState.NORMAL;
  }

  private onMateTimeout(): void {
    if (this.appState !== AppState.MATE_SEARCH) return;
    useMessageStore().enqueue({ text: t.mateSearchTimedOut });
    this._appState = AppState.NORMAL;
  }

  private onCheckmateError(e: unknown): void {
    if (this.appState !== AppState.MATE_SEARCH) {
      return;
    }
    useErrorStore().add(e);
    this._appState = AppState.NORMAL;
  }

  private updateResearchPosition(): void {
    this.researchManager?.updatePosition(this.recordManager.record);
  }

  resetRecord(): void {
    if (this.appState != AppState.NORMAL) {
      return;
    }
    this.showConfirmation({
      message: t.areYouSureWantToClearRecord,
      onOk: () => {
        this.recordManager.resetByInitialPositionType(InitialPositionType.STANDARD);
      },
    });
  }

  updateRecordComment(comment: string): void {
    this.recordManager.updateComment(comment);
  }

  updateRecordBookmark(bookmark: string): void {
    this.recordManager.updateBookmark(bookmark);
  }

  insertSpecialMove(specialMoveType: SpecialMoveType): void {
    if (this.appState !== AppState.NORMAL) {
      return;
    }
    this.recordManager.appendMove({ move: specialMoveType });
  }

  startPositionEditing(): void {
    if (this.appState !== AppState.NORMAL) {
      return;
    }
    this._appState = AppState.POSITION_EDITING_DIALOG;
  }

  closePositionEditingDialog(sfen?: string): void {
    if (this.appState !== AppState.POSITION_EDITING_DIALOG) {
      return;
    }
    if (!sfen) {
      this._appState = AppState.NORMAL;
      return;
    }
    const position = Position.newBySFEN(sfen);
    if (!position) {
      return;
    }
    this.showConfirmation({
      message: t.areYouSureWantToClearRecord,
      onOk: () => {
        this.recordManager.resetByPosition(position);
        this._appState = AppState.NORMAL;
      },
    });
  }

  get canNavigateRecord(): boolean {
    return (
      this.appState === AppState.NORMAL || this.appState === AppState.ELAPSED_TIME_CHART_DIALOG
    );
  }

  get canDeleteRecordMove(): boolean {
    return this.appState === AppState.NORMAL;
  }

  goForward(): void {
    if (this.canNavigateRecord) {
      this.recordManager.goForward();
    }
  }

  goBack(): void {
    if (this.canNavigateRecord) {
      this.recordManager.goBack();
    }
  }

  changePly(ply: number): void {
    if (this.canNavigateRecord) {
      this.recordManager.changePly(ply);
    }
  }

  changeBranch(index: number): void {
    if (this.appState === AppState.NORMAL) {
      this.recordManager.changeBranch(index);
    }
  }

  swapWithNextBranch(): boolean {
    return this.recordManager.swapWithNextBranch();
  }

  swapWithPreviousBranch(): boolean {
    return this.recordManager.swapWithPreviousBranch();
  }

  backToMainBranch(): void {
    if (this.appState === AppState.NORMAL) {
      this.recordManager.resetAllBranchSelection();
    }
  }

  removeCurrentMove(): void {
    if (!this.canDeleteRecordMove) {
      return;
    }
    if (this.recordManager.record.current.isLastMove) {
      this.recordManager.removeCurrentMove();
      return;
    }
    this.showConfirmation({
      message: t.areYouSureWantToDeleteFollowingMove(this.recordManager.record.current.ply),
      onOk: () => {
        this.recordManager.removeCurrentMove();
      },
    });
  }

  jumpToBookmark(bookmark: string): boolean {
    if (this.appState === AppState.NORMAL) {
      return this.recordManager.jumpToBookmark(bookmark);
    }
    return false;
  }

  private async copyTextToClipboard(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      useToastStore().success(t.copiedToClipboard);
    } catch {
      // クリップボードへのアクセスに失敗した場合 (HTTP環境など)
      // Web Share API によるテキスト共有を試みる
      if (navigator.share) {
        try {
          await navigator.share({ text });
          return;
        } catch (shareError) {
          // 共有キャンセルの場合はエラーを出さない
          if (shareError instanceof Error && shareError.name === "AbortError") {
            return;
          }
        }
      }
      useErrorStore().add("コピーに失敗しました。HTTPS環境が必要です。"); // TODO: i18n
    }
  }

  copyRecordKIF(): void {
    const appSettings = useAppSettings();
    const str = exportKIF(this.recordManager.record, {
      returnCode: appSettings.returnCode,
    });
    this.copyTextToClipboard(str);
  }

  copyRecordKI2(): void {
    const appSettings = useAppSettings();
    const str = exportKI2(this.recordManager.record, {
      returnCode: appSettings.returnCode,
    });
    this.copyTextToClipboard(str);
  }

  copyRecordCSA(): void {
    const appSettings = useAppSettings();
    const str = exportCSA(this.recordManager.record, {
      returnCode: appSettings.returnCode,
      v3: appSettings.useCSAV3 ? { milliseconds: true } : undefined,
    });
    this.copyTextToClipboard(str);
  }

  copyRecordUSIBefore(): void {
    const appSettings = useAppSettings();
    const str = this.recordManager.record.getUSI({
      startpos: appSettings.enableUSIFileStartpos,
      resign: appSettings.enableUSIFileResign,
    });
    this.copyTextToClipboard(str);
  }

  copyRecordUSIAll(): void {
    const appSettings = useAppSettings();
    const str = this.recordManager.record.getUSI({
      startpos: appSettings.enableUSIFileStartpos,
      resign: appSettings.enableUSIFileResign,
      allMoves: true,
    });
    this.copyTextToClipboard(str);
  }

  copyBoardSFEN(): void {
    const str = this.recordManager.record.sfen;
    this.copyTextToClipboard(str);
  }

  copyBoardBOD(): void {
    const str = exportBOD(this.recordManager.record);
    this.copyTextToClipboard(str);
  }

  copyRecordJKF(): void {
    const str = exportJKFString(this.recordManager.record);
    this.copyTextToClipboard(str);
  }

  copyRecordUSEN(): void {
    const [usen] = this.recordManager.record.usen;
    this.copyTextToClipboard(usen);
  }

  get pasteMode(): "standard" | "mergeIntoRoot" | "mergeIntoCurrent" {
    return this._pasteMode;
  }

  pasteRecord(
    data: string,
    mode: "standard" | "mergeIntoRoot" | "mergeIntoCurrent" = "standard",
  ): void {
    if (this.onPaste) {
      this.onPaste(data);
      return;
    }
    if (this.appState !== AppState.NORMAL) {
      this._pendingPasteData = data;
      this._pasteMode = mode;
      return;
    }
    const error = this.recordManager.importRecord(data.trim(), { mode });
    if (error) {
      useErrorStore().add(error);
      return;
    }
  }

  dequeuePendingPasteData(): string | undefined {
    const data = this._pendingPasteData;
    this._pendingPasteData = undefined;
    return data;
  }

  parseRecordData(data: string, type?: RecordFormatType): Record | Error {
    return this.recordManager.parseRecordData(data, type);
  }

  async openRecord(
    source?: string | File,
    opt?: { ply?: number; sfen?: string },
  ): Promise<boolean> {
    let path = typeof source === "string" ? source : undefined;
    if (
      (this.appState !== AppState.NORMAL &&
        this.appState !== AppState.SERVER_KIFU_DIALOG &&
        this.appState !== AppState.BOOK_SELECT_DIALOG &&
        !path?.endsWith(".db") &&
        !path?.endsWith(".bin")) ||
      useBusyState().isBusy
    ) {
      useErrorStore().add(t.pleaseEndActiveFeaturesBeforeOpenRecord);
      return false;
    }
    useBusyState().retain();
    try {
      let data: Uint8Array | undefined;
      if (!path) {
        const selected =
          typeof source === "object"
            ? await api.readLocalRecordFile(source)
            : await api.showOpenRecordDialog(getStandardRecordFileFormats());
        if (!selected) return false;
        ({ path, data } = selected);
      }
      // Check if it's a book file. Book files are allowed to open even during a game.
      if (path.endsWith(".db") || path.endsWith(".bin")) {
        await useBookStore().openBook(path);
        return true;
      } // Standard record file
      const appSettings = useAppSettings();
      const autoDetect = appSettings.textDecodingRule == TextDecodingRule.AUTO_DETECT;
      data ??= await api.openRecord(path);
      const e = this.recordManager.importRecordFromBuffer(data, path, {
        autoDetect,
      });
      if (e) {
        throw e;
      }
      if (opt?.sfen && opt.ply != null) {
        this.recordManager.changePlyBySFEN(opt.ply, opt.sfen);
      } else if (opt?.ply != null) {
        this.recordManager.changePly(opt.ply);
      }
      return true;
    } catch (e) {
      useErrorStore().add("棋譜の読み込み中にエラーが出ました: " + e); // TODO: i18n
      return false;
    } finally {
      useBusyState().release();
    }
  }

  async saveRecord(options?: {
    overwrite?: boolean;
    format?: RecordFileFormat;
    path?: string;
  }): Promise<void> {
    if (this.appState !== AppState.NORMAL || useBusyState().isBusy) {
      return;
    }
    useBusyState().retain();
    try {
      let path = options?.path;
      if (!path) {
        const recordFilePath = this.recordManager.recordFilePath;
        const serverPath = this.recordManager.serverKifuPath;
        if (options?.overwrite && (recordFilePath || serverPath)) {
          path = recordFilePath || "server://" + serverPath;
        }
      }
      if (!path) {
        const recordFilePath = this.recordManager.recordFilePath;
        const serverPath = this.recordManager.serverKifuPath;
        const appSettings = useAppSettings();
        const defaultPath =
          (!options?.format && (recordFilePath || (serverPath && "server://" + serverPath))) ||
          generateRecordFileName(this.recordManager.record, {
            template: appSettings.recordFileNameTemplate,
            extension: options?.format || appSettings.defaultRecordFileFormat,
          });
        path = await api.showSaveRecordDialog(defaultPath);
      }
      if (!path) {
        return;
      }
      if (
        !(await this.saveRecordByPath(path, {
          detectGarbled: true,
          overwriteCurrent: options?.overwrite === true,
        }))
      )
        return;
      useToastStore().success(t.recordDataWasSaved);
      const actualPath = path.startsWith("server://") ? path.substring(9) : path;
      const fileFormat = detectRecordFileFormatByPath(actualPath) as RecordFileFormat;
      const props = detectUnsupportedRecordProperties(this.recordManager.record, fileFormat);
      const items = Object.entries(props)
        .filter(([, v]) => v)
        .map(([k]) => {
          switch (k) {
            case "branch":
              return t.branches;
            case "comment":
              return t.comments;
            case "bookmark":
              return t.bookmark;
            case "time":
              return t.elapsedTime;
          }
        })
        .map((v) => ({ text: v })) as ListItem[];
      if (items.length) {
        useMessageStore().enqueue({
          text: t.followingDataNotSavedBecauseNotSupporetedBy(fileFormat),
          attachments: [{ type: "list", items }],
        });
      }
    } catch (e) {
      useErrorStore().add(e);
    } finally {
      useBusyState().release();
    }
  }

  private async saveRecordByPath(
    path: string,
    opt?: { detectGarbled: boolean; overwriteCurrent?: boolean },
  ): Promise<boolean> {
    const appSettings = useAppSettings();
    const savedRoot = this.recordManager.record.first;
    const result = this.recordManager.exportRecordAsBuffer(path, {
      returnCode: appSettings.returnCode,
      detectGarbled: opt?.detectGarbled,
      csa: { v3: appSettings.useCSAV3 },
      useUTF8ForKifAndKi2: appSettings.useUTF8ForKifAndKi2,
    });
    if (result instanceof Error) {
      throw result;
    }
    try {
      let savedPath = path;
      if (path.startsWith("server://")) {
        const relPath = path.substring(9);
        const canonicalPath = await api.saveServerKifu(
          relPath,
          result.data,
          opt?.overwriteCurrent === true && this.recordManager.serverKifuPath === relPath,
        );
        if (!canonicalPath) return false;
        savedPath = "server://" + canonicalPath;
      } else {
        await api.saveRecord(path, result.data);
      }
      // A replacement or reset has a different root.
      if (this.recordManager.record.first !== savedRoot) return false;
      this.recordManager.markAsSaved(savedPath);
      if (result.garbled && !this.garbledNotified) {
        useMessageStore().enqueue({
          text: `${t.recordSavedWithGarbledCharacters}\n${t.pleaseConsiderToUseKIFU}\n${t.youCanChangeDefaultRecordFileFormatFromAppSettings}`,
        });
        this.garbledNotified = true;
      }
      return true;
    } catch (e) {
      throw new Error(`${t.failedToSaveRecord}: ${e}`, { cause: e });
    }
  }

  restoreFromBackupV1(name: string): void {
    if (this.appState !== AppState.RECORD_FILE_HISTORY_DIALOG || useBusyState().isBusy) {
      return;
    }
    useBusyState().retain();
    api
      .loadRecordFileBackup(name)
      .then((data) => {
        const err = this.recordManager.importRecord(data, {
          type: RecordFormatType.KIF,
          markAsSaved: true,
        });
        if (err) {
          return Promise.reject(err);
        }
        this._appState = AppState.NORMAL;
      })
      .catch((e) => {
        useErrorStore().add(e);
      })
      .finally(() => {
        useBusyState().release();
      });
  }

  restoreFromBackupV2(kif: string): void {
    if (this.appState !== AppState.RECORD_FILE_HISTORY_DIALOG || useBusyState().isBusy) {
      return;
    }
    const err = this.recordManager.restoreHistoryBackup(kif);
    if (err) {
      useErrorStore().add(err);
      return;
    }
    this._appState = AppState.NORMAL;
  }

  get remoteRecordFileURL() {
    return this.recordManager.sourceURL;
  }

  loadRemoteRecordFile(url?: string) {
    useBusyState().retain();
    this.recordManager
      .importRecordFromRemoteURL(url)
      .catch((e) => useErrorStore().add(e))
      .finally(() => useBusyState().release());
  }

  showJishogiPoints(): void {
    const position = this.recordManager.record.position;
    const blackTotalPoint = countJishogiPoint(position, Color.BLACK);
    const blackPoint = countJishogiDeclarationPoint(position, Color.BLACK);
    const black24 = judgeJishogiDeclaration(
      JishogiDeclarationRule.GENERAL24,
      position,
      Color.BLACK,
    );
    const black27 = judgeJishogiDeclaration(
      JishogiDeclarationRule.GENERAL27,
      position,
      Color.BLACK,
    );
    const whiteTotalPoint = countJishogiPoint(position, Color.WHITE);
    const whitePoint = countJishogiDeclarationPoint(position, Color.WHITE);
    const white24 = judgeJishogiDeclaration(
      JishogiDeclarationRule.GENERAL24,
      position,
      Color.WHITE,
    );
    const white27 = judgeJishogiDeclaration(
      JishogiDeclarationRule.GENERAL27,
      position,
      Color.WHITE,
    );
    useMessageStore().enqueue({
      text: t.jishogiPoints,
      attachments: [
        {
          type: "list",
          items: [
            {
              text: t.sente,
              children: [
                `Points (Total): ${blackTotalPoint}`,
                `Points (Declaration): ${blackPoint}`,
                `Rule-24: ${black24.toUpperCase()}`,
                `Rule-27: ${black27.toUpperCase()}`,
              ],
            },
            {
              text: t.gote,
              children: [
                `Points (Total): ${whiteTotalPoint}`,
                `Points (Declaration): ${whitePoint}`,
                `Rule-24: ${white24.toUpperCase()}`,
                `Rule-27: ${white27.toUpperCase()}`,
              ],
            },
          ],
        },
      ],
    });
  }

  get isMovableByUser() {
    switch (this.appState) {
      case AppState.NORMAL:
      case AppState.PUZZLE:
        return true;
      case AppState.GAME:
        return this.gameManager.canMove;
    }
    return false;
  }

  private showConfirmation(confirmation: Confirmation): void {
    const lastAppState = this.appState;
    useConfirmationStore().show({
      ...confirmation,
      onOk: () => {
        if (this.appState !== lastAppState) {
          useErrorStore().add("確認ダイアログ表示中に他の操作が行われたため処理が中止されました。"); // TODO: i18n
          return;
        }
        confirmation.onOk();
      },
    });
  }
}

export function createStore(): UnwrapNestedRefs<Store> {
  return new Store().reactive;
}

let store: UnwrapNestedRefs<Store>;

export function useStore(): UnwrapNestedRefs<Store> {
  if (!store) {
    store = createStore();
  }
  return store;
}
