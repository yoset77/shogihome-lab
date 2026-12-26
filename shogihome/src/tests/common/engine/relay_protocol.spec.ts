import {
  decodeClientRelayMessage,
  decodeEngineDocument,
  decodeInternalEngineMessage,
  decodeLanEngineInfo,
  decodeServerRelayMessage,
  encodeClientRelayMessage,
  encodeEngineListRelayMessage,
  encodeSessionRelayMessage,
  isValidMultiPV,
  type ClientRelayMessage,
  type InternalEngineMessage,
  type SessionRelayPayload,
} from "@/common/engine/relay_protocol";

describe("engine relay protocol", () => {
  describe("MultiPV validation", () => {
    it.each([1, 3, 10])("accepts count %i", (value) => {
      expect(isValidMultiPV(value)).toBe(true);
      expect(decodeClientRelayMessage(`setoption name MultiPV value ${value}`).ok).toBe(true);
    });

    it.each([undefined, null, "", "3", true, 0, -1, 1.5, 11, NaN, Infinity])(
      "rejects invalid count %s",
      (value) => expect(isValidMultiPV(value)).toBe(false),
    );
  });

  describe("server messages", () => {
    it.each([
      [
        { state: "ready", engineId: "engine-1", delay: 3 },
        { type: "state", state: "ready", engineId: "engine-1", delay: 3 },
      ],
      [
        { state: "uninitialized", engineId: null },
        { type: "state", state: "uninitialized", engineId: null },
      ],
      [
        { state: "starting", engineId: "engine-1" },
        { type: "state", state: "starting", engineId: "engine-1" },
      ],
      [
        { sfen: "position startpos", info: "bestmove 7g7f", delay: 4 },
        {
          type: "engineOutput",
          positionCommand: "position startpos",
          output: "bestmove 7g7f",
          delay: 4,
        },
      ],
      [
        { sfen: null, info: "usiok", delay: 0 },
        { type: "engineOutput", positionCommand: null, output: "usiok", delay: 0 },
      ],
      [
        { info: "pong", delay: 1 },
        { type: "notice", notice: "pong", delay: 1 },
      ],
      [
        { info: "info: engine is ready", delay: 2 },
        { type: "notice", notice: "engineReady", delay: 2 },
      ],
      [
        { info: "info: engine stopped", delay: 2 },
        { type: "notice", notice: "engineStopped", delay: 2 },
      ],
      [
        { error: "error: failed", delay: 5 },
        { type: "error", message: "error: failed", delay: 5 },
      ],
      [
        {
          engineList: [{ id: "engine-1", name: "Engine 1", type: ["game", "research", "mate"] }],
        },
        {
          type: "engineList",
          engines: [{ id: "engine-1", name: "Engine 1", type: ["game", "research", "mate"] }],
        },
      ],
    ])("decodes a valid frame", (wireMessage, expected) => {
      expect(decodeServerRelayMessage(JSON.stringify(wireMessage))).toEqual({
        ok: true,
        value: expected,
      });
    });

    it("accepts unknown extra properties", () => {
      expect(
        decodeServerRelayMessage(
          JSON.stringify({ state: "thinking", engineId: "engine-1", delay: 0, future: true }),
        ),
      ).toEqual({
        ok: true,
        value: { type: "state", state: "thinking", engineId: "engine-1", delay: 0 },
      });
    });

    it.each([
      ["non-string data", { state: "ready", engineId: "engine-1" }],
      ["invalid JSON", "{"],
      ["primitive JSON", "null"],
      ["array JSON", "[]"],
      ["unknown shape", JSON.stringify({ future: true })],
      ["ambiguous shape", JSON.stringify({ state: "ready", engineId: "engine-1", error: "x" })],
      ["unknown state", JSON.stringify({ state: "future", engineId: "engine-1" })],
      ["missing engineId", JSON.stringify({ state: "ready" })],
      ["invalid engineId", JSON.stringify({ state: "ready", engineId: 1 })],
      ["empty engineId", JSON.stringify({ state: "ready", engineId: "" })],
      ["malformed engineId", JSON.stringify({ state: "ready", engineId: "engine id" })],
      ["active state without engineId", JSON.stringify({ state: "thinking", engineId: null })],
      ["inactive state with engineId", JSON.stringify({ state: "stopped", engineId: "engine-1" })],
      ["invalid output sfen", JSON.stringify({ sfen: 1, info: "bestmove 7g7f" })],
      ["unknown notice", JSON.stringify({ info: "future notice" })],
      ["prototype constructor notice", JSON.stringify({ info: "constructor" })],
      ["prototype toString notice", JSON.stringify({ info: "toString" })],
      ["prototype __proto__ notice", JSON.stringify({ info: "__proto__" })],
      ["negative delay", JSON.stringify({ error: "error: failed", delay: -1 })],
      ["non-finite delay", JSON.stringify({ error: "error: failed", delay: "NaN" })],
      [
        "invalid engine type",
        JSON.stringify({ engineList: [{ id: "engine-1", name: "Engine", type: ["invalid"] }] }),
      ],
      [
        "invalid list engine id",
        JSON.stringify({ engineList: [{ id: "engine id", name: "Engine" }] }),
      ],
    ])("rejects %s", (_name, input) => {
      expect(decodeServerRelayMessage(input)).toMatchObject({ ok: false });
    });

    it.each<[{ payload: SessionRelayPayload; delay: number }, string]>([
      [
        { payload: { type: "state", state: "ready", engineId: "engine-1" }, delay: 3 },
        '{"state":"ready","engineId":"engine-1","delay":3}',
      ],
      [
        {
          payload: {
            type: "engineOutput",
            positionCommand: "position startpos",
            output: "bestmove 7g7f",
          },
          delay: 4,
        },
        '{"sfen":"position startpos","info":"bestmove 7g7f","delay":4}',
      ],
      [{ payload: { type: "notice", notice: "pong" }, delay: 1 }, '{"info":"pong","delay":1}'],
      [
        { payload: { type: "error", message: "error: failed" }, delay: 2 },
        '{"error":"error: failed","delay":2}',
      ],
    ])("preserves the session wire format", ({ payload, delay }, expected) => {
      expect(encodeSessionRelayMessage(payload, delay)).toBe(expected);
    });

    it("preserves the engine-list wire format without delay or discriminator", () => {
      expect(
        encodeEngineListRelayMessage([
          { id: "engine-1", name: "Engine 1", type: ["game", "research"] },
        ]),
      ).toBe('{"engineList":[{"id":"engine-1","name":"Engine 1","type":["game","research"]}]}');
    });
  });

  describe("client messages", () => {
    it.each<[string, ClientRelayMessage]>([
      ["ping", { type: "ping" }],
      ["get_engine_list", { type: "getEngineList" }],
      ["start_engine engine-1", { type: "startEngine", engineId: "engine-1" }],
      ["stop_engine", { type: "stopEngine" }],
      ["usinewgame", { type: "usi", command: "usinewgame" }],
      [
        "setoption name MultiPV value 3",
        { type: "usi", command: "setoption name MultiPV value 3" },
      ],
    ])("decodes and re-encodes %s", (wireMessage, expected) => {
      const result = decodeClientRelayMessage(`  ${wireMessage}  `);
      expect(result).toEqual({ ok: true, value: expected });
      if (result.ok) {
        expect(encodeClientRelayMessage(result.value)).toBe(wireMessage);
      }
    });

    it("preserves start-engine whitespace compatibility", () => {
      expect(decodeClientRelayMessage("start_engine    engine-1")).toEqual({
        ok: true,
        value: { type: "startEngine", engineId: "engine-1" },
      });
    });

    it.each([{ type: "future" }, Object.create({ type: "stopEngine" }) as object])(
      "rejects runtime-invalid messages when encoding",
      (message) => {
        expect(() => encodeClientRelayMessage(message as ClientRelayMessage)).toThrow(
          "invalid client relay message",
        );
      },
    );

    it.each([
      "",
      "unknown",
      "ping\nstop_engine",
      "start_engine engine id",
      "setoption name USI_Hash value 1024",
      "setoption name MultiPV",
      "setoption name MultiPV value 0",
      "setoption name MultiPV value 11",
      "setoption name MultiPV value 999999999999999999999999999999999999999999999999",
      "go nodes 1000",
      "gameover invalid",
      "position invalid",
      // Raw USI beyond usinewgame/MultiPV is reserved for internal sessions.
      "position startpos moves 7g7f",
      "go btime 1000 wtime 1000 byoyomi 500",
      "go mate infinite",
      "go infinite",
      "gameover draw",
      "stop",
      "quit",
      "isready",
      "usi",
      "ponderhit",
    ])("rejects invalid command %j", (command) => {
      expect(decodeClientRelayMessage(command)).toMatchObject({ ok: false });
    });

    it("rejects raw USI beyond relay controls when encoding", () => {
      expect(() =>
        encodeClientRelayMessage({
          type: "usi",
          command: "gameover draw",
        } as unknown as ClientRelayMessage),
      ).toThrow("invalid USI command");
      expect(() =>
        encodeClientRelayMessage({
          type: "usi",
          command: "position startpos",
        } as unknown as ClientRelayMessage),
      ).toThrow("invalid USI command");
    });

    it("trims relay control commands when encoding", () => {
      expect(
        encodeClientRelayMessage({
          type: "usi",
          command: "  usinewgame  ",
        } as unknown as ClientRelayMessage),
      ).toBe("usinewgame");
    });

    it.each<[string, InternalEngineMessage]>([
      ["usinewgame", { type: "usi", command: "usinewgame" }],
      [
        "setoption name MultiPV value 3",
        { type: "usi", command: "setoption name MultiPV value 3" },
      ],
      ["gameover draw", { type: "usi", command: "gameover draw" }],
    ])("accepts internal raw USI controls: %s", (_command, expected) => {
      expect(decodeInternalEngineMessage(expected)).toEqual({ ok: true, value: expected });
    });

    it.each([
      "position startpos moves 7g7f",
      "go btime 1000 wtime 1000 byoyomi 500",
      "stop",
      "quit",
      "usi",
      "isready",
      "ponderhit",
    ])("rejects raw USI outside internal controls: %j", (command) => {
      expect(decodeInternalEngineMessage({ type: "usi", command })).toMatchObject({ ok: false });
    });

    it("accepts identified searches for internal sessions", () => {
      const search: InternalEngineMessage = {
        type: "search",
        instanceId: "instance-1",
        searchId: 1,
        position: "position startpos",
        go: "go btime 1000 wtime 1000 byoyomi 0",
      };
      expect(decodeInternalEngineMessage(search)).toEqual({ ok: true, value: search });
      expect(decodeInternalEngineMessage({ type: "ping" })).toEqual({
        ok: true,
        value: { type: "ping" },
      });
      expect(
        decodeInternalEngineMessage({ type: "usi", command: "gameover invalid" }),
      ).toMatchObject({ ok: false });
      expect(
        decodeInternalEngineMessage({ type: "startEngine", engineId: "engine-1" }),
      ).toMatchObject({ ok: false });
    });
  });

  describe("engines.json document", () => {
    const engines = [{ id: "engine-1", name: "Engine 1", type: ["game"] }];

    it("parses a legacy root array", () => {
      expect(decodeEngineDocument(engines)).toEqual({ ok: true, value: { engines } });
    });

    it("parses a v2 object with resource settings", () => {
      const document = {
        resources: {
          enabled: true,
          groups: [{ id: "local", name: "Local", budget: 8 }],
        },
        engines: [{ id: "engine-1", name: "E", resource: { groupId: "local", autoThreads: true } }],
      };
      expect(decodeEngineDocument(document)).toEqual({ ok: true, value: document });
    });

    it.each([
      null,
      42,
      { engines: "not-an-array" },
      {},
      {
        resources: {
          enabled: true,
          groups: [
            { id: "dup", name: "A", budget: 1 },
            { id: "dup", name: "B", budget: 1 },
          ],
        },
        engines: [],
      },
      { resources: { enabled: "yes" }, engines: [] },
    ])("rejects invalid document %j", (value) => {
      expect(decodeEngineDocument(value)).toMatchObject({ ok: false });
    });

    it("parses engine summaries with resource fields", () => {
      expect(
        decodeLanEngineInfo({
          id: "engine-1",
          name: "E",
          threads: 4,
          resource: { groupId: "local", autoThreads: true, cost: 2 },
        }),
      ).toEqual({
        ok: true,
        value: {
          id: "engine-1",
          name: "E",
          threads: 4,
          resource: { groupId: "local", autoThreads: true, cost: 2 },
        },
      });
      expect(decodeLanEngineInfo({ id: "engine-1", name: "E", resource: {} })).toEqual({
        ok: true,
        value: { id: "engine-1", name: "E" },
      });
      expect(decodeLanEngineInfo({ id: "engine-1", name: "E", threads: 0 })).toMatchObject({
        ok: false,
      });
      expect(decodeLanEngineInfo({ id: "engine-1", name: "E", threads: 100_000 }).ok).toBe(true);
      expect(decodeLanEngineInfo({ id: "engine-1", name: "E", threads: 100_001 }).ok).toBe(false);
    });
  });
});
