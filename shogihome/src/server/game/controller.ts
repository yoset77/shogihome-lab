import { Player, SearchInfo } from "@/common/game/player";
import type { PlayerSettings } from "@/common/settings/player";
import { defaultGameSettings, GameSettings, JishogiRule } from "@/common/settings/game";
import {
  Color,
  detectRecordFormat,
  formatMove,
  JishogiDeclarationResult,
  JishogiDeclarationRule,
  judgeJishogiDeclaration,
  Move,
  PieceType,
  Record,
  RecordFormatType,
  SpecialMoveType,
  Square,
} from "tsshogi";
import { CommentBehavior, SearchCommentFormat } from "@/common/settings/comment";
import { GameRecord as RecordManager, type GameRecordCheckpoint } from "@/common/game/record";
import { SearchInfoSenderType } from "@/common/record/types";
import { Clock, type ClockSnapshot } from "./clock.js";
import { ES_HUMAN } from "@/common/uri";
import { GameResult } from "@/common/game/result";
import { t } from "@/common/i18n/index";
import { TimeStates } from "@/common/game/time";
import { getTranslationTable } from "@/common/i18n/translation_table";
import { Language } from "@/common/i18n/languages";
import { newGameResults, type GameResults } from "@/common/game/results";
import { loadGamePositions } from "./files";
import type { GameCoordinator } from "./coordinator";
import type { GameError } from "@/common/game/protocol";
import {
  snapshotRecord,
  restoreRecord,
  MAX_SNAPSHOT_PLY,
  type RecordSnapshot,
} from "@/common/record/snapshot";
export { calculateGameStatistics } from "@/common/game/results";
export type { GameResults } from "@/common/game/results";

export interface PlayerBuilder {
  build(
    settings: PlayerSettings,
    onInfo?: (info: SearchInfo) => void,
    sessionKey?: string,
  ): Promise<Player>;
}
type Environment = {
  coordinator?: GameCoordinator;
  loadPositions: (path: string) => Promise<string[]>;
  commentFormat: SearchCommentFormat;
  language: Language;
};

enum GameState {
  IDLE = "idle",
  STARTING = "STARTING",
  ACTIVE = "active",
  PENDING = "pending",
  BUSY = "busy",
  TAKING_BACK = "takingBack",
  PAUSED = "paused",
}

type SaveRecordCallback = () => void | Promise<void>;
type GameNextCallback = () => void;
type GameEndCallback = (results: GameResults, specialMoveType: SpecialMoveType) => void;
type GameResultCallback = (result: GameResult | null) => void;
type FlipBoardCallback = (flip: boolean) => void;
type PieceBeatCallback = () => void;
type BeepShortCallback = () => void;
type BeepUnlimitedCallback = () => void;
type StopBeepCallback = () => void;
type ErrorCallback = (e: unknown, kind?: GameError) => void;

export class StartPositionList {
  constructor(private readonly load: (path: string) => Promise<string[]> = loadGamePositions) {}
  private usiList: string[] = [];
  private maxRepeat: number = 1;
  private index = 0;
  private repeat = 0;

  clear(): void {
    this.usiList = [];
    this.maxRepeat = 1;
    this.index = 0;
    this.repeat = 0;
  }

  async reset(params: {
    filePath: string;
    swapPlayers: boolean;
    order: "sequential" | "shuffle";
    maxGames: number;
    ply?: number;
  }): Promise<void> {
    // load SFEN file
    const usiList = await this.load(params.filePath);
    if (params.order === "shuffle") {
      for (let i = usiList.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [usiList[i], usiList[j]] = [usiList[j], usiList[i]];
      }
    }
    const maxPositions = Math.ceil(params.maxGames / (params.swapPlayers ? 2 : 1));
    if (usiList.length > maxPositions) {
      usiList.length = maxPositions;
    }

    // add "sfen " prefix to simple SFEN strings
    for (let i = 0; i < usiList.length; i++) {
      if (
        !usiList[i].startsWith("sfen ") &&
        detectRecordFormat(usiList[i]) === RecordFormatType.SFEN
      ) {
        usiList[i] = `sfen ${usiList[i]}`;
      }
    }

    // validate USI and extract position at specified ply
    if (usiList.length === 0) {
      throw new Error("No available positions in the list.");
    }
    for (let i = 0; i < usiList.length; i++) {
      const record = Record.newByUSI(usiList[i]);
      if (!(record instanceof Record)) {
        throw record;
      }
      if (params.ply !== undefined) {
        record.goto(params.ply - 1);
        usiList[i] = record.getUSI();
      }
      if (record.current.ply >= MAX_SNAPSHOT_PLY)
        throw new Error("Position list ply limit exceeded");
    }

    this.usiList = usiList;
    this.maxRepeat = params.swapPlayers ? 2 : 1;
    this.index = 0;
    this.repeat = 0;
  }

