import { isUSITerminalOutput } from "@/common/game/usi";

export const RELAY_STATES = ["uninitialized", "starting", "ready", "thinking", "stopped"] as const;

export type RelayState = (typeof RELAY_STATES)[number];

export type ActiveRelayState = "starting" | "ready" | "thinking";

export type InactiveRelayState = "uninitialized" | "stopped";

export const LAN_ENGINE_TYPES = ["game", "research", "mate"] as const;

export type LanEngineType = (typeof LAN_ENGINE_TYPES)[number];

export type LanEngineInfo = {
  id: string;
  name: string;
  type?: LanEngineType[];
  resource?: EngineResourceConfig;
  threads?: number;
};

export type RelayNotice = "pong" | "engineReady" | "engineStopped";

export type SearchRequest = {
  type: "search";
  instanceId: string;
  searchId: number;
  position: string;
  go: string;
};

// engines.json v2: resource budget groups. The wrapper owns the file and
// forwards the document verbatim through `list`; the server (not the
// wrapper or the launcher editor) enforces budgets.
export type ResourceGroupConfig = {
  id: string;
  name: string;
  budget: number;
};

export type EngineResourceConfig = {
  groupId?: string;
  autoThreads?: boolean;
  cost?: number;
};

export type ResourceSettings = {
  enabled?: boolean;
  groups?: ResourceGroupConfig[];
};

export type CancelSearchRequest = { type: "cancelSearch"; instanceId: string; through: number };
export type StopSearchRequest = { type: "stopSearch"; instanceId: string; searchId: number };

export type SearchSnapshot = {
  type: "searchSnapshot";
  instanceId: string;
  revision: number;
  engineId: string | null;
  accepted: number;
  cancelled: number;
  settled: number;
  active: number | null;
  protectionMs: number;
  terminal: { searchId: number; position: string; output: string; delay: number } | null;
};

type SearchIdentity = { instanceId?: string; searchId?: number };

type SessionRelayStatePayload =
  | { type: "state"; state: ActiveRelayState; engineId: string }
  | { type: "state"; state: InactiveRelayState; engineId: null };

export type SessionRelayPayload =
  | SessionRelayStatePayload
  | SearchSnapshot
  | ({ type: "engineOutput"; positionCommand: string | null; output: string } & SearchIdentity)
  | { type: "notice"; notice: RelayNotice }
  | { type: "error"; message: string };

type RelayDelay = { delay?: number };

type ServerRelayStateMessage = SessionRelayStatePayload & RelayDelay;

export type ServerRelayMessage =
  | ServerRelayStateMessage
  | SearchSnapshot
  | ({ type: "engineOutput"; positionCommand: string | null; output: string } & RelayDelay &
      SearchIdentity)
  | ({ type: "notice"; notice: RelayNotice } & RelayDelay)
  | ({ type: "error"; message: string } & RelayDelay)
  | { type: "engineList"; engines: LanEngineInfo[] };

export type ClientRelayMessage =
  | SearchRequest
  | CancelSearchRequest
  | StopSearchRequest
  | { type: "ping" }
  | { type: "getEngineList" }
  | { type: "startEngine"; engineId: string }
  | { type: "stopEngine" }
  | { type: "usi"; command: RelayControlCommand };

export type RelayControlCommand = "usinewgame" | `setoption name MultiPV value ${number}`;

// Server-owned sessions dispatch already-resolved messages and may issue the
// raw USI controls used internally.
export type InternalUsiCommand = RelayControlCommand | `gameover ${"win" | "lose" | "draw"}`;

export type InternalEngineMessage =
  | SearchRequest
  | CancelSearchRequest
  | StopSearchRequest
  | { type: "ping" }
  | { type: "stopEngine" }
  | { type: "usi"; command: InternalUsiCommand };

export type DecodeResult<T> = { ok: true; value: T } | { ok: false; error: string };

const ENGINE_ID_PATTERN = /^[a-zA-Z0-9_.-]+$/;
export const MIN_MULTIPV = 1;
export const MAX_MULTIPV = 10;

