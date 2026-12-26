// @vitest-environment node
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { WebSocket } from "ws";
import {
  decodeServerRelayMessage,
  encodeClientRelayMessage,
  type ClientRelayMessage,
} from "@/common/engine/relay_protocol";
import { t } from "@/common/i18n";
import {
  CONNECTION_PROTECTION_TIMEOUT,
  ENGINE_STOP_TIMEOUT_MS,
  RELAY_READY_TIMEOUT_MS,
} from "@/server/config";
import { resourceRegistry, type ResourceLease } from "@/server/engine/resources";
import { EngineSession } from "@/server/engine/session";
import { EngineState } from "@/server/engine/types";

vi.mock("@/server/database/sqlite", () => ({ saveAnalysisResults: vi.fn() }));

function socket() {
  return Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    send: vi.fn(),
    close: vi.fn(),
    terminate: vi.fn(),
  });
}

function setup() {
  const session = new EngineSession("ready");
  const ws = socket();
  const engine = { write: vi.fn(), close: vi.fn(), destroy: vi.fn() };
  const internal = session as unknown as {
    engineState: EngineState;
    currentEngineId: string;
    engineRun: { handle: typeof engine; resourceLease?: ResourceLease };
    setupEngineHandlers(stream: PassThrough): void;
    onEngineClose(): void;
  };
  internal.engineState = EngineState.WAITING_USIOK;
  internal.currentEngineId = "test";
  internal.engineRun.handle = engine;
  const output = new PassThrough();
  internal.setupEngineHandlers(output);
  session.attach(ws as unknown as WebSocket);
  const send = (message: ClientRelayMessage, target: ReturnType<typeof socket> = ws) => {
    target.emit("message", encodeClientRelayMessage(message));
  };
  const startNextGame = () => {
    output.write("usiok\nreadyok\n");
    send({ type: "usi", command: "usinewgame" });
    engine.write.mockClear();
    ws.send.mockClear();
    send({ type: "usi", command: "usinewgame" });
  };
  const messages = () =>
    ws.send.mock.calls.map(([frame]) => {
      const decoded = decodeServerRelayMessage(frame);
      if (!decoded.ok) throw new Error(decoded.error);
      return decoded.value;
    });
  return { session, ws, engine, internal, output, send, startNextGame, messages };
}