  next(): string {
    if (this.usiList.length === 0) {
      return "position startpos";
    }
    if (this.repeat < this.maxRepeat) {
      this.repeat++;
    } else {
      this.index++;
      this.repeat = 1;
      if (this.index >= this.usiList.length) {
        this.index = 0;
      }
    }
    return this.usiList[this.index];
  }
}

export class GameController {
  private turnCheckpoint?: {
    record: GameRecordCheckpoint;
    black: ClockSnapshot;
    white: ClockSnapshot;
    human: boolean;
  };
  private moveHistory: NonNullable<GameController["turnCheckpoint"]>[] = [];
  private state: GameState;
  private _settings: GameSettings;
  private startPly = 0;
  private initialSource?: RecordSnapshot;
  private repeat = 0;
  private startPositionList: StartPositionList;
  private blackPlayer?: Player;
  private whitePlayer?: Player;
  private playerBuilder!: PlayerBuilder;
  private connected = true;
  private interrupted = false;
  private playersSwapped = false;
  private onGameResult: GameResultCallback = () => {};
  private onUpdate = () => {};
  private onRecordEnd: SaveRecordCallback = () => {};
  private _results: GameResults = newGameResults("", "");
  private lastEventID: number;
  private onSaveRecord: SaveRecordCallback = () => {
    /* noop */
  };
  private onGameNext: GameNextCallback = () => {
    /* noop */
  };
  private onGameEnd: GameEndCallback = () => {
    /* noop */
  };
  private onFlipBoard: FlipBoardCallback = () => {
    /* noop */
  };
  private onPieceBeat: PieceBeatCallback = () => {
    /* noop */
  };
  private onBeepShort: BeepShortCallback = () => {
    /* noop */
  };
  private onBeepUnlimited: BeepUnlimitedCallback = () => {
    /* noop */
  };
  private onStopBeep: StopBeepCallback = () => {
    /* noop */
  };
  private onError: ErrorCallback = () => {
    /* noop */
  };

  constructor(
    private recordManager: RecordManager,
    private blackClock: Clock,
    private whiteClock: Clock,
    private environment: Environment = {
      loadPositions: loadGamePositions,
      commentFormat: SearchCommentFormat.SHOGIHOME,
      language: Language.JA,
    },
  ) {
    this.startPositionList = new StartPositionList(environment.loadPositions);
    this.state = GameState.IDLE;
    this._settings = defaultGameSettings();
    this.lastEventID = 0;
  }

  on(event: "saveRecord", handler: SaveRecordCallback): this;
  on(event: "gameNext", handler: GameNextCallback): this;
  on(event: "gameEnd", handler: GameEndCallback): this;
  on(event: "flipBoard", handler: FlipBoardCallback): this;
  on(event: "pieceBeat", handler: PieceBeatCallback): this;
  on(event: "beepShort", handler: BeepShortCallback): this;
  on(event: "beepUnlimited", handler: BeepUnlimitedCallback): this;
  on(event: "stopBeep", handler: StopBeepCallback): this;
  on(event: "error", handler: ErrorCallback): this;
  on(event: "update", handler: () => void): this;
  on(event: "recordEnd", handler: SaveRecordCallback): this;
  on(event: "gameResult", handler: GameResultCallback): this;
  on(event: string, handler: unknown): this {
    switch (event) {
      case "gameResult":
        this.onGameResult = handler as GameResultCallback;
        break;
      case "update":
        this.onUpdate = handler as () => void;
        break;
      case "recordEnd":
        this.onRecordEnd = handler as SaveRecordCallback;
        break;
      case "saveRecord":
        this.onSaveRecord = handler as SaveRecordCallback;
        break;
      case "gameNext":
        this.onGameNext = handler as GameNextCallback;
        break;
      case "gameEnd":
        this.onGameEnd = handler as GameEndCallback;
        break;
      case "flipBoard":
        this.onFlipBoard = handler as FlipBoardCallback;
        break;
      case "pieceBeat":
        this.onPieceBeat = handler as PieceBeatCallback;
        break;
      case "beepShort":
        this.onBeepShort = handler as BeepShortCallback;
        break;
      case "beepUnlimited":
        this.onBeepUnlimited = handler as BeepUnlimitedCallback;
        break;
      case "stopBeep":
        this.onStopBeep = handler as StopBeepCallback;
        break;
      case "error":
        this.onError = handler as ErrorCallback;
        break;
    }
    return this;
  }