export function isValidMultiPV(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_MULTIPV &&
    value <= MAX_MULTIPV
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCounter = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isInstanceId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);

const RESOURCE_ID_PATTERN = /^[a-zA-Z0-9_.-]{1,100}$/;
export const isValidResourceId = (value: unknown): value is string =>
  typeof value === "string" && RESOURCE_ID_PATTERN.test(value);

export const MAX_RESOURCE_BUDGET = 100_000;
export const isValidResourceBudget = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 1 &&
  value <= MAX_RESOURCE_BUDGET;

export const decodeResourceGroupConfig = (value: unknown): DecodeResult<ResourceGroupConfig> => {
  if (!isRecord(value) || !isValidResourceId(value.id) || typeof value.name !== "string") {
    return { ok: false, error: "invalid resource group" };
  }
  if (!isValidResourceBudget(value.budget)) {
    return { ok: false, error: "invalid resource group budget" };
  }
  return { ok: true, value: { id: value.id, name: value.name, budget: value.budget } };
};

export const decodeResourceSettings = (value: unknown): DecodeResult<ResourceSettings> => {
  if (value === undefined) return { ok: true, value: {} };
  // Match the launcher's legacy null section normalization.
  if (value === null) return { ok: true, value: { enabled: false, groups: [] } };
  if (!isRecord(value)) return { ok: false, error: "invalid resource settings" };
  const settings: ResourceSettings = {};
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") {
      return { ok: false, error: "invalid resource enabled flag" };
    }
    settings.enabled = value.enabled;
  }
  if (value.groups !== undefined) {
    if (!Array.isArray(value.groups)) return { ok: false, error: "invalid resource groups" };
    const groups: ResourceGroupConfig[] = [];
    for (const item of value.groups) {
      const decoded = decodeResourceGroupConfig(item);
      if (!decoded.ok) return decoded;
      groups.push(decoded.value);
    }
    // Group IDs must be unique: a duplicated ID would silently merge budgets.
    const ids = new Set<string>();
    for (const group of groups) {
      if (ids.has(group.id)) return { ok: false, error: "duplicate resource group id" };
      ids.add(group.id);
    }
    settings.groups = groups;
  }
  return { ok: true, value: settings };
};

const isSearchSnapshot = (value: Record<string, unknown>): value is SearchSnapshot => {
  const terminal = value.terminal;
  return (
    value.type === "searchSnapshot" &&
    isInstanceId(value.instanceId) &&
    isCounter(value.revision) &&
    (value.engineId === null || isRelayEngineId(value.engineId)) &&
    isCounter(value.accepted) &&
    isCounter(value.cancelled) &&
    isCounter(value.settled) &&
    value.settled <= value.cancelled &&
    (value.active === null || (isCounter(value.active) && value.active > 0)) &&
    isCounter(value.protectionMs) &&
    value.protectionMs > 0 &&
    (terminal === null ||
      (isRecord(terminal) &&
        isCounter(terminal.searchId) &&
        terminal.searchId > 0 &&
        isValidDelay(terminal.delay) &&
        typeof terminal.position === "string" &&
        isValidUsiCommand(terminal.position) &&
        terminal.position.startsWith("position ") &&
        typeof terminal.output === "string" &&
        isUSITerminalOutput(terminal.output)))
  );
};

const isRelayState = (value: unknown): value is RelayState =>
  typeof value === "string" && (RELAY_STATES as readonly string[]).includes(value);

const isActiveRelayState = (value: RelayState): value is ActiveRelayState =>
  value === "starting" || value === "ready" || value === "thinking";

export const isLanEngineType = (value: unknown): value is LanEngineType =>
  typeof value === "string" && (LAN_ENGINE_TYPES as readonly string[]).includes(value);

export const isRelayEngineId = (value: unknown): value is string =>
  typeof value === "string" && ENGINE_ID_PATTERN.test(value);

