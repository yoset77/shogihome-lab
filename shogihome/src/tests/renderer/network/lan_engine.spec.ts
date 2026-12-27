import { LanEngine } from "@/renderer/network/lan_engine";
import { isActiveLanPlayerSession, LanPlayer } from "@/renderer/players/lan_player";
import { vi, describe, it, expect, beforeEach, afterEach, type Mock } from "vitest";
import { LogLevel } from "@/common/log";
import api from "@/renderer/ipc/api";
import { searchSnapshot } from "@/tests/helpers/engine_relay";
import {
  encodeSessionRelayMessage,
  type RelayControlCommand,
} from "@/common/engine/relay_protocol";

interface MockWebSocket {
  readyState: number;
  send: Mock<(data: string) => void>;
  close: Mock<() => void>;
  onopen: (() => void) | null;
  onerror: ((err: Error) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
}

describe("LanEngine", () => {
  let mockWs: MockWebSocket;

  const installWebSocketSequence = (...sockets: MockWebSocket[]) => {
    let index = 0;
    const MockWS = vi.fn().mockImplementation(function () {
      return sockets[index++] ?? sockets.at(-1);
    });
    Object.assign(MockWS, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    global.WebSocket = MockWS as unknown as typeof WebSocket;
    return MockWS;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockWs = {
      readyState: 0, // CONNECTING
      send: vi.fn(),
      close: vi.fn(),
      onopen: null,
      onerror: null,
      onclose: null,
      onmessage: null,
    };
    // Mock WebSocket globally
    const MockWS = vi.fn().mockImplementation(function () {
      return mockWs;
    });
    Object.assign(MockWS, {
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
    });
    global.WebSocket = MockWS as unknown as typeof WebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should reject connect() on timeout", async () => {
    const engine = new LanEngine("test-session");
    const promise = engine.connect();

    const expectPromise = expect(promise).rejects.toThrow("WebSocket connection timeout");

    await vi.advanceTimersByTimeAsync(11000);

    await expectPromise;
    expect(mockWs.close).toHaveBeenCalled();

    engine.disconnect();
    // Ensure all timers are cleared to avoid unhandled rejection in subsequent tests
    await vi.runAllTimersAsync();
  });

  it("should schedule reconnect after connection timeout", async () => {
    const engine = new LanEngine("test-session");
    const scheduleReconnectSpy = vi.spyOn(
      engine as unknown as { scheduleReconnect: () => void },
      "scheduleReconnect",
    );
    const promise = engine.connect();
    promise.catch(() => {});

    await vi.advanceTimersByTimeAsync(11000);
    // タイムアウト後に scheduleReconnect が呼ばれること
    expect(scheduleReconnectSpy).toHaveBeenCalled();
    engine.disconnect();
    await vi.runAllTimersAsync();
  });

  it("should not destroy new connection when stale timeout fires", async () => {
    let mockWs2: MockWebSocket | undefined;
    let callCount = 0;
    const MockWS = vi.fn().mockImplementation(function () {
      callCount++;
      if (callCount === 1) return mockWs; // ws1（タイムアウトする接続）
      mockWs2 = {
        readyState: 0,
        send: vi.fn(),
        close: vi.fn(),
        onopen: null,
        onerror: null,
        onclose: null,
        onmessage: null,
      };
      return mockWs2;
    });
    Object.assign(MockWS, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    global.WebSocket = MockWS as unknown as typeof WebSocket;

    const engine = new LanEngine("test-session");

    // ws1 で接続開始
    const p1 = engine.connect();
    p1.catch(() => {});

    // 10秒以内に disconnect → reconnect
    engine.disconnect();
    const p2 = engine.connect();
    // ws2 が開く
    mockWs2!.readyState = 1;
    if (mockWs2!.onopen) mockWs2!.onopen();
    await p2; // ws2 は正常接続

    // ws1 の stale タイムアウトが発火しても ws2 は無傷
    await vi.advanceTimersByTimeAsync(11000);

    expect((engine as unknown as { ws: unknown }).ws).toBe(mockWs2);
    expect(mockWs2!.close).not.toHaveBeenCalled(); // ws2 は close されない

    engine.disconnect();
    await vi.runAllTimersAsync();
  });

  it("should reject connect() on connection error", async () => {
    const engine = new LanEngine("test-session");
    const scheduleReconnectSpy = vi.spyOn(
      engine as unknown as { scheduleReconnect: () => void },
      "scheduleReconnect",
    );
    const promise = engine.connect();

    const expectPromise = expect(promise).rejects.toThrow("WebSocket connection error");

    if (mockWs.onerror) {
      mockWs.onerror(new Error("Network Error"));
    }

    await expectPromise;
    expect((engine as unknown as { ws: MockWebSocket | null }).ws).toBeNull();
    expect(mockWs.close).toHaveBeenCalled();
    expect(scheduleReconnectSpy).toHaveBeenCalled();
  });

  it("should flush command queue and close socket on disconnect", async () => {
    const engine = new LanEngine("test-session");

    // Simulate connection
    const connectPromise = engine.connect();
    mockWs.readyState = 1; // OPEN
    if (mockWs.onopen) mockWs.onopen();
    await connectPromise;

    const log = vi.spyOn(api, "log").mockImplementation(() => {});
    try {
      mockWs.send.mockImplementationOnce(() => {
        throw new Error("Send failed");
      });
      engine.sendUsiCommand("usinewgame");
      engine.disconnect();

      expect(log.mock.calls).toEqual([
        [LogLevel.WARN, "Failed to send relay command, buffering: Error: Send failed"],
      ]);
      expect(mockWs.send.mock.calls).toEqual([["usinewgame"], ["usinewgame"]]);
      expect(mockWs.close).toHaveBeenCalled();
      expect((engine as unknown as { ws: MockWebSocket | null }).ws).toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  it("should block invalid outbound USI commands", async () => {
    const engine = new LanEngine("test-session");
    const connectPromise = engine.connect();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connectPromise;

    engine.sendUsiCommand("setoption name USI_Hash value 1024" as RelayControlCommand);

    expect(mockWs.send).not.toHaveBeenCalledWith("setoption name USI_Hash value 1024");
  });

  it("keeps ordinary USI control commands separate from identified searches", async () => {
    const engine = new LanEngine("test-session");
    const connect = engine.connect();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connect;

    engine.readyNewGame();
    engine.setMultiPV(3);
    for (const value of [-1, 0, 11, NaN]) engine.setMultiPV(value);
    // Raw USI beyond usinewgame/MultiPV is not forwarded over the public relay.
    engine.sendUsiCommand("gameover draw" as RelayControlCommand);
    engine.sendUsiCommand("position startpos" as RelayControlCommand);

    expect(mockWs.send.mock.calls.map(([command]) => command)).toEqual([
      "usinewgame",
      "setoption name MultiPV value 3",
    ]);
    engine.disconnect();
  });

  it("sends stop_engine on pagehide only when an engine was started", async () => {
    const engine = new LanEngine("test-session");
    const connect = engine.connect();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connect;

    engine.startEngine("test-engine");
    mockWs.send.mockClear();

    window.dispatchEvent(new Event("pagehide"));

    expect(mockWs.send.mock.calls.map(([command]) => command)).toEqual(["stop_engine"]);
    expect(mockWs.close).toHaveBeenCalled();
  });

  it("does not send stop_engine on pagehide when no engine was started", async () => {
    const engine = new LanEngine("test-session");
    const connect = engine.connect();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connect;
    mockWs.send.mockClear();

    window.dispatchEvent(new Event("pagehide"));

    expect(mockWs.send).not.toHaveBeenCalled();
    expect(mockWs.close).toHaveBeenCalled();
  });

  it.each([false, true])(
    "does not reconnect or stop the engine again on termination after pagehide (wait: %s)",
    async (waitForStopped) => {
      const engine = new LanEngine("test-session");
      const connect = engine.connect();
      mockWs.readyState = WebSocket.OPEN;
      mockWs.onopen?.();
      await connect;
      engine.startEngine("test-engine");
      mockWs.send.mockClear();
      mockWs.close.mockClear();

      window.dispatchEvent(new Event("pagehide"));
      const socketCount = vi.mocked(WebSocket).mock.calls.length;

      await expect(engine.terminateEngine(waitForStopped)).resolves.toBe(false);
      expect(mockWs.send.mock.calls.map(([command]) => command)).toEqual(["stop_engine"]);
      expect(mockWs.close).toHaveBeenCalledOnce();
      expect(vi.mocked(WebSocket).mock.calls.length).toBe(socketCount);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("drops buffered commands on pagehide without flushing or reconnecting", async () => {
    const engine = new LanEngine("test-session");
    const connect = engine.connect();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connect;

    // Lose the socket, then buffer a start that must never be flushed after pagehide.
    mockWs.readyState = 3;
    engine.startEngine("test-engine");
    mockWs.send.mockClear();

    window.dispatchEvent(new Event("pagehide"));
    expect(mockWs.send).not.toHaveBeenCalled();

    const socketCount = vi.mocked(WebSocket).mock.calls.length;
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.mocked(WebSocket).mock.calls.length).toBe(socketCount);
    engine.disconnect();
  });

  it("holds identified commands until a snapshot and sends cancellation before search and stop", async () => {
    const engine = new LanEngine("test-session");
    const connect = engine.connect();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connect;
    const cancellation = { type: "cancelSearch", instanceId: "test-instance", through: 1 } as const;
    const search = {
      type: "search",
      instanceId: "test-instance",
      searchId: 2,
      position: "position startpos",
      go: "go infinite",
    } as const;
    const stop = { type: "stopSearch", instanceId: "test-instance", searchId: 2 } as const;

    engine.cancelSearch(cancellation);
    engine.sendSearch(search);
    engine.stopSearch(stop);
    mockWs.onmessage?.({ data: JSON.stringify({ state: "ready", engineId: "test-engine" }) });
    expect(mockWs.send).not.toHaveBeenCalled();
    mockWs.onmessage?.({ data: JSON.stringify(searchSnapshot()) });

    expect(mockWs.send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([
      cancellation,
      search,
      stop,
    ]);
    engine.disconnect();
  });

  it.each(["unaccepted", "active", "terminal"])(
    "reconciles a pending stop with a fresh %s snapshot after reconnect",
    async (phase) => {
      const oldWs = mockWs;
      const newWs: MockWebSocket = { ...mockWs, send: vi.fn(), close: vi.fn() };
      installWebSocketSequence(oldWs, newWs);
      const engine = new LanEngine("test-session");
      const messages = vi.fn();
      const connect = engine.connect(messages);
      oldWs.readyState = 1;
      oldWs.onopen?.();
      await connect;
      oldWs.onmessage?.({ data: JSON.stringify(searchSnapshot({ revision: 2 })) });
      const search = {
        type: "search",
        instanceId: "test-instance",
        searchId: 1,
        position: "position startpos",
        go: "go infinite",
      } as const;
      const stop = { type: "stopSearch", instanceId: "test-instance", searchId: 1 } as const;
      engine.sendSearch(search);
      engine.stopSearch(stop);
      (engine as unknown as { onVisibilityChange(): void }).onVisibilityChange();
      newWs.readyState = 1;
      newWs.onopen?.();
      messages.mockClear();

      for (const revision of [2, 1]) {
        newWs.onmessage?.({ data: JSON.stringify(searchSnapshot({ revision })) });
        expect(newWs.send).not.toHaveBeenCalled();
        expect(messages).not.toHaveBeenCalled();
      }
      newWs.onmessage?.({
        data: JSON.stringify(
          searchSnapshot({
            revision: 3,
            accepted: phase === "unaccepted" ? 0 : 1,
            active: phase === "active" ? 1 : null,
            terminal:
              phase === "terminal"
                ? { searchId: 1, position: search.position, output: "bestmove 7g7f", delay: 1000 }
                : null,
          }),
        ),
      });

      expect(newWs.send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual(
        phase === "unaccepted" ? [search, stop] : phase === "active" ? [stop] : [],
      );
      expect(messages).toHaveBeenCalledOnce();
      engine.disconnect();
    },
  );

  it("should drop invalid outbound relay messages without buffering them", async () => {
    const engine = new LanEngine("test-session");
    const connectPromise = engine.connect();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connectPromise;

    expect(() => engine.startEngine("invalid engine id")).not.toThrow();
    expect(() =>
      (
        engine as unknown as {
          sendRelayMessage: (message: unknown) => void;
        }
      ).sendRelayMessage({ type: "future" }),
    ).not.toThrow();

    expect(mockWs.send).not.toHaveBeenCalled();
    expect((engine as unknown as { commandQueue: unknown[] }).commandQueue).toEqual([]);
  });

  it.each([null, undefined, 1, {}])(
    "should drop a runtime-invalid USI command without throwing: %j",
    (command) => {
      const engine = new LanEngine("test-session");
      const sendUsiCommand = engine.sendUsiCommand as unknown as (command: unknown) => void;

      expect(() => sendUsiCommand.call(engine, command)).not.toThrow();
      expect((engine as unknown as { commandQueue: unknown[] }).commandQueue).toEqual([]);
    },
  );

  it("should warn and drop malformed frames while keeping the connection usable", async () => {
    const engine = new LanEngine("test-session");
    const onMessage = vi.fn();
    const listener = vi.fn(() => false);
    engine.addMessageListener(listener);
    const connectPromise = engine.connect(onMessage);
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connectPromise;

    mockWs.onmessage?.({ data: "{" });
    mockWs.onmessage?.({ data: JSON.stringify({ state: "ready" }) });

    expect(onMessage).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(mockWs.close).not.toHaveBeenCalled();

    mockWs.onmessage?.({
      data: JSON.stringify({ state: "ready", engineId: "test-engine" }),
    });

    expect(onMessage).toHaveBeenCalledWith({
      type: "state",
      state: "ready",
      engineId: "test-engine",
    });
    expect(listener).toHaveBeenCalledOnce();
  });

  it("should cache only a validated engine list", async () => {
    const engine = new LanEngine("test-session");
    const connectPromise = engine.connect();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connectPromise;

    const listPromise = engine.getEngineList();
    mockWs.onmessage?.({
      data: JSON.stringify({
        engineList: [{ id: "engine-1", name: "Engine", type: ["invalid"] }],
      }),
    });
    mockWs.onmessage?.({
      data: JSON.stringify({
        engineList: [{ id: "engine-1", name: "Engine", type: ["game"] }],
      }),
    });

    await expect(listPromise).resolves.toEqual([
      { id: "engine-1", name: "Engine", type: ["game"] },
    ]);
  });

  it("should remove all listeners before closing socket on disconnect", async () => {
    const engine = new LanEngine("test-session");

    // Start connecting
    const connectPromise = engine.connect();
    // Suppress unhandled rejection since connect() will reject when we close the socket or timeout
    connectPromise.catch(() => {});

    // Before connection establishes, they should be set
    expect(mockWs.onopen).not.toBeNull();
    expect(mockWs.onmessage).not.toBeNull();
    expect(mockWs.onerror).not.toBeNull();
    expect(mockWs.onclose).not.toBeNull();

    engine.disconnect();

    // They should be nullified
    expect(mockWs.onopen).toBeNull();
    expect(mockWs.onmessage).toBeNull();
    expect(mockWs.onerror).toBeNull();
    expect(mockWs.onclose).toBeNull();
    expect(mockWs.close).toHaveBeenCalled();
  });

  it("detaches retired socket handlers and ignores captured messages without extending the heartbeat", async () => {
    const oldWs = mockWs;
    const newWs: MockWebSocket = {
      readyState: 0,
      send: vi.fn(),
      close: vi.fn(),
      onopen: null,
      onerror: null,
      onclose: null,
      onmessage: null,
    };
    installWebSocketSequence(oldWs, newWs);

    const engine = new LanEngine("test-session");
    const onMessageHandler = vi.fn();
    const messageListener = vi.fn(() => false);
    engine.addMessageListener(messageListener);
    const connectPromise = engine.connect(onMessageHandler);

    oldWs.readyState = 1;
    oldWs.onopen?.();
    await connectPromise;
    const oldOnMessage = oldWs.onmessage!;

    const originalVisibilityState = document.visibilityState;
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    });

    try {
      (engine as unknown as { onVisibilityChange(): void }).onVisibilityChange();
      expect(oldWs.onopen).toBeNull();
      expect(oldWs.onmessage).toBeNull();
      expect(oldWs.onerror).toBeNull();
      expect(oldWs.onclose).toBeNull();
      expect(oldWs.close).toHaveBeenCalledOnce();

      newWs.readyState = 1;
      newWs.onopen?.();
      newWs.onmessage?.({ data: JSON.stringify({ state: "ready", engineId: "test-engine" }) });
      expect(onMessageHandler).toHaveBeenCalledOnce();
      expect(messageListener).toHaveBeenCalledOnce();
      onMessageHandler.mockClear();
      messageListener.mockClear();
      await vi.advanceTimersByTimeAsync(6000);
      expect(newWs.send).toHaveBeenCalledWith("ping");
      expect(newWs.close).not.toHaveBeenCalled();

      // Invoke callbacks already queued before the old socket was detached.
      const inFlightMessages = [
        { state: "thinking", engineId: "test-engine" },
        { error: "stale error" },
        { info: "pong" },
        { engineList: [] },
        searchSnapshot(),
        ...["info depth 10", "bestmove 7g7f", "checkmate nomate"].map((info) => ({
          instanceId: "test-instance",
          searchId: 1,
          sfen: "position startpos",
          info,
        })),
      ];
      for (const message of inFlightMessages) {
        oldOnMessage({ data: JSON.stringify(message) });
      }

      expect(onMessageHandler).not.toHaveBeenCalled();
      expect(messageListener).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5999);
      expect(newWs.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(newWs.close).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(document, "visibilityState", {
        value: originalVisibilityState,
        writable: true,
        configurable: true,
      });
      engine.disconnect();
    }
  });

  it("should keep the transport connected while refreshing after a visibility change", async () => {
    const oldWs = mockWs;
    const newWs: MockWebSocket = {
      readyState: 0,
      send: vi.fn(),
      close: vi.fn(),
      onopen: null,
      onerror: null,
      onclose: null,
      onmessage: null,
    };
    installWebSocketSequence(oldWs, newWs);

    const engine = new LanEngine("test-session");
    const statuses: string[] = [];
    engine.subscribeStatus((status) => statuses.push(status));
    const connectPromise = engine.connect();
    oldWs.readyState = WebSocket.OPEN;
    oldWs.onopen?.();
    await connectPromise;
    statuses.length = 0;

    const originalVisibilityState = document.visibilityState;
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    });
    const onVisibilityChange = (engine as unknown as { onVisibilityChange: () => void })
      .onVisibilityChange;
    onVisibilityChange();

    expect(statuses).toEqual(["connecting"]);
    newWs.readyState = WebSocket.OPEN;
    newWs.onopen?.();
    expect(statuses).toEqual(["connecting", "connected"]);

    Object.defineProperty(document, "visibilityState", {
      value: originalVisibilityState,
      writable: true,
      configurable: true,
    });
    engine.disconnect();
  });

  it("should not replace a websocket that is still connecting on visibility change", () => {
    const MockWS = installWebSocketSequence(mockWs);
    const engine = new LanEngine("test-session");
    engine.connect().catch(() => {});
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    });

    (engine as unknown as { onVisibilityChange: () => void }).onVisibilityChange();

    expect(MockWS).toHaveBeenCalledTimes(1);
    expect(mockWs.close).not.toHaveBeenCalled();
  });

  it("should reset reconnect backoff when returning to the foreground", async () => {
    const retryWs: MockWebSocket = {
      readyState: 0,
      send: vi.fn(),
      close: vi.fn(),
      onopen: null,
      onerror: null,
      onclose: null,
      onmessage: null,
    };
    const MockWS = installWebSocketSequence(mockWs, retryWs);
    const engine = new LanEngine("test-session");
    engine.connect().catch(() => {});
    (engine as unknown as { reconnectAttempts: number }).reconnectAttempts = 5;

    const originalVisibilityState = document.visibilityState;
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    });
    (engine as unknown as { onVisibilityChange: () => void }).onVisibilityChange();

    await vi.advanceTimersByTimeAsync(10000);
    expect(MockWS).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(MockWS).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockWS).toHaveBeenCalledTimes(2);

    Object.defineProperty(document, "visibilityState", {
      value: originalVisibilityState,
      writable: true,
      configurable: true,
    });
    engine.disconnect();
  });