  get settings(): GameSettings {
    return this._settings;
  }

  get results(): GameResults {
    return this._results;
  }

  get supportsTakeback(): boolean {
    return (
      (this.settings.black.uri === ES_HUMAN) !== (this.settings.white.uri === ES_HUMAN) &&
      !!this.blackPlayer?.supportsTakeback &&
      !!this.whitePlayer?.supportsTakeback
    );
  }

  get isTakingBack(): boolean {
    return this.state === GameState.TAKING_BACK;
  }
  get isActive(): boolean {
    return this.state === GameState.ACTIVE;
  }
  get isPaused(): boolean {
    return this.state === GameState.PAUSED;
  }
  get isIdle(): boolean {
    return this.state === GameState.IDLE;
  }
  get gameNumber(): number {
    return this.repeat;
  }
  get phase(): string {
    return this.state;
  }
  get isHumanTurn(): boolean {
    return this.settings[this.recordManager.record.position.color].uri === ES_HUMAN;
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
    if (!connected && this.isActive && this.isHumanTurn) {
      this.getActiveClock().settle();
      if (!this.isActive) return;
      this.getActiveClock().pause();
      this.state = GameState.PAUSED;
      this.issueEventID();
      this.onUpdate();
    }
  }
  resume(): void {
    if (!this.connected || !this.isPaused) return;
    this.state = GameState.ACTIVE;
    this.issueEventID();
    this.getActiveClock().resume();
    this.onUpdate();
  }
  humanMove(usi: string): void {
    if (!this.isActive || !this.isHumanTurn) throw new Error("Invalid human turn");
    const move = this.recordManager.record.position.createMoveByUSI(usi);
    if (!move || !this.recordManager.record.position.isValidMove(move))
      throw new Error("Invalid human move");
    this.onMove(this.lastEventID, move);
  }
  resign(): void {
    this.onResign(this.lastEventID);
  }
  declareWin(): void {
    this.onWin(this.lastEventID);
  }
  get interactionId(): number {
    return this.lastEventID;
  }

  get canTakeback(): boolean {
    return this.isActive && this.supportsTakeback && this.moveHistory.some((entry) => entry.human);
  }

  async takeback(): Promise<void> {
    if (!this.canTakeback) return;
    this.getActiveClock().settle();
    if (!this.canTakeback) return;
    const index = this.moveHistory.findLastIndex((entry) => entry.human);
    const target = this.moveHistory[index];
    this.state = GameState.TAKING_BACK;
    const operation = this.issueEventID();
    this.blackClock.pause();
    this.whiteClock.pause();
    this.onUpdate();
    try {
      await Promise.all([this.blackPlayer!.cancelSearch!(), this.whitePlayer!.cancelSearch!()]);
      if (!this.isTakingBack || operation !== this.lastEventID) return;
      this.recordManager.rollbackGameMoves(
        this.moveHistory.slice(index).map((entry) => entry.record),
        () => {
          this.blackClock.restore(target.black);
          this.whiteClock.restore(target.white);
        },
      );
      this.moveHistory.length = index;
      this.turnCheckpoint = undefined;
      this.state = GameState.ACTIVE;
      this.nextMove();
    } catch (cause) {
      if (!this.isTakingBack || operation !== this.lastEventID) return;
      this.end(SpecialMoveType.INTERRUPT);
      this.onError(new Error(t.takebackFailed, { cause }), "takeback");
    }
  }

