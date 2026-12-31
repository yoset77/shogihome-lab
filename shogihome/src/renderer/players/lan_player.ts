import { Player, SearchHandler, SearchInfo, MateHandler } from "./player";
import { ImmutablePosition, Move } from "tsshogi";
import { TimeStates } from "@/common/game/time";
import { gameGoCommand } from "@/common/game/usi_time";
import { LanEngine } from "@/renderer/network/lan_engine";
import type { ServerRelayMessage, SearchSnapshot } from "@/common/engine/relay_protocol";
import { GameResult } from "@/common/game/result";
import { isUSIPVEnd, parseUSIPV, USIInfoCommand, toBlackSearchScore } from "@/common/game/usi";
import { parseAnalysisInfo } from "@/common/analysis/types";
import { dispatchUSIInfoUpdate, triggerOnStartSearch } from "./usi_events";
import { t } from "@/common/i18n";
import AsyncLock from "async-lock";
import { useToastStore } from "@/renderer/store/toast";
import { LogLevel } from "@/common/log";
import api from "@/renderer/ipc/api";

import { generateSessionId } from "@/renderer/helpers/unique";

// Must be longer than the server-side RELAY_READY_TIMEOUT_MS (15000ms) +
// ENGINE_STOP_TIMEOUT_MS (10000ms) in config.ts. The server times out first
// and returns an error, which resolves this wait.
const STOP_WAIT_TIMEOUT_MS = 30000;

function normalizeEngineId(engineId: string): string {
  return engineId.startsWith("lan-engine:") ? engineId.substring("lan-engine:".length) : engineId;
}

const lanPlayers: { [sessionID: number]: LanPlayer } = {};

function toLimitMs(seconds?: number): number | undefined {
  if (seconds === undefined || !(seconds > 0)) return undefined;
  const ms = Math.max(1, Math.round(seconds * 1000));
  return Number.isSafeInteger(ms) ? ms : undefined;
}

export function isActiveLanPlayerSession(sessionID: number): boolean {
  return !!lanPlayers[sessionID];
}

export class LanPlayer implements Player {
  private handler?: SearchHandler;
  private mateHandler?: MateHandler;
  private position?: ImmutablePosition;
  private onSearchInfo?: (info: SearchInfo) => void;
  private info?: SearchInfo;
  private usiInfoTimeout?: number;
  private _sessionID: number;
  private engineId: string;
  private engineName: string;
  private currentSfen: string = "";
  private isThinking: boolean = false;
  private lock = new AsyncLock();
  private stopPromiseResolver: (() => void) | null = null;
  private stopPromiseRejector: ((err: Error) => void) | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopExpectedSfen: string | null = null;
  private stopPromiseTimeoutId: number | null = null;
  private snapshotTimeoutId: number | null = null;
  private _multiPV: number = 1;
  private onErrorCallback?: (e: Error) => void;
  private lanEngine: LanEngine;
  private unsubscribeStatus?: () => void;
  private startRequested = false;
  private cancelLaunch?: (error: Error) => void;
  private hasLaunched = false;
  private isClosing = false;
  private sessionLost = false;
  private reportedErrorAwaitingSnapshot = false;
  private transportConnected = false;
  private transportInterrupted = false;
  private closePromise: Promise<void> | null = null;
  private launchState?: Extract<ServerRelayMessage, { type: "state" }>;
  private snapshot?: SearchSnapshot;
  private snapshotSynchronized = false;
  private nextSearchId = 0;
  private currentSearchId = 0;
  private completedSearchId = 0;
  private ignoredThrough = 0;
  private searchOutputEnabled = false;
  private searchGeneration = 0;
  private cancellation?: {
    through: number;
    resolve: () => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };

  get supportsTakeback(): boolean {
    return !!this.snapshot && !this.sessionLost;
  }

