import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import WebSocket from "ws";
import net from "net";
import { spawnTestServer } from "./helpers/process";
import {
  decodeServerRelayMessage,
  encodeClientRelayMessage,
  type LanEngineInfo,
  type ServerRelayMessage,
} from "@/common/engine/relay_protocol";

const SERVER_PORT = 8100 + Math.floor(Math.random() * 1000);
const WRAPPER_PORT = 9990 + Math.floor(Math.random() * 1000);
const SERVER_URL = `ws://localhost:${SERVER_PORT}`;

describe("Server USI Protocol & Implicit Stop", () => {
  let server: ReturnType<typeof spawnTestServer> | undefined;
  let serverReady = false;
  let mockWrapperServer: net.Server;
  let ws: WebSocket | null = null;
  const activeSockets = new Set<net.Socket>();
  let listPayload: unknown;

  beforeEach(() => {
    listPayload = [{ id: "test-engine", name: "Test Engine", type: "both" }];
  });

  function onEngineConnection(listener: (socket: net.Socket) => void): void {
    mockWrapperServer.once("engineConnection", listener);
  }

  beforeAll(async () => {
    mockWrapperServer = net.createServer();
    mockWrapperServer.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
      let initial = "";
      const firstCommand = (data: Buffer) => {
        initial += data.toString();
        if (!initial.includes("\n")) return;
        socket.off("data", firstCommand);
        if (initial.trim() === "list") {
          socket.end(JSON.stringify(listPayload) + "\n");
        } else {
          mockWrapperServer.emit("engineConnection", socket);
          socket.emit("data", Buffer.from(initial));
        }
      };
      socket.on("data", firstCommand);
    });

    await new Promise<void>((resolve) => {
      mockWrapperServer.listen(WRAPPER_PORT, () => {
        console.log(`Mock Wrapper listening on ${WRAPPER_PORT}`);
        resolve();
      });
    });

    server = spawnTestServer({
      PORT: SERVER_PORT.toString(),
      BIND_ADDRESS: "0.0.0.0",
      REMOTE_ENGINE_PORT: WRAPPER_PORT.toString(),
      ALLOWED_ORIGINS: `http://localhost:${SERVER_PORT}`,
      WRAPPER_ACCESS_TOKEN: "",
    });
    const { child } = server;

    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.on("data", (data) => {
        const msg = data.toString();
        process.stdout.write(`[SERVER STDOUT] ${msg}`);
        if (msg.includes(`Server is listening on 0.0.0.0:${SERVER_PORT}`)) {
          serverReady = true;
          resolve();
        }
      });
      child.stderr.on("data", (data) => {
        process.stderr.write(`[SERVER STDERR] ${data.toString()}`);
      });
      setTimeout(() => {
        if (!serverReady) reject(new Error("Server start timeout"));
      }, 20000);
    });
  });

  afterEach(() => {
    if (ws) {
      ws.close();
      ws = null;
    }
  });

  afterAll(async () => {
    await server?.stop();
    if (mockWrapperServer) {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      mockWrapperServer.close();
    }
  });

  async function waitForEngineReady(ws: WebSocket): Promise<void> {
    return new Promise((resolve) => {
      const listener = (data: WebSocket.RawData) => {
        if (JSON.parse(data.toString()).info === "info: engine is ready") {
          ws!.off("message", listener);
          resolve();
        }
      };
      ws!.on("message", listener);
    });
  }

  async function waitForInstanceId(ws: WebSocket): Promise<string> {
    return new Promise((resolve) => {
      const listener = (data: WebSocket.RawData) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === "searchSnapshot") {
          ws!.off("message", listener);
          resolve(msg.instanceId as string);
        }
      };
      ws!.on("message", listener);
    });
  }

  function sendIdentifiedSearch(
    ws: WebSocket,
    instanceId: string,
    searchId: number,
    position: string,
    go: string,
  ): void {
    ws.send(encodeClientRelayMessage({ type: "search", instanceId, searchId, position, go }));
  }

  it("rejects raw USI commands over the public relay", async () => {
    const sessionId = "test-raw-rejection";
    ws = new WebSocket(`${SERVER_URL}/?sessionId=${sessionId}`, {
      origin: `http://localhost:${SERVER_PORT}`,
    });
    await new Promise<void>((resolve) => ws!.on("open", resolve));

    const receivedCommands: string[] = [];
    onEngineConnection((socket) => {
      socket.on("data", (data) => {
        const cmds = data.toString().split("\n");
        for (const cmd of cmds) {
          const c = cmd.trim();
          if (!c) continue;
          receivedCommands.push(c);
          if (c === "run test-engine") setTimeout(() => socket.write("usiok\n"), 10);
          if (c === "isready") setTimeout(() => socket.write("readyok\n"), 10);
          if (c === "stop") socket.write("bestmove 7g7f\n");
        }
      });
    });

    const instanceIdPromise = waitForInstanceId(ws);
    ws.send("start_engine test-engine");
    await waitForEngineReady(ws);
    const instanceId = await instanceIdPromise;
    sendIdentifiedSearch(ws, instanceId, 1, "position startpos", "go infinite");
    await vi.waitFor(() => expect(receivedCommands).toContain("go infinite"));

    // None of these raw commands may reach the engine over the public relay.
    ws.send("gameover win");
    ws.send("quit");
    ws.send("stop");
    ws.send("position startpos moves 7g7f");
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(receivedCommands).not.toContain("gameover win");
    expect(receivedCommands).not.toContain("quit");
    expect(receivedCommands).not.toContain("stop");
    expect(receivedCommands.filter((c) => c.startsWith("position "))).toHaveLength(1);

    ws.send(encodeClientRelayMessage({ type: "stopSearch", instanceId, searchId: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(receivedCommands).toContain("stop");
    ws.send("stop_engine");
  }, 30000);

  it("should queue commands while starting and flush them when ready", async () => {
    const sessionId = "test-queuing";
    ws = new WebSocket(`${SERVER_URL}/?sessionId=${sessionId}`, {
      origin: `http://localhost:${SERVER_PORT}`,
    });
    await new Promise<void>((resolve) => ws!.on("open", resolve));

    const receivedCommands: string[] = [];
    const testFinished = new Promise<void>((resolve) => {
      onEngineConnection((socket) => {
        socket.on("data", (data) => {
          const cmds = data.toString().split("\n");
          for (const c of cmds) {
            const cmd = c.trim();
            if (!cmd) continue;
            if (cmd === "run test-engine") setTimeout(() => socket.write("usiok\n"), 10);
            if (cmd === "isready") setTimeout(() => socket.write("readyok\n"), 10);
            if (!cmd.startsWith("run ") && cmd !== "usi" && cmd !== "isready") {
              receivedCommands.push(cmd);
              if (cmd === "setoption name MultiPV value 5") resolve();
            }
          }
        });
      });
    });

    ws.send("start_engine test-engine");
    ws.send("setoption name MultiPV value 5");
    await testFinished;
    expect(receivedCommands).toContain("setoption name MultiPV value 5");
    ws.send("stop_engine");
  });

  it("should handle normal go/bestmove flow correctly", async () => {
    const sessionId = "test-normal-flow";
    ws = new WebSocket(`${SERVER_URL}/?sessionId=${sessionId}`, {
      origin: `http://localhost:${SERVER_PORT}`,
    });
    await new Promise<void>((resolve) => ws!.on("open", resolve));

    const testFinished = new Promise<void>((resolve) => {
      onEngineConnection((socket) => {
        socket.on("data", (data) => {
          const cmds = data.toString().split("\n");
          for (const cmd of cmds) {
            const c = cmd.trim();
            if (c === "run test-engine") setTimeout(() => socket.write("usiok\n"), 10);
            if (c === "isready") setTimeout(() => socket.write("readyok\n"), 10);
            if (c.startsWith("go")) {
              setTimeout(() => {
                socket.write("bestmove 7g7f\n");
                resolve();
              }, 50);
            }
          }
        });
      });
    });

    const instanceIdPromise = waitForInstanceId(ws);
    ws.send("start_engine test-engine");
    await waitForEngineReady(ws);
    const instanceId = await instanceIdPromise;

    const bestmovePromise = new Promise<Extract<ServerRelayMessage, { type: "engineOutput" }>>(
      (resolve) => {
        const listener = (data: WebSocket.RawData) => {
          const decoded = decodeServerRelayMessage(data.toString());
          if (
            !decoded.ok ||
            decoded.value.type !== "engineOutput" ||
            !decoded.value.output.startsWith("bestmove")
          ) {
            return;
          }
          ws!.off("message", listener);
          resolve(decoded.value);
        };
        ws!.on("message", listener);
      },
    );
    sendIdentifiedSearch(
      ws,
      instanceId,
      1,
      "position startpos",
      "go btime 1000 wtime 1000 byoyomi 500",
    );

    const bestmove = await bestmovePromise;
    expect(bestmove).toMatchObject({
      type: "engineOutput",
      instanceId,
      searchId: 1,
      positionCommand: "position startpos",
      output: "bestmove 7g7f",
    });

    await testFinished;
    ws.send("stop_engine");
  });

  it("should stop before termination and ignore late bestmove state transitions", async () => {
    const sessionId = "test-late-bestmove-terminating";
    ws = new WebSocket(`${SERVER_URL}/?sessionId=${sessionId}`, {
      origin: `http://localhost:${SERVER_PORT}`,
    });
    await new Promise<void>((resolve) => ws!.on("open", resolve));

    const receivedStates: string[] = [];
    let stopRequested = false;
    let stopReceived = false;
    const stoppedAfterTerminate = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        ws!.off("message", listener);
        reject(
          new Error(
            `Timed out waiting for stopped after stop_engine. States: ${receivedStates.join(", ")}`,
          ),
        );
      }, 2000);

      const listener = (data: WebSocket.RawData) => {
        const msg = JSON.parse(data.toString());
        if (!stopRequested || !msg.state) {
          return;
        }
        receivedStates.push(msg.state);
        if (msg.state === "stopped") {
          clearTimeout(timeout);
          ws!.off("message", listener);
          resolve();
        }
      };

      ws!.on("message", listener);
    });

    const wrapperFinished = new Promise<void>((resolve) => {
      onEngineConnection((socket) => {
        socket.on("data", (data) => {
          const cmds = data.toString().split("\n");
          for (const raw of cmds) {
            const cmd = raw.trim();
            if (!cmd) continue;
            if (cmd === "run test-engine") setTimeout(() => socket.write("usiok\n"), 10);
            if (cmd === "isready") setTimeout(() => socket.write("readyok\n"), 10);
            if (cmd.startsWith("go")) {
              setTimeout(() => {
                stopRequested = true;
                ws!.send("stop_engine");
              }, 10);
            }
            if (cmd === "stop") {
              stopReceived = true;
              socket.write("info depth 100 score cp 20 pv 7g7f\nbestmove 7g7f\n");
            }
          }
        });

        socket.on("end", () => {
          socket.write("bestmove 7g7f\n");
          setTimeout(() => {
            socket.end();
            resolve();
          }, 10);
        });
      });
    });

    const instanceIdPromise = waitForInstanceId(ws);
    ws.send("start_engine test-engine");
    await waitForEngineReady(ws);
    const instanceId = await instanceIdPromise;
    sendIdentifiedSearch(ws, instanceId, 1, "position startpos", "go infinite");

    await Promise.all([wrapperFinished, stoppedAfterTerminate]);

    expect(stopReceived).toBe(true);
    expect(receivedStates).not.toContain("ready");
    expect(receivedStates).toContain("stopped");
  });

  it("should force reset session on engine stop timeout", async () => {
    const sessionId = "test-stop-timeout";
    ws = new WebSocket(`${SERVER_URL}/?sessionId=${sessionId}`, {
      origin: `http://localhost:${SERVER_PORT}`,
    });
    await new Promise<void>((resolve) => ws!.on("open", resolve));

    let stopReceived = false;
    onEngineConnection((socket) => {
      socket.on("data", (data) => {
        const cmds = data.toString().split("\n");
        for (const cmd of cmds) {
          const c = cmd.trim();
          if (c === "run test-engine") setTimeout(() => socket.write("usiok\n"), 10);
          if (c === "isready") setTimeout(() => socket.write("readyok\n"), 10);
          if (c === "stop") {
            stopReceived = true;
            // Ignore stop command and don't send bestmove
          }
        }
      });
    });

    const instanceIdPromise = waitForInstanceId(ws);
    ws.send("start_engine test-engine");
    await waitForEngineReady(ws);
    const instanceId = await instanceIdPromise;
    sendIdentifiedSearch(ws, instanceId, 1, "position startpos", "go infinite");

    // Wait for thinking state to ensure engine is busy.
    await new Promise<void>((resolve) => {
      const listener = (data: WebSocket.RawData) => {
        if (JSON.parse(data.toString()).state === "thinking") {
          ws!.off("message", listener);
          resolve();
        }
      };
      ws!.on("message", listener);
    });

    // Wait for both the error message and the stopped state transition.
    const resetPromise = new Promise<void>((resolve, reject) => {
      let errorReceived = false;
      let stateStoppedReceived = false;
      const timeout = setTimeout(() => {
        reject(
          new Error(
            `Timeout waiting for reset messages. errorReceived=${errorReceived}, stateStoppedReceived=${stateStoppedReceived}`,
          ),
        );
      }, 15000);

      ws!.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.error === "error: Engine did not respond to stop command. Session reset.") {
          errorReceived = true;
        }
        if (msg.state === "stopped") {
          stateStoppedReceived = true;
        }
        if (errorReceived && stateStoppedReceived) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    ws.send(encodeClientRelayMessage({ type: "stopSearch", instanceId, searchId: 1 }));

    await resetPromise;
    expect(stopReceived).toBe(true);

    ws.send("stop_engine");
  }, 25000);

  it("should sanitize engine list discovery payload", async () => {
    const sessionId = "discovery-test";
    ws = new WebSocket(`${SERVER_URL}/?sessionId=${sessionId}`, {
      origin: `http://localhost:${SERVER_PORT}`,
    });
    await new Promise<void>((resolve) => ws!.on("open", resolve));

    listPayload = [
      { id: "engine1", name: "Engine 1", type: "game", path: "/secret/path/1" },
      { id: "engine2", name: "Engine 2", type: "research", path: "/secret/path/2" },
      { id: "invalid type", name: "Invalid ID", type: "game" },
      { id: "engine3", name: "Invalid Type", type: "unsupported" },
    ];

    ws.send("get_engine_list");

    const engineListPromise = new Promise<(LanEngineInfo & { path?: string })[]>((resolve) => {
      ws!.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.engineList) {
          resolve(msg.engineList);
        }
      });
    });

    const list = await engineListPromise;
    expect(list).toHaveLength(2);
    expect(list[0].id).toBe("engine1");
    expect(list[0].type).toEqual(["game"]);
    expect(list[0].path).toBeUndefined(); // Path should be removed
    expect(list[1].id).toBe("engine2");
    expect(list[1].type).toEqual(["research"]);
    expect(list[1].path).toBeUndefined(); // Path should be removed
  });
});