describe("relay readiness deadlines", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    resourceRegistry.resetForTest();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("preserves the caller's startup timeout and reuses startup readiness for the first game", () => {
    const { session, engine, output, send, messages } = setup();
    send({ type: "usi", command: "usinewgame" });
    vi.advanceTimersByTime(RELAY_READY_TIMEOUT_MS + 1);
    expect(session.internalSnapshot.state).toBe(EngineState.WAITING_USIOK);
    output.write("usiok\n");
    expect(session.internalSnapshot.state).toBe(EngineState.WAITING_READYOK);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(RELAY_READY_TIMEOUT_MS + 1);
    expect(engine.close).not.toHaveBeenCalled();
    output.write("readyok\n");
    expect(engine.write.mock.calls.map(([command]) => command)).toEqual([
      "isready\n",
      "usinewgame\n",
    ]);
    expect(session.internalSnapshot.state).toBe(EngineState.READY);
    expect(messages().filter((message) => message.type === "error")).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["usinewgame", "search", "mate search"])(
    "requires fresh readiness after %s, even without a completed game",
    (action) => {
      const { session, engine, output, send } = setup();
      output.write("usiok\nreadyok\n");
      if (action === "usinewgame") {
        send({ type: "usi", command: "usinewgame" });
      } else {
        send({
          type: "search",
          instanceId: session.internalSnapshot.instanceId,
          searchId: 1,
          position: "position startpos",
          go: action === "mate search" ? "go mate infinite" : "go infinite",
        });
        output.write(action === "mate search" ? "checkmate timeout\n" : "bestmove 7g7f\n");
      }
      engine.write.mockClear();

      send({ type: "usi", command: "usinewgame" });
      expect(engine.write).toHaveBeenCalledExactlyOnceWith("isready\n");
      expect(session.internalSnapshot.state).toBe(EngineState.WAITING_READYOK);
      output.write("readyok\n");
      expect(engine.write.mock.calls.map(([line]) => line)).toEqual(["isready\n", "usinewgame\n"]);
      expect(session.internalSnapshot.state).toBe(EngineState.READY);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("updates the search state and position before writing a go command", () => {
    const { session, engine, output, send, messages } = setup();
    output.write("usiok\nreadyok\n");
    const instanceId = session.internalSnapshot.instanceId;
    const position = "position startpos moves 7g7f";
    const go = "go btime 1000 wtime 1000";
    engine.write.mockImplementation((line: string) => {
      if (line !== `${go}\n`) return;
      expect(session.internalSnapshot).toMatchObject({
        state: EngineState.THINKING,
        active: 1,
      });
      expect(
        messages()
          .filter((message) => message.type === "state")
          .at(-1),
      ).toMatchObject({
        state: "thinking",
      });
      // A synchronous engine response must already belong to this search.
      output.write("info depth 10 score cp 20 pv 3c3d\n");
    });

    send({ type: "search", instanceId, searchId: 1, position, go });

    expect(engine.write).toHaveBeenLastCalledWith(`${go}\n`);
    expect(
      messages()
        .filter((message) => message.type === "engineOutput")
        .at(-1),
    ).toEqual({
      type: "engineOutput",
      positionCommand: position,
      output: "info depth 10 score cp 20 pv 3c3d",
      delay: 0,
      instanceId,
      searchId: 1,
    });
  });

  it("closes an unresponsive engine and retains its lease until transport destruction", () => {
    const { session, engine, internal, output, send, startNextGame, messages } = setup();
    resourceRegistry.resetForTest(true, [{ id: "g", name: "G", budget: 4 }]);
    internal.engineRun.resourceLease = resourceRegistry.acquire({ groupId: "g", cost: 4 });
    startNextGame();
    send({
      type: "search",
      instanceId: session.internalSnapshot.instanceId,
      searchId: 1,
      position: "position startpos",
      go: "go infinite",
    });
    expect(engine.write).toHaveBeenCalledExactlyOnceWith("isready\n");
    vi.advanceTimersByTime(RELAY_READY_TIMEOUT_MS - 1);
    expect(engine.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(messages()).toContainEqual({
      type: "error",
      message: `error: ${t.remoteEngineReadyTimedOut}`,
      delay: 0,
    });
    expect(engine.close).toHaveBeenCalledOnce();
    expect(engine.destroy).not.toHaveBeenCalled();
    expect(session.internalSnapshot.state).toBe(EngineState.TERMINATING);
    expect(resourceRegistry.groupSnapshot()[0].used).toBe(4);
    output.write("readyok\nbestmove 7g7f\n");
    expect(engine.write).toHaveBeenCalledExactlyOnceWith("isready\n");
    engine.destroy.mockImplementation(() => {
      expect(resourceRegistry.groupSnapshot()[0].used).toBe(4);
    });
    vi.advanceTimersByTime(ENGINE_STOP_TIMEOUT_MS - 1);
    expect(engine.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(engine.destroy).toHaveBeenCalledOnce();
    expect(session.internalSnapshot.state).toBe(EngineState.STOPPED);
    expect(resourceRegistry.groupSnapshot()[0].used).toBe(0);
    expect(messages()).toContainEqual({ type: "notice", notice: "engineStopped", delay: 0 });
    output.write("readyok\n");
    expect(engine.write).toHaveBeenCalledExactlyOnceWith("isready\n");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the deadline before starting queued commands and searches on readyok", () => {
    const { session, ws, engine, output, send, startNextGame, messages } = setup();
    startNextGame();
    send({
      type: "search",
      instanceId: session.internalSnapshot.instanceId,
      searchId: 1,
      position: "position startpos",
      go: "go infinite",
    });
    vi.advanceTimersByTime(RELAY_READY_TIMEOUT_MS - 1);
    ws.send.mockClear();
    output.write("readyok\n");
    expect(engine.write.mock.calls.map(([command]) => command)).toEqual([
      "isready\n",
      "usinewgame\n",
      "position startpos\n",
      "go infinite\n",
    ]);
    expect(session.internalSnapshot.active).toBe(1);
    expect(
      messages().map((message) => {
        switch (message.type) {
          case "engineOutput":
            return `output:${message.output}`;
          case "state":
            return `state:${message.state}`;
          case "notice":
            return `notice:${message.notice}`;
          case "searchSnapshot":
            return `snapshot:${message.active}`;
          default:
            return message.type;
        }
      }),
    ).toEqual([
      "output:readyok",
      "state:ready",
      "notice:engineReady",
      "state:thinking",
      "snapshot:1",
      "snapshot:1",
    ]);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(RELAY_READY_TIMEOUT_MS + ENGINE_STOP_TIMEOUT_MS);
    expect(engine.close).not.toHaveBeenCalled();
    expect(messages().filter((message) => message.type === "error")).toEqual([]);
  });

  it("preserves a new readiness deadline started while replaying queued commands", () => {
    const { session, engine, internal, output, send, startNextGame } = setup();
    startNextGame();
    send({ type: "usi", command: "usinewgame" });
    vi.advanceTimersByTime(10_000);
    output.write("readyok\n");
    expect(engine.write.mock.calls.map(([command]) => command)).toEqual([
      "isready\n",
      "usinewgame\n",
      "isready\n",
    ]);
    expect(session.internalSnapshot.state).toBe(EngineState.WAITING_READYOK);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(RELAY_READY_TIMEOUT_MS - 1);
    expect(engine.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(engine.close).toHaveBeenCalledOnce();
    internal.onEngineClose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves a queued search's stop until readyok and returns its terminal result", () => {
    const { session, engine, output, send, startNextGame } = setup();
    startNextGame();
    const instanceId = session.internalSnapshot.instanceId;
    send({
      type: "search",
      instanceId,
      searchId: 1,
      position: "position startpos",
      go: "go infinite",
    });
    const stop = () => send({ type: "stopSearch", instanceId, searchId: 1 });
    stop();
    vi.advanceTimersByTime(5000);
    stop();
    expect(engine.write).toHaveBeenCalledExactlyOnceWith("isready\n");
    expect(session.internalSnapshot.active).toBeNull();
    output.write("readyok\n");
    expect(engine.write.mock.calls.map(([command]) => command)).toEqual([
      "isready\n",
      "usinewgame\n",
      "position startpos\n",
      "go infinite\n",
      "stop\n",
    ]);
    expect(session.internalSnapshot.state).toBe(EngineState.STOPPING_SEARCH);
    expect(session.internalSnapshot.active).toBe(1);
    vi.advanceTimersByTime(4000);
    stop();
    vi.advanceTimersByTime(ENGINE_STOP_TIMEOUT_MS - 4001);
    expect(engine.close).not.toHaveBeenCalled();
    output.write("bestmove 7g7f\n");
    expect(session.internalSnapshot.terminal?.searchId).toBe(1);
    expect(session.internalSnapshot.cancelled).toBe(0);
    expect(session.internalSnapshot.state).toBe(EngineState.READY);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["replace", "cancel"] as const)(
    "does not carry a queued stop into the next search after %s",
    (action) => {
      const { session, engine, output, send, startNextGame } = setup();
      startNextGame();
      const instanceId = session.internalSnapshot.instanceId;
      const search = (searchId: number) =>
        send({
          type: "search",
          instanceId,
          searchId,
          position: "position startpos",
          go: "go infinite",
        });
      search(1);
      send({ type: "stopSearch", instanceId, searchId: 1 });
      if (action === "cancel") send({ type: "cancelSearch", instanceId, through: 1 });
      else search(2);
      output.write("readyok\n");
      if (action === "cancel") {
        expect(session.internalSnapshot.active).toBeNull();
        expect(session.internalSnapshot.settled).toBe(1);
        expect(engine.write).not.toHaveBeenCalledWith("go infinite\n");
        search(2);
      }
      expect(session.internalSnapshot.active).toBe(2);
      expect(engine.write).not.toHaveBeenCalledWith("stop\n");
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("ignores stale identities when stopping a queued search", () => {
    const { session, engine, output, send, startNextGame } = setup();
    startNextGame();
    const instanceId = session.internalSnapshot.instanceId;
    send({
      type: "search",
      instanceId,
      searchId: 1,
      position: "position startpos",
      go: "go infinite",
    });
    send({ type: "stopSearch", instanceId: "other-instance", searchId: 1 });
    send({ type: "stopSearch", instanceId, searchId: 2 });
    output.write("readyok\n");
    expect(session.internalSnapshot.active).toBe(1);
    expect(engine.write).not.toHaveBeenCalledWith("stop\n");
  });

  it("starts the stop deadline only when a queued stop reaches the engine", () => {
    const { session, engine, output, send, startNextGame } = setup();
    startNextGame();
    const instanceId = session.internalSnapshot.instanceId;
    send({
      type: "search",
      instanceId,
      searchId: 1,
      position: "position startpos",
      go: "go infinite",
    });
    send({ type: "stopSearch", instanceId, searchId: 1 });
    vi.advanceTimersByTime(ENGINE_STOP_TIMEOUT_MS + 1);
    expect(engine.close).not.toHaveBeenCalled();
    output.write("readyok\n");
    vi.advanceTimersByTime(ENGINE_STOP_TIMEOUT_MS - 1);
    send({ type: "stopSearch", instanceId, searchId: 1 });
    expect(engine.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(engine.close).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "keeps the original deadline across browser disconnection (reattach: %s)",
    (reattach) => {
      const { session, ws, engine, send, startNextGame } = setup();
      startNextGame();
      vi.advanceTimersByTime(10_000);
      ws.readyState = WebSocket.CLOSED;
      ws.emit("close");
      if (reattach) {
        const replacement = socket();
        session.attach(replacement as unknown as WebSocket);
        send({ type: "startEngine", engineId: "test" }, replacement);
        send({ type: "usi", command: "usinewgame" }, replacement);
      }
      vi.advanceTimersByTime(RELAY_READY_TIMEOUT_MS - 10_001);
      expect(engine.close).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(engine.close).toHaveBeenCalledOnce();
      expect(engine.write).toHaveBeenCalledExactlyOnceWith("isready\n");
      vi.advanceTimersByTime(CONNECTION_PROTECTION_TIMEOUT + ENGINE_STOP_TIMEOUT_MS);
      expect(engine.close).toHaveBeenCalledOnce();
      expect(engine.destroy).toHaveBeenCalledOnce();
      expect(session.internalSnapshot.state).toBe(EngineState.STOPPED);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["stopEngine", "engine exit", "wrapper error"])(
    "clears the readiness deadline on %s",
    (reason) => {
      const { session, engine, internal, output, send, startNextGame, messages } = setup();
      startNextGame();
      vi.advanceTimersByTime(5000);
      if (reason === "stopEngine") send({ type: "stopEngine" });
      else if (reason === "engine exit") internal.onEngineClose();
      else output.write("WRAPPER_ERROR: Relay failed\n");
      expect(vi.getTimerCount()).toBe(reason === "engine exit" ? 0 : 1);
      const errors = messages().filter((message) => message.type === "error");
      vi.advanceTimersByTime(RELAY_READY_TIMEOUT_MS + ENGINE_STOP_TIMEOUT_MS);
      expect(session.internalSnapshot.state).toBe(EngineState.STOPPED);
      expect(messages().filter((message) => message.type === "error")).toEqual(errors);
      expect(engine.write).toHaveBeenCalledExactlyOnceWith("isready\n");
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