  async start(settings: GameSettings, playerBuilder: PlayerBuilder): Promise<void> {
    if (this.state !== GameState.IDLE) {
      throw Error(
        "GameManager#start: 前回の対局が正常に終了できていません。アプリを再起動してください。",
      );
    }
    this.state = GameState.STARTING;
    this.interrupted = false;
    this.onUpdate();
    this._settings = settings;
    this.playerBuilder = playerBuilder;
    this.repeat = 0;
    this.playersSwapped = false;
    if (settings.startPosition === "current") {
      // 連続対局用に何手目から開始するかを記憶する。
      this.startPly = this.recordManager.record.current.ply;
      this.initialSource = snapshotRecord(this.recordManager.record);
    }
    this._results = newGameResults(settings.black.name, settings.white.name);
    try {
      // 初期局面リストを読み込む。
      if (settings.startPosition === "list" && !this.environment.coordinator) {
        await this.startPositionList.reset({
          filePath: settings.startPositionListFile,
          swapPlayers: settings.swapPlayers,
          order: settings.startPositionListOrder,
          maxGames: settings.repeat,
          ply: settings.startPositionListPly,
        });
      }
      // プレイヤーを初期化する。
      this.blackPlayer = await this.playerBuilder.build(
        this.settings.black,
        (info) => this.updateSearchInfo(SearchInfoSenderType.OPPONENT, info),
        "game_black",
      );
      this.whitePlayer = await this.playerBuilder.build(
        this.settings.white,
        (info) => this.updateSearchInfo(SearchInfoSenderType.OPPONENT, info),
        "game_white",
      );
      if (this.interrupted) {
        await this.closePlayers().catch((error) => this.onError(error));
        this.state = GameState.IDLE;
        this.onGameEnd(this.results, SpecialMoveType.INTERRUPT);
        return;
      }
      await this.goNextGame();
    } catch (e) {
      try {
        await this.closePlayers();
      } catch (errorOnClose) {
        this.onError(errorOnClose);
      } finally {
        this.state = GameState.IDLE;
        this.startPositionList.clear();
      }
      if (this.interrupted) {
        this.onGameEnd(this.results, SpecialMoveType.INTERRUPT);
        return;
      }
      throw new Error(`GameManager#start: ${t.failedToStartNewGame}: ${e}`, { cause: e });
    }
  }

  private async goNextGame(): Promise<void> {
    if (this.blackPlayer === undefined || this.whitePlayer === undefined) {
      throw new Error("GameManager#goNextGame: プレイヤーが初期化されていません。");
    }
    if (this.environment.coordinator) {
      const assignment = this.interrupted
        ? undefined
        : this.environment.coordinator.next(this.recordManager);
      if (!assignment) {
        await this.closePlayers().catch((error) => this.onError(error));
        this.state = GameState.IDLE;
        this.onGameEnd(
          this.results,
          this.interrupted ? SpecialMoveType.INTERRUPT : SpecialMoveType.START,
        );
        return;
      }
      this.repeat = assignment.gameNumber;
      if (assignment.swapped !== this.playersSwapped) {
        this.swapPlayers();
        this.playersSwapped = assignment.swapped;
      }
    } else {
      // 連続対局の回数をカウントアップする。
      this.repeat++;
      // 初期局面を設定する。
      switch (this.settings.startPosition) {
        case "current":
          if (this.repeat > 1)
            this.recordManager.record = restoreRecord(this.initialSource!).record;
          break;
        case "list":
          this.recordManager.importRecord(this.startPositionList.next());
          this.recordManager.updateComment(
            getTranslationTable(this.environment.language).beginFromThisPosition,
          );
          break;
        default:
          this.recordManager.resetByInitialPositionType(this.settings.startPosition);
      }
    }
    // 対局のメタデータを設定する。
    this.recordManager.setGameStartMetadata({
      gameTitle:
        this.settings.repeat >= 2
          ? `${getTranslationTable(this.environment.language).gameRepetition} ${this.repeat}/${this.settings.repeat}`
          : undefined,
      blackName: this.settings.black.name,
      whiteName: this.settings.white.name,
      blackTimeLimit: this.settings.timeLimit,
      whiteTimeLimit: this.settings.whiteTimeLimit || this.settings.timeLimit,
    });
    // 対局時計を設定する。
    this.blackClock.setup(this.getBlackClockSettings());
    this.whiteClock.setup(this.getWhiteClockSettings());
    this.moveHistory = [];
    this.turnCheckpoint = undefined;
    // プレイヤーに対局開始を通知する。
    try {
      await Promise.all([this.blackPlayer.readyNewGame(), this.whitePlayer.readyNewGame()]);
    } catch (error) {
      // Cancelled readiness must still close the players and notify gameEnd.
      if (!this.interrupted) throw error;
    }
    if (this.interrupted) {
      await this.closePlayers().catch((error) => this.onError(error));
      this.state = GameState.IDLE;
      this.onGameEnd(this.results, SpecialMoveType.INTERRUPT);
      return;
    }
    // State を更新する。
    this.state = GameState.STARTING;
    // ハンドラーを呼び出す。
    this.onGameNext();
    // 盤面の向きを調整する。
    this.adjustBoardOrientation();
    // 最初の手番へ移る。
    const operation = this.issueEventID();
    setTimeout(() => {
      if (operation !== this.lastEventID || this.state !== GameState.STARTING) return;
      if (this.interrupted) {
        void this.closePlayers()
          .catch((error) => this.onError(error))
          .finally(() => {
            this.state = GameState.IDLE;
            this.onGameEnd(this.results, SpecialMoveType.INTERRUPT);
          });
        return;
      }
      this.state = GameState.ACTIVE;
      this.nextMove();
    });
  }