  async cancelSearch(): Promise<void> {
    this.throwIfUnavailable();
    if (!this.snapshot) throw new Error(t.searchCancelFailed);
    ++this.searchGeneration;
    this.clearHandlers();
    this.clearPendingInfo();
    const through = this.nextSearchId;
    this.ignoredThrough = through;
    this.isThinking = false;
    this.resolveStopPromise();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finishCancellation(new Error(t.searchCancelFailed));
      }, this.snapshot!.protectionMs + STOP_WAIT_TIMEOUT_MS);
      this.cancellation = { through, resolve, reject, timer };
      this.lanEngine.cancelSearch({
        type: "cancelSearch",
        instanceId: this.snapshot!.instanceId,
        through,
      });
    });
  }

  private finishCancellation(error?: Error) {
    const cancellation = this.cancellation;
    this.cancellation = undefined;
    if (!cancellation) return;
    clearTimeout(cancellation.timer);
    if (error) cancellation.reject(error);
    else cancellation.resolve();
  }

  private sendSearch(usi: string, go: string) {
    if (!this.snapshot) throw new Error(t.engineProcessWasClosedUnexpectedly);
    this.currentSearchId = ++this.nextSearchId;
    this.searchOutputEnabled = true;
    this.lanEngine.sendSearch({
      type: "search",
      instanceId: this.snapshot.instanceId,
      searchId: this.currentSearchId,
      position: usi,
      go,
    });
  }

  private get connectionToastKey(): string {
    return `lan-connection-${this._sessionID}`;
  }

  constructor(
    sessionKey: string,
    engineId: string,
    engineName: string,
    private timeoutSeconds: number = 10,
    onSearchInfo?: (info: SearchInfo) => void,
    onError?: (e: Error) => void,
  ) {
    this.engineId = normalizeEngineId(engineId);
    this.engineName = engineName;
    this.onSearchInfo = onSearchInfo;
    this.onErrorCallback = onError;

    // Use deterministic session ID for engines to avoid collisions and pruning.
    if (sessionKey === "research_main") {
      this._sessionID = 200000;
    } else if (sessionKey === "research_analysis") {
      this._sessionID = 200100;
    } else if (sessionKey.startsWith("research_sub_")) {
      const index = parseInt(sessionKey.substring("research_sub_".length));
      this._sessionID = 200000 + index;
    } else {
      const randomBuffer = new Uint32Array(1);
      window.crypto.getRandomValues(randomBuffer);
      this._sessionID = 300000 + (randomBuffer[0] % 100000);
    }

    // Only transport reconnects share this ID. Monitor slots may repeat across tabs.
    this.lanEngine = new LanEngine(generateSessionId());
    this.unsubscribeStatus = this.lanEngine.subscribeStatus((status) => {
      if (status === "disconnected") {
        if (this.hasLaunched && this.transportConnected && !this.isClosing && !this.sessionLost) {
          this.transportInterrupted = true;
          useToastStore().warning(t.connectionLostRetrying, { key: this.connectionToastKey });
        }
        this.handleTransportDisconnect();
      } else if (status === "connecting") {
        if (this.transportConnected) {
          this.handleTransportDisconnect();
        }
      } else if (status === "connected") {
        if (this.transportInterrupted && !this.isClosing) {
          this.transportInterrupted = false;
          useToastStore().success(t.reconnected, { key: this.connectionToastKey });
        }
        this.transportConnected = true;
        if (
          this.hasLaunched &&
          !this.snapshotSynchronized &&
          !this.sessionLost &&
          !this.isClosing
        ) {
          this.clearSnapshotTimeout();
          this.snapshotTimeoutId = window.setTimeout(() => {
            this.markSessionLost(!this.reportedErrorAwaitingSnapshot);
          }, this.timeoutSeconds * 1000);
        }
      }
    });
  }

  get name(): string {
    return this.engineName;
  }

  get sessionID(): number {
    return this._sessionID;
  }

  isEngine(): boolean {
    return true;
  }

  async launch(): Promise<void> {
    try {
      this.throwIfUnavailable();
      await this.lanEngine.connect((message: ServerRelayMessage) => {
        this.onMessage(message);
      });
      this.throwIfUnavailable();

      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timeout);
          this.lanEngine.removeMessageListener(readyListener);
          this.cancelLaunch = undefined;
          if (error) reject(error);
          else resolve();
        };
        const timeout = setTimeout(
          () => finish(new Error(t.remoteEngineStartupTimedOut)),
          this.timeoutSeconds * 1000,
        );

        const readyListener = (message: ServerRelayMessage) => {
          if (message.type === "error") {
            finish(new Error(message.message));
            return true;
          }
          // The transport dispatches listeners before the player's message handler.
          const state = message.type === "state" ? message : this.launchState;
          const snapshot = message.type === "searchSnapshot" ? message : this.snapshot;
          if (
            (state?.state === "ready" || state?.state === "thinking") &&
            state.engineId === this.engineId &&
            snapshot?.engineId === this.engineId &&
            (message.type === "searchSnapshot" || this.snapshotSynchronized)
          ) {
            finish();
            return true;
          }
          return false;
        };

        this.cancelLaunch = finish;
        this.lanEngine.addMessageListener(readyListener);
        this.startRequested = true;
        this.lanEngine.startEngine(this.engineId);
      });

      this.throwIfUnavailable();
      this.hasLaunched = true;
      this.launchState = undefined;
      lanPlayers[this._sessionID] = this;
    } catch (e) {
      if (!this.isClosing) {
        this.releasePlayerResources();
        this.lanEngine.stopEngine();
        this.lanEngine.disconnect();
      }
      throw e;
    }
  }

  async readyNewGame(): Promise<void> {
    this.throwIfUnavailable();
    if (this.isThinking) {
      await this.stopAndWait();
      this.throwIfUnavailable();
    }
    this.lanEngine.readyNewGame();
  }

  async startSearch(
    position: ImmutablePosition,
    usi: string,
    timeStates: TimeStates,
    handler: SearchHandler,
  ): Promise<void> {
    const generation = ++this.searchGeneration;
    return this.lock.acquire("search", async () => {
      if (generation !== this.searchGeneration) return;
      this.throwIfUnavailable();
      const previousSfen = this.currentSfen;
      this.clearHandlers();
      this.handler = handler;
      this.position = position.clone();
      this.currentSfen = usi;
      this.clearPendingInfo();
      if (this.isThinking) {
        await this.stopAndWait(previousSfen);
        this.throwIfUnavailable();
        if (generation !== this.searchGeneration) return;
      }

      const go = gameGoCommand(position.color, timeStates);
      handler.onStart?.();
      this.sendSearch(usi, go);
      this.isThinking = true;
      triggerOnStartSearch(this._sessionID, this.position);
    });
  }

  async startResearch(
    position: ImmutablePosition,
    usi: string,
    maxSeconds?: number,
  ): Promise<void> {
    const generation = ++this.searchGeneration;
    return this.lock.acquire("search", async () => {
      if (generation !== this.searchGeneration) return;
      this.throwIfUnavailable();
      const previousSfen = this.currentSfen;
      this.clearHandlers();
      this.position = position.clone();
      this.currentSfen = usi;
      this.clearPendingInfo();
      if (this.isThinking) {
        await this.stopAndWait(previousSfen);
        this.throwIfUnavailable();
        if (generation !== this.searchGeneration) return;
      }
      // The engine enforces the per-position limit itself in byoyomi mode,
      // so neither side needs a timer. Round to whole milliseconds so decimal
      // settings still produce a valid USI command.
      const byoyomiMs = toLimitMs(maxSeconds);
      this.sendSearch(
        usi,
        byoyomiMs === undefined ? "go infinite" : `go btime 0 wtime 0 byoyomi ${byoyomiMs}`,
      );
      this.isThinking = true;
      triggerOnStartSearch(this._sessionID, this.position);
    });
  }

  /* eslint-disable @typescript-eslint/no-unused-vars */
  async startPonder(
    _position: ImmutablePosition,
    _usi: string,
    _timeStates: TimeStates,
  ): Promise<void> {
    // Ponder is not supported in this implementation.
  }

  async startMateSearch(
    position: ImmutablePosition,
    usi: string,
    maxSeconds: number | undefined,
    handler: MateHandler,
  ): Promise<void> {
    const generation = ++this.searchGeneration;
    return this.lock.acquire("search", async () => {
      if (generation !== this.searchGeneration) return;
      this.throwIfUnavailable();
      const previousSfen = this.currentSfen;
      this.clearHandlers();
      this.mateHandler = handler;
      this.position = position.clone();
      this.currentSfen = usi;
      this.clearPendingInfo();
      if (this.isThinking) {
        await this.stopAndWait(previousSfen);
        this.throwIfUnavailable();
        if (generation !== this.searchGeneration) return;
      }
      const limitMs = toLimitMs(maxSeconds);
      this.sendSearch(usi, limitMs === undefined ? "go mate infinite" : `go mate ${limitMs}`);
      this.isThinking = true;
      triggerOnStartSearch(this._sessionID, this.position);
    });
  }
  /* eslint-enable @typescript-eslint/no-unused-vars */

  async stop(): Promise<void> {
    return this.lock.acquire("search", async () => {
      this.throwIfUnavailable();
      if (this.isThinking) {
        await this.stopAndWait();
      }
    });
  }

  // LanPlayer is only used for research and mate search over the public relay.
  // The relay rejects raw "gameover" commands; game-over notifications belong
  // to server-owned game sessions. Keep this stub for Player interface
  // compatibility, but warn if it is mistakenly used as a game player.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async gameover(_result: GameResult): Promise<void> {
    return this.lock.acquire("search", async () => {
      this.throwIfUnavailable();
      if (this.isThinking) {
        await this.stopAndWait();
        this.throwIfUnavailable();
      }
      api.log(LogLevel.WARN, "LanPlayer.gameover is ignored: public relay has no game session");
    });
  }

  async close(waitForStopped = false): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.isClosing = true;
    this.cancelLaunch?.(new Error(t.engineProcessWasClosedUnexpectedly));
    ++this.searchGeneration;
    this.finishCancellation(new Error(t.searchCancelFailed));
    this.isThinking = false;
    this.clearSnapshotTimeout();
    this.resolveStopPromise();
    this.clearPendingInfo();
    this.clearHandlers();

    this.closePromise = this.lock.acquire("search", async () => {
      try {
        if (this.sessionLost || !this.startRequested) {
          this.lanEngine.disconnect();
        } else {
          await this.lanEngine.terminateEngine(waitForStopped);
        }
      } finally {
        this.releasePlayerResources();
      }
    });
    return this.closePromise;
  }

  get multiPV(): number | undefined {
    return this._multiPV;
  }

  async setMultiPV(multiPV: number): Promise<void> {
    this.throwIfUnavailable();
    this._multiPV = multiPV;
    if (this.lanEngine.isConnected()) {
      this.lanEngine.setMultiPV(multiPV);
    }
  }

  private clearHandlers(): void {
    this.searchOutputEnabled = false;
    this.handler = undefined;
    this.mateHandler = undefined;
  }

  private async stopAndWait(expectedSfen: string = this.currentSfen): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (!this.snapshot || !this.currentSearchId) {
      throw new Error(t.engineProcessWasClosedUnexpectedly);
    }

    this.stopExpectedSfen = expectedSfen || null;
    this.stopPromise = new Promise((resolve, reject) => {
      this.stopPromiseResolver = resolve;
      this.stopPromiseRejector = reject;
      this.lanEngine.stopSearch({
        type: "stopSearch",
        instanceId: this.snapshot!.instanceId,
        searchId: this.currentSearchId,
      });
      this.startStopPromiseTimeoutIfConnected();
    });

    return this.stopPromise;
  }

  private onMessage(message: ServerRelayMessage): void {
    switch (message.type) {
      case "searchSnapshot": {
        if (this.isClosing || this.sessionLost) return;
        if (
          this.snapshot?.instanceId === message.instanceId &&
          this.snapshot.revision >= message.revision
        )
          return;
        const notify = !this.reportedErrorAwaitingSnapshot;
        this.reportedErrorAwaitingSnapshot = false;
        if (
          this.hasLaunched &&
          (this.snapshot?.instanceId !== message.instanceId || message.engineId !== this.engineId)
        ) {
          this.markSessionLost(notify);
          return;
        }
        this.snapshot = message;
        this.snapshotSynchronized = true;
        this.clearSnapshotTimeout();
        this.nextSearchId = Math.max(this.nextSearchId, message.accepted, message.cancelled);
        if (!this.hasLaunched) {
          this.currentSearchId = message.active ?? 0;
          this.isThinking = message.active !== null;
        }
        if (this.cancellation && message.settled >= this.cancellation.through)
          this.finishCancellation();
        if (message.terminal) {
          this.onMessage({
            type: "engineOutput",
            instanceId: message.instanceId,
            searchId: message.terminal.searchId,
            positionCommand: message.terminal.position,
            output: message.terminal.output,
            delay: message.terminal.delay,
          });
        }
        this.startStopPromiseTimeoutIfConnected();
        return;
      }
      case "error": {
        if (this.sessionLost || this.isClosing) {
          return;
        }
        this.reportedErrorAwaitingSnapshot = true;
        this.isThinking = false;
        const error = new Error(message.message);
        this.finishCancellation(error);
        const handler = this.handler;
        const onErrorCallback = this.onErrorCallback;
        this.clearHandlers();
        this.clearPendingInfo();
        this.rejectStopPromise(error);
        // Startup errors are reported through the launch() promise.
        if (!this.hasLaunched) {
          return;
        }
        if (handler) {
          handler.onError(error);
        } else if (onErrorCallback) {
          onErrorCallback(error);
        } else {
          api.log(LogLevel.ERROR, `Engine error: ${message.message}`);
        }
        return;
      }

      case "engineOutput": {
        if (
          !this.snapshot ||
          !this.snapshotSynchronized ||
          message.instanceId !== this.snapshot.instanceId ||
          message.searchId !== this.currentSearchId ||
          message.searchId <= this.ignoredThrough ||
          message.searchId <= this.completedSearchId
        )
          return;
        if (/^(bestmove|checkmate)(?:\s|$)/.test(message.output)) {
          const isStopAck = this.isStopAcknowledgement(message.positionCommand);
          // A search inherited on re-attach has no local SFEN or handler yet.
          const isInheritedTerminal = !this.searchOutputEnabled && this.currentSfen === "";
          if (message.positionCommand !== this.currentSfen && !isStopAck && !isInheritedTerminal)
            return;
          this.completedSearchId = message.searchId;
          this.nextSearchId = Math.max(this.nextSearchId, message.searchId);
          if (!this.searchOutputEnabled) {
            this.isThinking = false;
            if (isStopAck) this.resolveStopPromise();
            return;
          }
        }
        if (!this.searchOutputEnabled) return;
        const infoStr = message.output;
        const positionCommand = message.positionCommand;
        if (infoStr.startsWith("bestmove")) {
          const isStopAck = this.isStopAcknowledgement(positionCommand);
          if (isStopAck || positionCommand === this.currentSfen) {
            this.isThinking = false;
          }
          if (isStopAck) {
            this.resolveStopPromise();
          }

          if (positionCommand === this.currentSfen) {
            this.flushInfo();
          } else {
            this.clearPendingInfo();
          }

          if (this.handler && this.position && positionCommand === this.currentSfen) {
            const handler = this.handler;
            this.handler = undefined;
            const parts = infoStr.split(" ");
            if (parts[1] === "resign") {
              handler.onResign();
              return;
            }
            if (parts[1] === "win") {
              handler.onWin();
              return;
            }
            const move = this.position.createMoveByUSI(parts[1]);
            if (move) {
              const delay = message.delay;
              const baseInfo = this.info || { usi: this.currentSfen };
              const infoWithDelay = delay ? { ...baseInfo, delay } : baseInfo;

              if (this.info?.pv && this.info.pv.length >= 1 && this.info.pv[0].equals(move)) {
                const info = {
                  ...infoWithDelay,
                  pv: this.info.pv.slice(1),
                };
                handler.onMove(move, info);
              } else {
                handler.onMove(move, delay ? infoWithDelay : undefined);
              }
            }
          }
        } else if (infoStr.startsWith("checkmate") && this.position) {
          const isStopAck = this.isStopAcknowledgement(positionCommand);
          if (isStopAck || positionCommand === this.currentSfen) {
            this.isThinking = false;
          }
          if (isStopAck) {
            this.resolveStopPromise();
          }

          if (positionCommand !== this.currentSfen) {
            this.clearPendingInfo();
            return;
          }

          this.flushInfo();

          const parts = infoStr.trim().split(" ");
          const usiMoves = parts.slice(1);
          if (usiMoves.length > 0 && usiMoves[0] !== "nomate" && usiMoves[0] !== "timeout") {
            dispatchUSIInfoUpdate(this.sessionID, this.position, this.name, { pv: usiMoves });
          }

          if (this.mateHandler) {
            const parts = infoStr.trim().split(" ");
            const result = parts[1];
            if (result === "nomate") {
              this.mateHandler.onNoMate();
            } else if (result === "timeout") {
              this.mateHandler.onTimeout();
            } else if (result === "notimplemented") {
              this.mateHandler.onNotImplemented();
            } else {
              const usiMoves = parts.slice(1);
              const moves: Move[] = [];
              const pos = this.position.clone();
              let error = false;
              for (const usiMove of usiMoves) {
                const move = pos.createMoveByUSI(usiMove);
                if (!move || !pos.doMove(move)) {
                  this.mateHandler.onError("Invalid move: " + usiMove);
                  error = true;
                  break;
                }
                moves.push(move);
              }
              if (!error) {
                this.mateHandler.onCheckmate(moves);
              }
            }
            this.mateHandler = undefined;
          }
        } else if (infoStr.startsWith("info") && this.position) {
          const infoCommand = parseAnalysisInfo(infoStr);
          if (infoCommand) this.updateInfo(infoCommand, positionCommand);
        }
        return;
      }

      case "state":
        // After launch, snapshots own recovery and session identity.
        if (!this.hasLaunched && !this.isClosing) this.launchState = message;
        return;
      case "notice":
      case "engineList":
        return;
    }
  }

  private updateInfo(infoCommand: USIInfoCommand, sfen?: string | null) {
    if (!this.position) return;

    // Check if the received USI command matches the current command.
    if (sfen !== this.currentSfen) {
      return;
    }

    // Validate if the PV/currmove is applicable to the current position.
    // This prevents processing "chimera packets" where the server attributes a new SFEN to an old engine output.
    const pvToValidate =
      infoCommand.pv && infoCommand.pv.length >= 1
        ? infoCommand.pv
        : infoCommand.currmove
          ? [infoCommand.currmove]
          : undefined;
    const terminalOnly = pvToValidate?.length === 1 && isUSIPVEnd(pvToValidate[0]);
    if (pvToValidate && pvToValidate.length > 0 && !terminalOnly) {
      const move = this.position.createMoveByUSI(pvToValidate[0]);
      if (!move) {
        return;
      }
    }

    dispatchUSIInfoUpdate(this.sessionID, this.position, this.name, infoCommand);

    if (!this.onSearchInfo) {
      return;
    }

    if (infoCommand.multipv && infoCommand.multipv !== 1) {
      return;
    }

    const pv = pvToValidate;

    // Only update if we have meaningful data
    if (
      infoCommand.depth === undefined &&
      infoCommand.nodes === undefined &&
      infoCommand.scoreCP === undefined &&
      infoCommand.scoreMate === undefined &&
      !pv
    ) {
      return;
    }

    const parsedPv = pv ? parseUSIPV(this.position, pv) : undefined;
    const resolvedPv = parsedPv && parsedPv.length > 0 ? parsedPv : undefined;

    this.info = {
      ...this.info,
      usi: this.currentSfen,
      depth: infoCommand.depth ?? this.info?.depth,
      nodes: infoCommand.nodes ?? this.info?.nodes,
      ...toBlackSearchScore(infoCommand, this.position.color),
      pv: terminalOnly ? [] : (resolvedPv ?? this.info?.pv),
    };

    if (this.usiInfoTimeout) {
      return;
    }
    this.usiInfoTimeout = window.setTimeout(() => {
      this.flushInfo();
    }, 500);
  }

  private clearPendingInfo() {
    if (this.usiInfoTimeout) {
      clearTimeout(this.usiInfoTimeout);
      this.usiInfoTimeout = undefined;
    }
    this.info = undefined;
  }

  private handleTransportDisconnect() {
    this.launchState = undefined;
    this.snapshotSynchronized = false;
    this.clearSnapshotTimeout();
    this.clearStopPromiseTimeout();
  }

  private throwIfUnavailable() {
    if (this.sessionLost || this.isClosing) {
      throw new Error(t.engineProcessWasClosedUnexpectedly);
    }
  }

  private markSessionLost(notify = true) {
    if (this.sessionLost || this.isClosing) {
      return;
    }
    this.sessionLost = true;
    ++this.searchGeneration;
    this.isThinking = false;
    this.lanEngine.disconnect();
    this.releasePlayerResources();
    this.clearSnapshotTimeout();
    this.clearPendingInfo();
    const error = new Error(t.engineProcessWasClosedUnexpectedly);
    this.finishCancellation(error);
    const handler = this.handler;
    this.clearHandlers();
    this.rejectStopPromise(error);
    if (!notify) {
      return;
    }
    if (handler) {
      handler.onError(error);
    } else {
      this.onErrorCallback?.(error);
    }
  }

  private releasePlayerResources(): void {
    this.unsubscribeStatus?.();
    this.unsubscribeStatus = undefined;
    if (lanPlayers[this._sessionID] === this) {
      delete lanPlayers[this._sessionID];
    }
  }

  private startStopPromiseTimeoutIfConnected() {
    if (!this.stopPromiseResolver || this.stopPromiseTimeoutId !== null) {
      return;
    }
    if (!this.snapshotSynchronized || !this.lanEngine.isConnected()) {
      return;
    }
    this.stopPromiseTimeoutId = window.setTimeout(() => {
      this.rejectStopPromise(new Error("Timed out waiting for stop acknowledgement"));
    }, STOP_WAIT_TIMEOUT_MS);
  }

  private clearStopPromiseTimeout() {
    if (this.stopPromiseTimeoutId !== null) {
      clearTimeout(this.stopPromiseTimeoutId);
      this.stopPromiseTimeoutId = null;
    }
  }

  private clearSnapshotTimeout() {
    if (this.snapshotTimeoutId !== null) {
      clearTimeout(this.snapshotTimeoutId);
      this.snapshotTimeoutId = null;
    }
  }

  private resolveStopPromise() {
    const resolver = this.stopPromiseResolver;
    this.stopPromiseResolver = null;
    this.stopPromiseRejector = null;
    this.stopPromise = null;
    this.stopExpectedSfen = null;
    this.clearStopPromiseTimeout();
    resolver?.();
  }

  private rejectStopPromise(error: Error) {
    const rejector = this.stopPromiseRejector;
    this.stopPromiseResolver = null;
    this.stopPromiseRejector = null;
    this.stopPromise = null;
    this.stopExpectedSfen = null;
    this.clearStopPromiseTimeout();
    rejector?.(error);
  }

  private isStopAcknowledgement(sfen: unknown): boolean {
    if (!this.stopPromiseResolver) {
      return false;
    }
    if (!this.stopExpectedSfen || typeof sfen !== "string") {
      return true;
    }
    return sfen === this.stopExpectedSfen;
  }

  private flushInfo() {
    if (this.usiInfoTimeout) {
      clearTimeout(this.usiInfoTimeout);
      this.usiInfoTimeout = undefined;
    }
    if (this.info && this.info.usi === this.currentSfen) {
      this.onSearchInfo?.(this.info);
    }
  }
}