const isValidDelay = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const decodeDelay = (value: unknown): DecodeResult<number | undefined> => {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isValidDelay(value)) return { ok: false, error: "invalid relay delay" };
  return { ok: true, value };
};

const withDelay = <T extends object>(value: T, delay: number | undefined): T & RelayDelay =>
  delay === undefined ? value : { ...value, delay };

export const decodeLanEngineInfo = (value: unknown): DecodeResult<LanEngineInfo> => {
  if (!isRecord(value) || !isRelayEngineId(value.id) || typeof value.name !== "string") {
    return { ok: false, error: "invalid engine summary" };
  }
  let types: LanEngineInfo["type"];
  if (value.type !== undefined) {
    if (!Array.isArray(value.type) || !value.type.every(isLanEngineType)) {
      return { ok: false, error: "invalid engine type" };
    }
    types = [...value.type];
  }
  const resource = decodeEngineResourceConfig(value.resource);
  if (!resource.ok) return resource;
  const threads = decodeEngineThreads(value.threads);
  if (!threads.ok) return threads;
  const info: LanEngineInfo = {
    id: value.id,
    name: value.name,
    ...(types ? { type: types } : {}),
    ...(resource.value ? { resource: resource.value } : {}),
    ...(threads.value !== undefined ? { threads: threads.value } : {}),
  };
  return { ok: true, value: info };
};

export const decodeEngineResourceConfig = (
  value: unknown,
): DecodeResult<EngineResourceConfig | undefined> => {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isRecord(value)) return { ok: false, error: "invalid engine resource config" };
  const resource: EngineResourceConfig = {};
  // Older editor versions wrote an empty groupId for unmanaged engines.
  if (value.groupId !== undefined && value.groupId !== "") {
    if (!isValidResourceId(value.groupId)) {
      return { ok: false, error: "invalid engine resource group" };
    }
    resource.groupId = value.groupId;
  }
  if (value.autoThreads !== undefined) {
    if (typeof value.autoThreads !== "boolean") {
      return { ok: false, error: "invalid engine resource mode" };
    }
    resource.autoThreads = value.autoThreads;
  }
  if (value.cost !== undefined) {
    if (!isValidResourceBudget(value.cost)) {
      return { ok: false, error: "invalid engine resource cost" };
    }
    resource.cost = value.cost;
  }
  if (resource.autoThreads === false && resource.cost === undefined) {
    return { ok: false, error: "manual engine resource cost is required" };
  }
  if (Object.keys(resource).length === 0) return { ok: true, value: undefined };
  return { ok: true, value: resource };
};

const decodeEngineThreads = (value: unknown): DecodeResult<number | undefined> => {
  if (value === undefined) return { ok: true, value: undefined };
  // Threads=0 means automatic for some engines and is not a valid cost.
  if (!isValidResourceBudget(value)) return { ok: false, error: "invalid engine threads" };
  return { ok: true, value: value };
};

const NOTICE_BY_INFO: Record<string, RelayNotice> = {
  pong: "pong",
  "info: engine is ready": "engineReady",
  "info: engine stopped": "engineStopped",
};

const INFO_BY_NOTICE: Record<RelayNotice, string> = {
  pong: "pong",
  engineReady: "info: engine is ready",
  engineStopped: "info: engine stopped",
};