  private getCommonClockSettings() {
    return {
      timeMs: this.settings.timeLimit.timeSeconds * 1e3,
      byoyomi: this.settings.timeLimit.byoyomi,
      increment: this.settings.timeLimit.increment,
      onBeepShort: () => this.onBeepShort(),
      onBeepUnlimited: () => this.onBeepUnlimited(),
      onStopBeep: () => this.onStopBeep(),
    };
  }

  private getBlackClockSettings() {
    return {
      ...this.getCommonClockSettings(),
      onTimeout: () => {
        this.timeout(Color.BLACK);
      },
    };
  }

  private getWhiteClockSettings() {
    const settings = {
      ...this.getCommonClockSettings(),
      onTimeout: () => {
        this.timeout(Color.WHITE);
      },
    };
    if (!this.settings.whiteTimeLimit) {
      return settings;
    }
    return {
      ...settings,
      timeMs: this.settings.whiteTimeLimit.timeSeconds * 1e3,
      byoyomi: this.settings.whiteTimeLimit.byoyomi,
      increment: this.settings.whiteTimeLimit.increment,
    };
  }

  private adjustBoardOrientation(): void {
    if (this.settings.humanIsFront) {
      if (!this.blackPlayer?.isEngine() && this.whitePlayer?.isEngine()) {
        this.onFlipBoard(false);
      } else if (this.blackPlayer?.isEngine() && !this.whitePlayer?.isEngine()) {
        this.onFlipBoard(true);
      }
    }
  }

  private nextMove(): void {
    if (this.state !== GameState.ACTIVE) {
      return;
    }
    if (this.recordManager.record.current.ply >= MAX_SNAPSHOT_PLY - 1) {
      this.end(SpecialMoveType.IMPASS);
      return;
    }
    // 最大手数に到達したら終了する。
    // ただし、最後の2手のどちらかが王手なら対局を延長する。
    if (
      this._settings.maxMoves &&
      this.recordManager.record.current.ply >= this._settings.maxMoves &&
      !this.recordManager.record.current.isCheck &&
      !this.recordManager.record.current.prev?.isCheck
    ) {
      this.end(SpecialMoveType.IMPASS);
      return;
    }
    // Clocks include the next move's increment; USI transmits it separately for both sides.
    const timeState = (clock: Clock) => {
      const increment = clock.settings.increment || 0;
      return {
        timeMs: Math.max(0, clock.timeMs - increment * 1000),
        byoyomi: clock.settings.byoyomi || 0,
        increment,
      };
    };
    const timeStates: TimeStates = {
      black: timeState(this.blackClock),
      white: timeState(this.whiteClock),
    };
    if (this.supportsTakeback) {
      this.turnCheckpoint = {
        record: this.recordManager.createGameCheckpoint(),
        black: this.blackClock.snapshot(),
        white: this.whiteClock.snapshot(),
        human: this.settings[this.recordManager.record.position.color].uri === ES_HUMAN,
      };
    }
    // Engine preparation is uncharged; resume immediately before sending go.
    const humanTurn = this.isHumanTurn;
    const pauseHuman = this.isHumanTurn && !this.connected;
    const clock = this.getActiveClock();
    clock.start(humanTurn && !pauseHuman);
    // プレイヤーを取得する。
    const color = this.recordManager.record.position.color;
    const player = this.getPlayer(color);
    if (!player) {
      this.onError(new Error("GameManager#nextMove: プレイヤーが初期化されていません。"));
      return;
    }
    // イベント ID を発行する。
    const eventID = this.issueEventID();
    if (pauseHuman) {
      this.state = GameState.PAUSED;
      this.onUpdate();
      return;
    }
    this.onUpdate();
    if (!this.isActive || eventID !== this.lastEventID) return;
    // 手番側のプレイヤーの思考を開始する。
    player
      .startSearch(this.recordManager.record.position, this.recordManager.record.usi, timeStates, {
        onStart: () => {
          if (this.isActive && eventID === this.lastEventID) clock.resume();
        },
        onMove: (move, info) => this.onMove(eventID, move, info),
        onResign: () => this.onResign(eventID),
        onWin: () => this.onWin(eventID),
        onError: (e) => {
          if (eventID === this.lastEventID && this.isActive) this.onError(e);
        },
      })
      .then(() => {
        if (!humanTurn && this.isActive && eventID === this.lastEventID && clock.running)
          this.onUpdate();
      })
      .catch((e) => {
        if (eventID !== this.lastEventID || !this.isActive) return;
        this.onError(new Error(`GameManager#nextMove: ${t.failedToSendGoCommand}: ${e}`));
      });
  }

