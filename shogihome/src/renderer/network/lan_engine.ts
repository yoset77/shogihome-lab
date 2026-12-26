import {
  decodeServerRelayMessage,
  encodeClientRelayMessage,
  isValidUsiCommand,
  isValidMultiPV,
  type ClientRelayMessage,
  type LanEngineInfo,
  type ServerRelayMessage,
  type SearchRequest,
  type CancelSearchRequest,
  type SearchSnapshot,
  type StopSearchRequest,
} from "@/common/engine/relay_protocol";
import type { GameResult } from "@/common/game/result";
import { LogLevel } from "@/common/log";
import api from "@/renderer/ipc/api";

type MessageHandler = (data: ServerRelayMessage) => void;
type MessageListener = (data: ServerRelayMessage) => boolean; // Return true to remove listener

export type LanEngineStatus = "disconnected" | "connecting" | "connected";

const ENGINE_LIST_CACHE_TTL_MS = 30_000;
const TERMINATE_CONNECT_TIMEOUT_MS = 3_000;
// Allow the server's transport shutdown deadline (10 seconds) to expire first.
const ENGINE_STOPPED_TIMEOUT_MS = 11_000;

const timeout = (timeoutMs: number, message: string): Promise<never> =>
  new Promise((_, reject) => {
    window.setTimeout(() => reject(new Error(message)), timeoutMs);
  });

export class LanEngine {
  private ws: WebSocket | null = null;
  private cancelConnect?: () => void;
  private onMessageHandler: MessageHandler | null = null;
  private messageListeners: MessageListener[] = [];
  private engineListCache: LanEngineInfo[] | null = null;
  private engineListCacheTimestamp: number | null = null;
  private reconnectAttempts = 0;
  private reconnectTimeout: number | null = null;
  private isExplicitlyClosed = true;
  private terminatingEngine = false;
  private _status: LanEngineStatus = "disconnected";
  private statusListeners: ((status: LanEngineStatus) => void)[] = [];
  private commandQueue: string[] = [];
  private pingIntervalId: number | null = null;
  private pongTimeoutId: number | null = null;
  private pendingEngineListPromise: Promise<LanEngineInfo[]> | null = null;
  private listenersRegistered = false;
  private activeRequestCount = 0;
  private synchronized = false;
  private snapshot?: SearchSnapshot;
  private pendingSearch?: SearchRequest;
  private pendingCancellation?: CancelSearchRequest;
  private pendingStop?: StopSearchRequest;
  private startEngineDelivered = false;
  private pendingStartEngine?: string;

  stopSearch(request: StopSearchRequest) {
    this.pendingStop = request;
    this.sendIdentified(request);
  }

  sendSearch(request: SearchRequest) {
    this.pendingSearch = request;
    this.sendIdentified(request);
  }

  cancelSearch(request: CancelSearchRequest) {
    if (this.pendingStop && this.pendingStop.searchId <= request.through)
      this.pendingStop = undefined;
    if (this.pendingSearch && this.pendingSearch.searchId <= request.through)
      this.pendingSearch = undefined;
    this.pendingCancellation = request;
    this.sendIdentified(request);
  }

  private sendIdentified(request: SearchRequest | CancelSearchRequest | StopSearchRequest) {
    if (!this.synchronized || !this.isConnected()) return;
    try {
      this.ws!.send(encodeClientRelayMessage(request));
    } catch {
      this.synchronized = false;
      this.ws?.close();
    }
  }

  private reconcileSearches(snapshot: SearchSnapshot) {
    if (
      this.snapshot?.instanceId === snapshot.instanceId &&
      this.snapshot.revision >= snapshot.revision
    )
      return false;
    this.snapshot = snapshot;
    const reconnecting = !this.synchronized;
    this.synchronized = true;
    if (
      this.pendingSearch &&
      (this.pendingSearch.instanceId !== snapshot.instanceId ||
        this.pendingSearch.searchId <= snapshot.cancelled ||
        this.pendingSearch.searchId === snapshot.terminal?.searchId)
    )
      this.pendingSearch = undefined;
    if (
      this.pendingCancellation &&
      (this.pendingCancellation.instanceId !== snapshot.instanceId ||
        this.pendingCancellation.through <= snapshot.settled)
    )
      this.pendingCancellation = undefined;
    if (
      this.pendingStop &&
      (this.pendingStop.instanceId !== snapshot.instanceId ||
        this.pendingStop.searchId <= snapshot.cancelled ||
        this.pendingStop.searchId < snapshot.accepted ||
        this.pendingStop.searchId === snapshot.terminal?.searchId)
    )
      this.pendingStop = undefined;
    if (reconnecting) {
      if (this.pendingCancellation) this.sendIdentified(this.pendingCancellation);
      if (this.pendingSearch && this.pendingSearch.searchId > snapshot.accepted)
        this.sendIdentified(this.pendingSearch);
      if (this.pendingStop) this.sendIdentified(this.pendingStop);
    }
    return true;
  }