  it("should not let an old heartbeat timeout close the replacement socket", async () => {
    const oldWs = mockWs;
    const newWs: MockWebSocket = {
      readyState: 0,
      send: vi.fn(),
      close: vi.fn(),
      onopen: null,
      onerror: null,
      onclose: null,
      onmessage: null,
    };
    installWebSocketSequence(oldWs, newWs);
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const engine = new LanEngine("test-session");
    const connectPromise = engine.connect();
    oldWs.readyState = 1;
    oldWs.onopen?.();
    await connectPromise;
    await vi.advanceTimersByTimeAsync(6000);
    expect(oldWs.send).toHaveBeenCalledWith("ping");
    const oldPongTimeout = setTimeoutSpy.mock.calls.findLast(([, delay]) => delay === 6000)?.[0];
    expect(oldPongTimeout).toBeTypeOf("function");

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    });
    (engine as unknown as { onVisibilityChange: () => void }).onVisibilityChange();
    newWs.readyState = 1;
    newWs.onopen?.();
    if (typeof oldPongTimeout === "function") {
      oldPongTimeout();
    }

    expect(newWs.close).not.toHaveBeenCalled();
  });

  it("should schedule reconnect when socket closes before onopen", async () => {
    const engine = new LanEngine("test-session");

    // Start connecting
    const connectPromise = engine.connect();
    connectPromise.catch(() => {}); // ignore rejection

    const scheduleReconnectSpy = vi.spyOn(
      engine as unknown as { scheduleReconnect: () => void },
      "scheduleReconnect",
    );

    // Close before open
    if (mockWs.onclose) {
      mockWs.onclose(new CloseEvent("close", { code: 1006, reason: "abnormal closure" }));
    }

    expect(scheduleReconnectSpy).toHaveBeenCalled();
  });

  it.each([
    { code: 1000, reason: "Session terminated", wasClean: true, warn: false },
    { code: 1008, reason: "Relay rate limit exceeded", wasClean: true, warn: true },
    { code: 1000, reason: "", wasClean: false, warn: true },
  ])("checks the close log for $code (wasClean=$wasClean)", async (close) => {
    const { code, reason, wasClean, warn } = close;
    const log = vi.spyOn(api, "log").mockImplementation(() => {});
    const engine = new LanEngine("test-session");
    try {
      const connectPromise = engine.connect();
      mockWs.readyState = WebSocket.OPEN;
      mockWs.onopen?.();
      await connectPromise;

      mockWs.readyState = WebSocket.CLOSED;
      mockWs.onclose?.(new CloseEvent("close", { code, reason, wasClean }));

      const message = `WebSocket connection closed: code=${code} reason=${reason}`;
      expect(log.mock.calls).toEqual(warn ? [[LogLevel.WARN, message]] : []);
      expect(engine.status).toBe("disconnected");
    } finally {
      engine.disconnect();
      log.mockRestore();
    }
  });

  it("should send stop_engine before disconnecting a connected engine", async () => {
    const engine = new LanEngine("test-session");
    const connectPromise = engine.connect();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await connectPromise;

    await engine.terminateEngine();

    expect(mockWs.send).toHaveBeenCalledWith("stop_engine");
    expect(mockWs.close).toHaveBeenCalled();
  });

  it("should reconnect to send stop_engine for explicit termination", async () => {
    const engine = new LanEngine("test-session");

    const terminatePromise = engine.terminateEngine();
    mockWs.readyState = 1;
    mockWs.onopen?.();
    await terminatePromise;

    expect(mockWs.send).toHaveBeenCalledWith("stop_engine");
    expect(mockWs.close).toHaveBeenCalled();
  });

  it("should wait for an existing connecting socket before explicit termination", async () => {
    const engine = new LanEngine("test-session");
    const connectPromise = engine.connect();
    connectPromise.catch(() => {});

    const terminatePromise = engine.terminateEngine();
    await vi.advanceTimersByTimeAsync(100);

    expect(mockWs.send).not.toHaveBeenCalledWith("stop_engine");

    mockWs.readyState = 1;
    mockWs.onopen?.();
    await terminatePromise;
    await connectPromise;

    expect(mockWs.send).toHaveBeenCalledWith("stop_engine");
    expect(mockWs.close).toHaveBeenCalled();
  });

  it("should cap explicit termination reconnect wait at 3 seconds", async () => {
    const engine = new LanEngine("test-session");
    const terminatePromise = engine.terminateEngine();

    await vi.advanceTimersByTimeAsync(3000);
    await terminatePromise;

    expect(mockWs.send).not.toHaveBeenCalledWith("stop_engine");
    expect(mockWs.close).toHaveBeenCalled();
  });

  it("should cap explicit termination wait if connect does not set a socket", async () => {
    const engine = new LanEngine("test-session");
    vi.spyOn(engine, "connect").mockImplementation(() => new Promise(() => {}));

    const terminatePromise = engine.terminateEngine();
    await vi.advanceTimersByTimeAsync(3000);
    await terminatePromise;

    expect(mockWs.send).not.toHaveBeenCalledWith("stop_engine");
  });

  it("cancels a player before WebSocket open without sending start_engine or reconnecting", async () => {
    const player = new LanPlayer("cancel-before-open", "test-engine", "Test Engine");
    const launch = expect(player.launch()).rejects.toThrow("WebSocket connection cancelled");
    const lateOpen = mockWs.onopen!;

    await player.close(true);
    await launch;
    lateOpen();

    expect(mockWs.close).toHaveBeenCalledOnce();
    expect(mockWs.send).not.toHaveBeenCalled();
    expect(WebSocket).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores readiness after cancellation and waits for the server to stop the engine", async () => {
    const player = new LanPlayer("cancel-during-launch", "test-engine", "Test Engine");
    const launched = expect(player.launch()).rejects.toThrow();
    mockWs.readyState = WebSocket.OPEN;
    mockWs.onopen!();
    await Promise.resolve();
    expect(mockWs.send).toHaveBeenLastCalledWith("start_engine test-engine");

    const closed = player.close(true);
    await launched;
    expect(mockWs.send).toHaveBeenLastCalledWith("stop_engine");
    mockWs.onmessage!({ data: JSON.stringify({ state: "ready", engineId: "test-engine" }) });
    mockWs.onmessage!({ data: JSON.stringify(searchSnapshot()) });
    await vi.advanceTimersByTimeAsync(7000);
    expect(isActiveLanPlayerSession(player.sessionID)).toBe(false);
    expect(mockWs.send).toHaveBeenLastCalledWith("stop_engine");
    expect(mockWs.close).not.toHaveBeenCalled();

    mockWs.onmessage!({
      data: encodeSessionRelayMessage({ type: "notice", notice: "engineStopped" }, 0),
    });
    await closed;
    expect(mockWs.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips the stop-confirmation wait when start_engine was never delivered", async () => {
    const engine = new LanEngine("test-session");
    const connection = engine.connect();
    engine.startEngine("test"); // buffered while the socket is still connecting
    expect(mockWs.send).not.toHaveBeenCalled();

    const cancellation = engine.terminateEngine(true);
    mockWs.readyState = WebSocket.OPEN;
    mockWs.onopen!();
    await connection;
    await expect(cancellation).resolves.toBe(false);
    expect(mockWs.send).toHaveBeenCalledExactlyOnceWith("stop_engine");
    expect(mockWs.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops buffered commands when reconnecting to cancel a startup", async () => {
    const replacement = { ...mockWs, send: vi.fn(), close: vi.fn() };
    installWebSocketSequence(mockWs, replacement);
    const engine = new LanEngine("test-session");
    const connection = engine.connect();
    mockWs.readyState = WebSocket.OPEN;
    mockWs.onopen!();
    await connection;
    engine.startEngine("test");
    mockWs.readyState = WebSocket.CLOSED;
    mockWs.onclose!(new CloseEvent("close"));
    engine.readyNewGame();

    const cancellation = engine.terminateEngine(true);
    replacement.readyState = WebSocket.OPEN;
    replacement.onopen!();
    await Promise.resolve();
    expect(replacement.send).toHaveBeenCalledExactlyOnceWith("stop_engine");
    replacement.onmessage!({
      data: encodeSessionRelayMessage({ type: "notice", notice: "engineStopped" }, 0),
    });
    await expect(cancellation).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses a fresh relay session after an unconfirmed stop", async () => {
    const replacement = { ...mockWs, send: vi.fn(), close: vi.fn() };
    const wsFactory = installWebSocketSequence(mockWs, replacement);
    const player = new LanPlayer("cancel-without-ack", "test-engine", "Test Engine");
    const launched = expect(player.launch()).rejects.toThrow();
    mockWs.readyState = WebSocket.OPEN;
    mockWs.onopen!();
    await Promise.resolve();

    const closed = player.close(true);
    await launched;
    await vi.advanceTimersByTimeAsync(11_000);
    await closed;
    expect(vi.getTimerCount()).toBe(0);

    const nextPlayer = new LanPlayer("cancel-without-ack", "test-engine", "Test Engine");
    const nextLaunch = nextPlayer.launch();
    expect(wsFactory.mock.calls[1][0]).not.toBe(wsFactory.mock.calls[0][0]);
    replacement.readyState = WebSocket.OPEN;
    replacement.onopen!();
    await Promise.resolve();
    replacement.onmessage!({ data: JSON.stringify({ state: "ready", engineId: "test-engine" }) });
    replacement.onmessage!({ data: JSON.stringify(searchSnapshot()) });
    await nextLaunch;
    expect(isActiveLanPlayerSession(nextPlayer.sessionID)).toBe(true);
    await nextPlayer.close();
  });
});