  private onMove(eventID: number, move: Move, info?: SearchInfo): void {
    if (eventID !== this.lastEventID) {
      return;
    }
    if (this.state !== GameState.ACTIVE) {
      return;
    }
    this.getActiveClock().settle();
    if (!this.isActive) return;
    // 合法手かどうかをチェックする。
    if (!this.recordManager.record.position.isValidMove(move)) {
      this.end(SpecialMoveType.FOUL_LOSE);
      this.onError("反則手: " + formatMove(this.recordManager.record.position, move));
      return;
    }
    // Only a completed legal move earns the next turn's increment.
    const moverClock = this.getActiveClock();
    const elapsedMs = moverClock.finishTurn();
    // 指し手を追加して局面を進める。
    this.recordManager.appendMove({
      move,
      moveOption: { ignoreValidation: true },
      elapsedMs,
    });
    if (this.turnCheckpoint) {
      this.moveHistory.push(this.turnCheckpoint);
      this.turnCheckpoint = undefined;
    }
    // 評価値を記録する。
    if (info) {
      this.updateSearchInfo(SearchInfoSenderType.PLAYER, info);
    }
    // コメントを追加する。
    if (info && this.settings.enableComment) {
      const engineName = this.settings[move.color].name;
      this.recordManager.appendSearchComment(
        SearchInfoSenderType.PLAYER,
        this.environment.commentFormat,
        info,
        CommentBehavior.APPEND,
        { engineName },
      );
    }
    // 駒音を鳴らす。
    this.onPieceBeat();
    // 千日手をチェックする。
    const faulColor = this.recordManager.record.perpetualCheck;
    if (faulColor) {
      // 連続王手の場合は王手した側を反則負けとする。
      if (faulColor === this.recordManager.record.position.color) {
        this.end(SpecialMoveType.FOUL_LOSE);
        return;
      } else {
        this.end(SpecialMoveType.FOUL_WIN);
        return;
      }
    } else if (this.recordManager.record.repetition) {
      // シンプルな千日手の場合は引き分けとする。
      this.end(SpecialMoveType.REPETITION_DRAW);
      return;
    }
    // トライルールのチェックを行う。
    if (
      this.settings.jishogiRule == JishogiRule.TRY &&
      move.pieceType === PieceType.KING &&
      ((move.color === Color.BLACK && move.to.equals(new Square(5, 1))) ||
        (move.color === Color.WHITE && move.to.equals(new Square(5, 9))))
    ) {
      this.end(SpecialMoveType.TRY);
      return;
    }
    // 次の手番へ移る。
    this.nextMove();
  }

  private onResign(eventID: number): void {
    if (eventID !== this.lastEventID) {
      return;
    }
    if (this.state !== GameState.ACTIVE) {
      return;
    }
    this.getActiveClock().settle();
    if (this.isActive) this.end(SpecialMoveType.RESIGN);
  }