export const decodeServerRelayMessage = (data: unknown): DecodeResult<ServerRelayMessage> => {
  if (typeof data !== "string") {
    return { ok: false, error: "relay frame must be text" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return { ok: false, error: "relay frame is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: "relay frame must be an object" };
  }

  if (parsed.type === "searchSnapshot") {
    return isSearchSnapshot(parsed)
      ? { ok: true, value: parsed }
      : { ok: false, error: "invalid search snapshot" };
  }

  const primaryKeys = ["state", "error", "info", "engineList"].filter((key) =>
    Object.hasOwn(parsed, key),
  );
  if (primaryKeys.length !== 1) {
    return { ok: false, error: "relay frame must contain exactly one payload" };
  }

  if (primaryKeys[0] === "engineList") {
    if (!Array.isArray(parsed.engineList)) {
      return { ok: false, error: "invalid engine list" };
    }
    const engines: LanEngineInfo[] = [];
    for (const item of parsed.engineList) {
      const result = decodeLanEngineInfo(item);
      if (!result.ok) return result;
      engines.push(result.value);
    }
    return { ok: true, value: { type: "engineList", engines } };
  }

  const delayResult = decodeDelay(parsed.delay);
  if (!delayResult.ok) return delayResult;
  const delay = delayResult.value;

  if (primaryKeys[0] === "state") {
    if (!isRelayState(parsed.state) || !Object.hasOwn(parsed, "engineId")) {
      return { ok: false, error: "invalid relay state" };
    }
    if (isActiveRelayState(parsed.state)) {
      if (!isRelayEngineId(parsed.engineId)) {
        return { ok: false, error: "active state requires an engine id" };
      }
      return {
        ok: true,
        value: withDelay({ type: "state", state: parsed.state, engineId: parsed.engineId }, delay),
      };
    }
    if (parsed.engineId !== null) {
      return { ok: false, error: "inactive state requires a null engine id" };
    }
    return {
      ok: true,
      value: withDelay({ type: "state", state: parsed.state, engineId: null }, delay),
    };
  }

  if (primaryKeys[0] === "error") {
    if (typeof parsed.error !== "string") {
      return { ok: false, error: "invalid relay error" };
    }
    return {
      ok: true,
      value: withDelay({ type: "error", message: parsed.error }, delay),
    };
  }

  if (typeof parsed.info !== "string") {
    return { ok: false, error: "invalid relay info" };
  }
  if (Object.hasOwn(parsed, "sfen")) {
    if (parsed.sfen !== null && typeof parsed.sfen !== "string") {
      return { ok: false, error: "invalid engine output position" };
    }
    const identity: SearchIdentity = {};
    if (parsed.instanceId !== undefined || parsed.searchId !== undefined) {
      if (
        !isInstanceId(parsed.instanceId) ||
        !isCounter(parsed.searchId) ||
        parsed.searchId === 0
      ) {
        return { ok: false, error: "invalid search identity" };
      }
      identity.instanceId = parsed.instanceId;
      identity.searchId = parsed.searchId;
    }
    return {
      ok: true,
      value: withDelay(
        { type: "engineOutput", positionCommand: parsed.sfen, output: parsed.info, ...identity },
        delay,
      ),
    };
  }
  if (!Object.hasOwn(NOTICE_BY_INFO, parsed.info)) {
    return { ok: false, error: "unknown relay notice" };
  }
  const notice = NOTICE_BY_INFO[parsed.info];
  return { ok: true, value: withDelay({ type: "notice", notice }, delay) };
};

const assertValidDelay = (delay: number): void => {
  if (!isValidDelay(delay)) throw new Error("invalid relay delay");
};

export const encodeSessionRelayMessage = (payload: SessionRelayPayload, delay: number): string => {
  assertValidDelay(delay);
  switch (payload.type) {
    case "searchSnapshot":
      if (!isSearchSnapshot(payload)) throw new Error("invalid search snapshot");
      return JSON.stringify(payload);
    case "state":
      return JSON.stringify({ state: payload.state, engineId: payload.engineId, delay });
    case "engineOutput":
      return JSON.stringify({
        sfen: payload.positionCommand,
        info: payload.output,
        delay,
        instanceId: payload.instanceId,
        searchId: payload.searchId,
      });
    case "notice":
      return JSON.stringify({ info: INFO_BY_NOTICE[payload.notice], delay });
    case "error":
      return JSON.stringify({ error: payload.message, delay });
  }
};

export const encodeEngineListRelayMessage = (engines: LanEngineInfo[]): string =>
  JSON.stringify({ engineList: engines });

// engines.json may be a legacy root array or a v2 `{ resources, engines }`
// object. The wrapper forwards either form verbatim through `list`.
export type EngineDocument = {
  engines: unknown[];
  resources?: ResourceSettings;
};

export const decodeEngineDocument = (value: unknown): DecodeResult<EngineDocument> => {
  if (Array.isArray(value)) return { ok: true, value: { engines: value } };
  if (!isRecord(value)) return { ok: false, error: "invalid engine document" };
  if (!Array.isArray(value.engines)) return { ok: false, error: "invalid engine document" };
  const resources = value.resources;
  if (resources !== undefined) {
    const decoded = decodeResourceSettings(resources);
    if (!decoded.ok) return decoded;
    return { ok: true, value: { engines: value.engines, resources: decoded.value } };
  }
  return { ok: true, value: { engines: value.engines } };
};

export const isValidUsiCommand = (command: unknown): command is string => {
  if (typeof command !== "string" || /[\r\n]/.test(command)) return false;

  const cmd = command.trim();
  if (cmd === "") return false;
  const parts = cmd.split(" ");
  const head = parts[0];

  switch (head) {
    case "usi":
    case "isready":
    case "usinewgame":
    case "stop":
    case "ponderhit":
    case "quit":
      return parts.length === 1;
    case "gameover":
      return parts.length === 2 && ["win", "lose", "draw"].includes(parts[1]);
    case "setoption": {
      const match = /^setoption name MultiPV value (\d+)$/.exec(cmd);
      if (!match) return false;
      const value = Number(match[1]);
      return isValidMultiPV(value);
    }
    case "position":
      if (parts[1] === "startpos") {
        if (parts.length === 2) return true;
        return (
          parts[2] === "moves" && parts.slice(3).every((move) => /^[a-zA-Z0-9+*]+$/.test(move))
        );
      }
      if (parts[1] === "sfen") {
        const movesIndex = parts.indexOf("moves");
        if (movesIndex === -1) {
          return /^position sfen [a-zA-Z0-9+/ -]+$/.test(cmd);
        }
        const sfenPart = parts.slice(0, movesIndex).join(" ");
        return (
          /^position sfen [a-zA-Z0-9+/ -]+$/.test(sfenPart) &&
          parts.slice(movesIndex + 1).every((move) => /^[a-zA-Z0-9+*]+$/.test(move))
        );
      }
      return false;
    case "go": {
      const args = parts.slice(1);
      for (let index = 0; index < args.length; index++) {
        const token = args[index];
        if (["ponder", "infinite"].includes(token)) continue;
        if (token === "mate") {
          if (index + 1 < args.length && /^(\d+|infinite)$/.test(args[index + 1])) {
            index++;
          }
          continue;
        }
        if (["btime", "wtime", "byoyomi", "binc", "winc"].includes(token)) {
          if (index + 1 >= args.length || !/^-?\d+$/.test(args[index + 1])) return false;
          index++;
          continue;
        }
        return false;
      }
      return true;
    }
    default:
      return false;
  }
};

function decodeSearchMessage(
  value: unknown,
): DecodeResult<SearchRequest | CancelSearchRequest | StopSearchRequest> {
  if (!isRecord(value) || !isInstanceId(value.instanceId))
    return { ok: false, error: "invalid search request" };
  if (value.type === "cancelSearch" && isCounter(value.through)) {
    return {
      ok: true,
      value: { type: "cancelSearch", instanceId: value.instanceId, through: value.through },
    };
  }
  if (value.type === "stopSearch" && isCounter(value.searchId) && value.searchId > 0) {
    return {
      ok: true,
      value: { type: "stopSearch", instanceId: value.instanceId, searchId: value.searchId },
    };
  }
  if (
    value.type === "search" &&
    isCounter(value.searchId) &&
    value.searchId > 0 &&
    isValidUsiCommand(value.position) &&
    value.position.startsWith("position ") &&
    isValidUsiCommand(value.go) &&
    (value.go === "go" || value.go.startsWith("go "))
  ) {
    return {
      ok: true,
      value: {
        type: "search",
        instanceId: value.instanceId,
        searchId: value.searchId,
        position: value.position,
        go: value.go,
      },
    };
  }
  return { ok: false, error: "invalid search request" };
}

const MULTIPV_CONTROL_PATTERN = /^setoption name MultiPV value \d+$/;
const GAMEOVER_CONTROL_PATTERN = /^gameover (win|lose|draw)$/;

function isInternalUsiCommand(command: string): command is InternalUsiCommand {
  return isRelayControl(command) || GAMEOVER_CONTROL_PATTERN.test(command);
}

export function decodeInternalEngineMessage(message: unknown): DecodeResult<InternalEngineMessage> {
  if (!isRecord(message) || !Object.hasOwn(message, "type"))
    return { ok: false, error: "invalid internal engine message" };
  if (message.type === "ping" || message.type === "stopEngine")
    return { ok: true, value: { type: message.type } };
  if (message.type === "usi" && typeof message.command === "string") {
    const command = message.command.trim();
    if (isInternalUsiCommand(command)) {
      return { ok: true, value: { type: "usi", command } };
    }
  }
  return decodeSearchMessage(message);
}

// Raw USI controls are limited; searches use identified search messages.
function isRelayControl(command: unknown): command is RelayControlCommand {
  return (
    isValidUsiCommand(command) &&
    (command === "usinewgame" || MULTIPV_CONTROL_PATTERN.test(command))
  );
}

export const decodeClientRelayMessage = (data: unknown): DecodeResult<ClientRelayMessage> => {
  if (typeof data !== "string" || /[\r\n]/.test(data)) {
    return { ok: false, error: "relay command must be one line of text" };
  }
  const command = data.trim();
  if (command.startsWith("{")) {
    let value: unknown;
    try {
      value = JSON.parse(command);
    } catch {
      return { ok: false, error: "invalid search request" };
    }
    return decodeSearchMessage(value);
  }
  if (command === "ping") return { ok: true, value: { type: "ping" } };
  if (command === "get_engine_list") return { ok: true, value: { type: "getEngineList" } };
  if (command === "stop_engine") return { ok: true, value: { type: "stopEngine" } };
  if (command.startsWith("start_engine ")) {
    const engineId = command.substring("start_engine ".length).trim();
    return isRelayEngineId(engineId)
      ? { ok: true, value: { type: "startEngine", engineId } }
      : { ok: false, error: "invalid engine id" };
  }
  if (!isRelayControl(command)) {
    return { ok: false, error: "invalid relay command" };
  }
  return { ok: true, value: { type: "usi", command } };
};

export const encodeClientRelayMessage = (message: ClientRelayMessage): string => {
  if (!isRecord(message) || !Object.hasOwn(message, "type")) {
    throw new Error("invalid client relay message");
  }
  switch (message.type) {
    case "search":
    case "cancelSearch": {
      const encoded = JSON.stringify(message);
      if (!decodeClientRelayMessage(encoded).ok) throw new Error("invalid search request");
      return encoded;
    }
    case "stopSearch": {
      const encoded = JSON.stringify(message);
      if (!decodeClientRelayMessage(encoded).ok) throw new Error("invalid search request");
      return encoded;
    }
    case "ping":
      return "ping";
    case "getEngineList":
      return "get_engine_list";
    case "startEngine":
      if (!Object.hasOwn(message, "engineId") || !isRelayEngineId(message.engineId)) {
        throw new Error("invalid engine id");
      }
      return `start_engine ${message.engineId}`;
    case "stopEngine":
      return "stop_engine";
    case "usi": {
      if (!Object.hasOwn(message, "command") || typeof message.command !== "string") {
        throw new Error("invalid USI command");
      }
      const command = message.command.trim();
      if (!isRelayControl(command)) {
        throw new Error("invalid USI command");
      }
      return command;
    }
    default:
      throw new Error("invalid client relay message");
  }
};