  constructor(private sessionId: string) {}

  private ensureListenersRegistered() {
    if (this.listenersRegistered || typeof document === "undefined") return;
    this.listenersRegistered = true;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    window.addEventListener("pagehide", this.onPageHide);
  }

  private removeListeners() {
    if (!this.listenersRegistered || typeof document === "undefined") return;
    this.listenersRegistered = false;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    window.removeEventListener("pagehide", this.onPageHide);
  }

  private onVisibilityChange = () => {
    if (
      document.visibilityState === "visible" &&
      !this.isExplicitlyClosed &&
      !this.terminatingEngine
    ) {
      this.clearReconnect();
      this.reconnectAttempts = 0;
      if (this.ws) {
        if (this.ws.readyState === WebSocket.CONNECTING) {
          return;
        }
        const oldWs = this.ws;
        // The replacement socket's snapshot recovers terminal output.
        this.stopHeartbeat();
        oldWs.onopen = null;
        oldWs.onerror = null;
        oldWs.onclose = null;
        oldWs.onmessage = null;
        this.ws = null;
        oldWs.close();
      }
      this.connect().catch((e) => {
        api.log(LogLevel.WARN, `Reconnect after visibility change failed: ${e}`);
      });
    }
  };

  private onPageHide = () => {
    // The page is going away, so this session will not be reused. Drop queued
    // commands and best-effort stop a started engine on the current socket;
    // never reconnect or wait for a reply during unload.
    this.commandQueue = [];
    if (this.startEngineDelivered && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(encodeClientRelayMessage({ type: "stopEngine" }));
      } catch (e) {
        api.log(LogLevel.WARN, `Failed to send stop_engine before disconnect: ${String(e)}`);
      }
    }
    this.disconnect();
  };

  get status(): LanEngineStatus {
    return this._status;
  }

  private setStatus(status: LanEngineStatus) {
    if (status !== "connected") this.synchronized = false;
    if (this._status !== status) {
      this._status = status;
      this.statusListeners.forEach((listener) => listener(status));
    }
  }

  subscribeStatus(listener: (status: LanEngineStatus) => void): () => void {
    this.statusListeners.push(listener);
    listener(this._status);
    return () => {
      this.statusListeners = this.statusListeners.filter((l) => l !== listener);
    };
  }

  connect(onMessage?: MessageHandler): Promise<void> {
    this.ensureListenersRegistered();
    this.isExplicitlyClosed = false;
    return new Promise((resolve, reject) => {
      if (
        this.ws &&
        (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
      ) {
        if (onMessage) {
          this.onMessageHandler = onMessage;
        }
        if (this.ws.readyState === WebSocket.OPEN) {
          this.setStatus("connected");
          this.flushCommandQueue();
          this.startHeartbeat(this.ws);
        } else {
          this.setStatus("connecting");
        }
        resolve();
        return;
      }

      this.clearReconnect();
      this.setStatus("connecting");

      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${protocol}//${window.location.host}/?sessionId=${this.sessionId}`;
      const ws = new WebSocket(url);
      this.ws = ws;
      if (onMessage) {
        this.onMessageHandler = onMessage;
      }

      let connected = false;
      const finish = (error?: Error) => {
        window.clearTimeout(timeoutId);
        if (this.cancelConnect === cancel) this.cancelConnect = undefined;
        if (error) reject(error);
        else resolve();
      };
      const cancel = () => finish(new Error("WebSocket connection cancelled"));
      const timeoutId = window.setTimeout(() => {
        if (!connected) {
          if (this.ws === ws) {
            this.ws.onopen = null;
            this.ws.onmessage = null;
            this.ws.onerror = null;
            this.ws.onclose = null;
            this.ws.close();
            this.ws = null;
            this.setStatus("disconnected");
            if (!this.isExplicitlyClosed) {
              this.scheduleReconnect();
            }
          }
          finish(new Error("WebSocket connection timeout"));
        }
      }, 10000);
      this.cancelConnect = cancel;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        connected = true;
        finish();
        this.reconnectAttempts = 0;
        this.setStatus("connected");
        this.flushCommandQueue();
        this.startHeartbeat(ws);
      };

      ws.onmessage = (event) => {
        const data = event.data;

        if (this.ws !== ws) return;

        const result = decodeServerRelayMessage(data);
        if (!result.ok) {
          api.log(LogLevel.WARN, `Invalid WebSocket relay frame ignored: ${result.error}`);
          return;
        }
        const message = result.value;
        if (message.type === "searchSnapshot" && !this.reconcileSearches(message)) return;
        if (message.type === "notice" && message.notice === "pong") {
          this.handlePong(ws);
          return;
        }

        this.messageListeners = this.messageListeners.filter((listener) => !listener(message));
        if (this.onMessageHandler) {
          this.onMessageHandler(message);
        }
      };

      ws.onclose = (event) => {
        if (!connected) {
          finish(
            new Error(`WebSocket connection closed: code=${event.code} reason=${event.reason}`),
          );
          if (this.ws === ws) {
            this.ws = null;
            this.setStatus("disconnected");
            if (!this.isExplicitlyClosed) {
              this.scheduleReconnect();
            }
          }
          return;
        }
        if (this.ws === ws) {
          if (!event.wasClean || event.code !== 1000) {
            api.log(
              LogLevel.WARN,
              `WebSocket connection closed: code=${event.code} reason=${event.reason}`,
            );
          }
          this.ws = null;
          this.stopHeartbeat();
          this.setStatus("disconnected");
          if (!this.isExplicitlyClosed) {
            this.scheduleReconnect();
          }
        }
      };

      ws.onerror = () => {
        api.log(LogLevel.ERROR, `WebSocket error (readyState=${ws.readyState})`);
        if (!connected) {
          finish(new Error("WebSocket connection error"));
          if (this.ws === ws) {
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            ws.close();
            this.ws = null;
            this.setStatus("disconnected");
            if (!this.isExplicitlyClosed) {
              this.scheduleReconnect();
            }
          }
        }
      };
    });
  }

  private startHeartbeat(ws: WebSocket) {
    this.stopHeartbeat();
    // Send ping every 6 seconds
    this.pingIntervalId = window.setInterval(() => {
      this.sendPing(ws);
    }, 6000);
  }
  private stopHeartbeat() {
    if (this.pingIntervalId !== null) {
      clearInterval(this.pingIntervalId);
      this.pingIntervalId = null;
    }
    if (this.pongTimeoutId !== null) {
      clearTimeout(this.pongTimeoutId);
      this.pongTimeoutId = null;
    }
  }

  private sendPing(ws: WebSocket) {
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;

    // Set timeout for pong response (e.g. 6 seconds)
    if (this.pongTimeoutId === null) {
      this.pongTimeoutId = window.setTimeout(() => {
        api.log(LogLevel.WARN, "Heartbeat timeout. Closing connection.");
        if (this.ws === ws) {
          ws.close(); // This will trigger onclose and scheduleReconnect
        }
      }, 6000);
    }
    try {
      ws.send(encodeClientRelayMessage({ type: "ping" }));
    } catch (e) {
      api.log(LogLevel.WARN, `Failed to send ping: ${String(e)}`);
    }
  }

  private handlePong(ws: WebSocket) {
    if (this.ws !== ws) return;
    if (this.pongTimeoutId !== null) {
      clearTimeout(this.pongTimeoutId);
      this.pongTimeoutId = null;
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimeout !== null || this.terminatingEngine) return;

    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);

    this.reconnectTimeout = window.setTimeout(() => {
      this.reconnectTimeout = null;
      this.reconnectAttempts++;
      this.connect().catch(() => {
        // Reconnection failed, will be rescheduled by onclose
      });
    }, delay);
  }

  private clearReconnect() {
    if (this.reconnectTimeout !== null) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
  }

  disconnect() {
    this.pendingSearch = undefined;
    this.pendingCancellation = undefined;
    this.pendingStop = undefined;
    this.startEngineDelivered = false;
    this.pendingStartEngine = undefined;
    this.snapshot = undefined;
    this.synchronized = false;
    this.isExplicitlyClosed = true;
    this.removeListeners();
    this.clearReconnect();
    this.stopHeartbeat();
    this.cancelConnect?.();
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.flushCommandQueue();
      }
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      this.ws.close();
    }
    this.ws = null;
    this.commandQueue = [];
    this.messageListeners = [];
    this.setStatus("disconnected");
  }

  private waitForSocketOpen(ws: WebSocket, timeoutMs: number): Promise<void> {
    if (ws.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (ws.readyState !== WebSocket.CONNECTING) {
      return Promise.reject(new Error("WebSocket is not connecting"));
    }

    return new Promise((resolve, reject) => {
      const previousOnOpen = ws.onopen;
      const previousOnError = ws.onerror;
      const previousOnClose = ws.onclose;
      const timeoutId = window.setTimeout(() => {
        cleanup();
        reject(new Error("WebSocket termination connection timeout"));
      }, timeoutMs);

      const cleanup = () => {
        window.clearTimeout(timeoutId);
        if (ws.onopen === handleOpen) ws.onopen = previousOnOpen;
        if (ws.onerror === handleError) ws.onerror = previousOnError;
        if (ws.onclose === handleClose) ws.onclose = previousOnClose;
      };

      const handleOpen = (event: Event) => {
        previousOnOpen?.call(ws, event);
        cleanup();
        resolve();
      };

      const handleError = (event: Event) => {
        previousOnError?.call(ws, event);
        cleanup();
        reject(new Error("WebSocket termination connection error"));
      };

      const handleClose = (event: CloseEvent) => {
        previousOnClose?.call(ws, event);
        cleanup();
        reject(new Error("WebSocket termination connection closed"));
      };

      ws.onopen = handleOpen;
      ws.onerror = handleError;
      ws.onclose = handleClose;
    });
  }

  // Returns true only when the server confirmed the engine stop within the deadline
  // (requires waitForStopped); false when the confirmation was requested but not
  // obtained, or not requested at all.
  async terminateEngine(waitForStopped = false): Promise<boolean> {
    this.terminatingEngine = true;
    this.clearReconnect();
    // Never replay a cancelled startup or its USI commands on the teardown socket.
    if (waitForStopped) {
      this.commandQueue = [];
      this.pendingStartEngine = undefined;
      this.pendingSearch = undefined;
      this.pendingStop = undefined;
      this.pendingCancellation = undefined;
    }
    try {
      if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
        await this.waitForSocketOpen(this.ws, TERMINATE_CONNECT_TIMEOUT_MS);
      } else if (!this.isConnected()) {
        const connectPromise = this.connect();
        connectPromise.catch(() => {
          // terminateEngine uses a shorter timeout below.
        });
        if (this.ws) {
          await this.waitForSocketOpen(this.ws, TERMINATE_CONNECT_TIMEOUT_MS);
        } else {
          await Promise.race([
            connectPromise,
            timeout(TERMINATE_CONNECT_TIMEOUT_MS, "WebSocket termination fallback timeout"),
          ]);
        }
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        // Only wait for the stop notice when a start_engine actually reached the
        // server; otherwise no engine exists for this session.
        if (waitForStopped && this.startEngineDelivered) {
          return await this.stopAndWaitForEngine(this.ws);
        }
        this.ws.send(encodeClientRelayMessage({ type: "stopEngine" }));
      }
    } catch (e) {
      api.log(LogLevel.WARN, `Failed to send stop_engine before disconnect: ${String(e)}`);
    } finally {
      this.disconnect();
      this.terminatingEngine = false;
    }
    return false;
  }

  private stopAndWaitForEngine(ws: WebSocket): Promise<boolean> {
    // A terminating server session no longer answers heartbeat pings.
    this.stopHeartbeat();
    return new Promise((resolve) => {
      // Cleanup handles are registered after finish is declared so the immediate
      // status-listener invocation below can never touch an uninitialized binding.
      const cleanup: { timer?: number; unsubscribe?: () => void } = {};
      let settled = false;
      const finish = (stopped: boolean) => {
        if (settled) return;
        settled = true;
        if (cleanup.timer !== undefined) window.clearTimeout(cleanup.timer);
        this.removeMessageListener(listener);
        cleanup.unsubscribe?.();
        resolve(stopped);
      };
      const listener: MessageListener = (message) => {
        if (message.type !== "notice" || message.notice !== "engineStopped") return false;
        finish(true);
        return true;
      };
      cleanup.timer = window.setTimeout(() => finish(false), ENGINE_STOPPED_TIMEOUT_MS);
      cleanup.unsubscribe = this.subscribeStatus(() => {
        if (this.ws !== ws) finish(false);
      });
      if (settled) return;
      this.addMessageListener(listener);
      try {
        ws.send(encodeClientRelayMessage({ type: "stopEngine" }));
      } catch (e) {
        api.log(LogLevel.WARN, `Failed to send stop_engine before disconnect: ${String(e)}`);
        finish(false);
      }
    });
  }

  private sendRelayMessage(message: ClientRelayMessage): boolean {
    let command: string;
    try {
      command = encodeClientRelayMessage(message);
    } catch (e) {
      api.log(LogLevel.WARN, `Invalid relay message blocked: ${String(e)}`);
      return false;
    }
    const delivered = this.sendCommand(command);
    // Track whether a start_engine reached the server so teardown can skip the
    // stop-confirmation wait when no engine was ever started for this session.
    if (message.type === "startEngine") {
      if (delivered) this.startEngineDelivered = true;
      else this.pendingStartEngine = command;
    }
    return delivered;
  }

  // Returns true when the command was delivered to an open socket; false when buffered.
  private sendCommand(command: string): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(command);
        return true;
      } catch (e) {
        api.log(LogLevel.WARN, `Failed to send relay command, buffering: ${String(e)}`);
      }
    }
    this.commandQueue.push(command);
    return false;
  }

  sendUsiCommand(command: string) {
    if (!isValidUsiCommand(command)) {
      api.log(LogLevel.WARN, "Invalid USI command blocked");
      return;
    }
    this.sendRelayMessage({ type: "usi", command: command.trim() });
  }

  private flushCommandQueue() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    while (this.commandQueue.length > 0) {
      const command = this.commandQueue.shift();
      if (command) {
        try {
          this.ws.send(command);
          if (command === this.pendingStartEngine) {
            this.pendingStartEngine = undefined;
            this.startEngineDelivered = true;
          }
        } catch (e) {
          this.commandQueue.unshift(command);
          api.log(LogLevel.ERROR, `Failed to flush buffered command: ${String(e)}`);
          break;
        }
      }
    }
  }

  isConnected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  addMessageListener(listener: MessageListener) {
    this.messageListeners.push(listener);
  }

  removeMessageListener(listener: MessageListener) {
    this.messageListeners = this.messageListeners.filter((l) => l !== listener);
  }

  get isIdle(): boolean {
    return this.activeRequestCount === 0;
  }

  async getEngineList(force = false): Promise<LanEngineInfo[]> {
    this.activeRequestCount++;
    try {
      if (!force && this.engineListCache && this.engineListCacheTimestamp !== null) {
        const age = Date.now() - this.engineListCacheTimestamp;
        if (age < ENGINE_LIST_CACHE_TTL_MS) {
          return this.engineListCache;
        }
      }

      if (this.pendingEngineListPromise) {
        return this.pendingEngineListPromise;
      }

      const promise = this.fetchEngineList();
      this.pendingEngineListPromise = promise;
      try {
        return await promise;
      } finally {
        this.pendingEngineListPromise = null;
      }
    } finally {
      this.activeRequestCount--;
    }
  }

  private async fetchEngineList(): Promise<LanEngineInfo[]> {
    if (!this.isConnected()) {
      try {
        await this.connect();
      } catch (e) {
        throw new Error(
          `Failed to connect while fetching engine list: ${e instanceof Error ? e.message : String(e)}`,
          {
            cause: e,
          },
        );
      }
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.removeMessageListener(listener);
        reject(new Error("Timeout waiting for engine list"));
      }, 5000);

      const listener = (message: ServerRelayMessage) => {
        if (message.type === "engineList") {
          clearTimeout(timeout);
          this.engineListCache = message.engines;
          this.engineListCacheTimestamp = Date.now();
          resolve(message.engines);
          return true;
        }
        return false;
      };

      this.addMessageListener(listener);
      this.sendRelayMessage({ type: "getEngineList" });
    });
  }

  startEngine(engineId: string) {
    this.sendRelayMessage({ type: "startEngine", engineId });
  }

  stopEngine() {
    this.sendRelayMessage({ type: "stopEngine" });
  }

  readyNewGame() {
    this.sendUsiCommand("usinewgame");
  }

  gameover(result: GameResult) {
    this.sendUsiCommand(`gameover ${result}`);
  }

  setMultiPV(value: number) {
    if (!isValidMultiPV(value)) {
      api.log(LogLevel.WARN, `Invalid MultiPV value blocked: ${value}`);
      return;
    }
    this.sendUsiCommand(`setoption name MultiPV value ${value}`);
  }
}

import { generateSessionId } from "@/renderer/helpers/unique";

const getDiscoveryId = () => {
  return generateSessionId();
};

export const lanDiscoveryEngine = new LanEngine("discovery-" + getDiscoveryId());