  private onWin(eventID: number): void {
    if (eventID !== this.lastEventID) {
      return;
    }
    if (this.state !== GameState.ACTIVE) {
      return;
    }
    this.getActiveClock().settle();
    if (!this.isActive) return;
    const position = this.recordManager.record.position;
    if (
      this.settings.jishogiRule == JishogiRule.NONE ||
      this.settings.jishogiRule == JishogiRule.TRY
    ) {
      this.end(SpecialMoveType.FOUL_LOSE);
      return;
    }
    const rule =
      this.settings.jishogiRule == JishogiRule.GENERAL24
        ? JishogiDeclarationRule.GENERAL24
        : JishogiDeclarationRule.GENERAL27;
    switch (judgeJishogiDeclaration(rule, position, position.color)) {
      case JishogiDeclarationResult.WIN:
        this.end(SpecialMoveType.ENTERING_OF_KING);
        break;
      case JishogiDeclarationResult.DRAW:
        this.end(SpecialMoveType.DRAW);
        break;
      case JishogiDeclarationResult.LOSE:
        this.end(SpecialMoveType.FOUL_LOSE);
        break;
    }
  }

  private timeout(color: Color): void {
    if (!this.isActive || color !== this.recordManager.record.position.color) return;
    // 時計音を止める。
    this.onStopBeep();
    // エンジンの時間切れが無効の場合は通知を送って対局を継続する。
    const player = this.getPlayer(color);
    if (player?.isEngine() && !this.settings.enableEngineTimeout) {
      player.stop().catch((e) => {
        this.onError(new Error(`GameManager#timeout: ${t.failedToSendStopCommand}: ${e}`));
      });
      return;
    }
    // 時間切れ負けで対局を終了する。
    this.end(SpecialMoveType.TIMEOUT);
  }

  stop(): void {
    this.interrupted = true;
    if (this.isActive) this.getActiveClock().settle();
    this.end(SpecialMoveType.INTERRUPT);
  }

  private end(specialMoveType: SpecialMoveType): void {
    if (
      this.state !== GameState.ACTIVE &&
      this.state !== GameState.PENDING &&
      this.state !== GameState.TAKING_BACK &&
      this.state !== GameState.PAUSED
    ) {
      return;
    }
    this.issueEventID();
    this.getActiveClock().pause();
    this.state = GameState.BUSY;
    this.onUpdate();
    const color = this.recordManager.record.position.color;
    Promise.resolve()
      .then(() => {
        // プレイヤーに対局結果を通知する。
        return this.sendGameResult(color, specialMoveType).catch((error) => this.onError(error));
      })
      .then(async () => {
        // 終局理由を棋譜に記録する。
        this.recordManager.appendMove({
          move: specialMoveType,
          elapsedMs: this.getActiveClock().elapsedMs,
        });
        this.recordManager.setGameEndMetadata();
        // 連続対局の記録に追加する。
        this.addGameResults(color, specialMoveType);
        this.onGameResult(specialMoveToPlayerGameResult(color, Color.BLACK, specialMoveType));
        await this.onRecordEnd();
        // 自動保存が有効な場合は棋譜を保存する。
        if (this._settings.enableAutoSave) {
          await this.onSaveRecord();
        }
        // 連続対局の終了条件を満たしているか中断が要求されていれば終了する。
        const complete =
          this.interrupted ||
          specialMoveType === SpecialMoveType.INTERRUPT ||
          (!this.environment.coordinator && this.repeat >= this.settings.repeat);
        if (complete) {
          // プレイヤーを解放する。
          this.closePlayers()
            .catch((e) => {
              this.onError(e);
            })
            .finally(() => {
              this.state = GameState.IDLE;
              this.startPositionList.clear();
              this.onGameEnd(this.results, specialMoveType);
            });
          return;
        }
        // 連続対局時の手番入れ替えが有効ならプレイヤーを入れ替える。
        if (this.settings.swapPlayers && !this.environment.coordinator) {
          this.swapPlayers();
        }
        // 次の対局を開始する。
        this.state = GameState.STARTING;
        this.goNextGame().catch((e) => {
          void this.failAndClose(
            new Error(`GameController#end: ${t.failedToStartNewGame}`, { cause: e }),
          );
        });
      })
      .catch((e) => {
        void this.failAndClose(
          new Error(`GameController#end: ${t.errorOccuredWhileEndingGame}`, { cause: e }),
        );
      });
  }

  private async failAndClose(error: Error): Promise<void> {
    this.state = GameState.BUSY;
    this.issueEventID();
    this.blackClock.pause();
    this.whiteClock.pause();
    this.onError(error);
    try {
      await this.closePlayers();
    } catch (cause) {
      this.onError(cause);
    } finally {
      this.state = GameState.IDLE;
      this.startPositionList.clear();
      this.onGameEnd(this.results, SpecialMoveType.INTERRUPT);
    }
  }

  private updateSearchInfo(senderType: SearchInfoSenderType, info: SearchInfo): void {
    if (this.state !== GameState.ACTIVE) {
      return;
    }
    this.recordManager.updateSearchInfo(senderType, info);
  }

  private addGameResults(color: Color, specialMoveType: SpecialMoveType): void {
    const gameResult = specialMoveToPlayerGameResult(color, Color.BLACK, specialMoveType);
    switch (gameResult) {
      case GameResult.WIN:
        this._results.player1.win++;
        this._results.player1.winBlack++;
        break;
      case GameResult.LOSE:
        this._results.player2.win++;
        this._results.player2.winWhite++;
        break;
      case GameResult.DRAW:
        this._results.draw++;
        break;
      default:
        this._results.invalid++;
        break;
    }
    this._results.total++;
  }

  private swapPlayers(): void {
    this._settings = {
      ...this.settings,
      black: this.settings.white,
      white: this.settings.black,
    };
    if (this._settings.whiteTimeLimit) {
      this._settings = {
        ...this.settings,
        timeLimit: this._settings.whiteTimeLimit,
        whiteTimeLimit: this._settings.timeLimit,
      };
    }
    [this.blackPlayer, this.whitePlayer] = [this.whitePlayer, this.blackPlayer];
    this._results = {
      ...this.results,
      player1: this.results.player2,
      player2: this.results.player1,
    };
  }

  private async sendGameResult(color: Color, specialMoveType: SpecialMoveType): Promise<void> {
    if (this.blackPlayer) {
      const gameResult = specialMoveToPlayerGameResult(color, Color.BLACK, specialMoveType);
      if (gameResult) {
        await this.blackPlayer.gameover(gameResult);
      }
    }
    if (this.whitePlayer) {
      const gameResult = specialMoveToPlayerGameResult(color, Color.WHITE, specialMoveType);
      if (gameResult) {
        await this.whitePlayer.gameover(gameResult);
      }
    }
  }

  private async closePlayers(): Promise<void> {
    const players = [this.blackPlayer, this.whitePlayer];
    this.blackPlayer = undefined;
    this.whitePlayer = undefined;
    try {
      const results = await Promise.allSettled(players.map(async (player) => player?.close()));
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    } catch (e) {
      throw new Error(`GameManager#closePlayers: ${t.failedToShutdownEngines}: ${e}`, { cause: e });
    }
  }

  private getPlayer(color: Color): Player | undefined {
    switch (color) {
      case Color.BLACK:
        return this.blackPlayer;
      case Color.WHITE:
        return this.whitePlayer;
    }
  }

  private getActiveClock(): Clock {
    const color = this.recordManager.record.position.color;
    switch (color) {
      case Color.BLACK:
        return this.blackClock;
      case Color.WHITE:
        return this.whiteClock;
    }
  }

  private issueEventID(): number {
    this.lastEventID += 1;
    return this.lastEventID;
  }
}

function specialMoveToPlayerGameResult(
  currentColor: Color,
  playerColor: Color,
  specialMoveType: SpecialMoveType,
): GameResult | null {
  switch (specialMoveType) {
    case SpecialMoveType.FOUL_WIN:
    case SpecialMoveType.ENTERING_OF_KING:
      return currentColor == playerColor ? GameResult.WIN : GameResult.LOSE;
    case SpecialMoveType.RESIGN:
    case SpecialMoveType.MATE:
    case SpecialMoveType.TIMEOUT:
    case SpecialMoveType.FOUL_LOSE:
    case SpecialMoveType.TRY:
      return currentColor == playerColor ? GameResult.LOSE : GameResult.WIN;
    case SpecialMoveType.IMPASS:
    case SpecialMoveType.REPETITION_DRAW:
    case SpecialMoveType.DRAW:
      return GameResult.DRAW;
  }
  return null;
}
