// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DBAnalysisResult } from "@/server/database/sqlite";
import type * as EngineList from "@/server/engine/list";
import type { EngineConfig } from "@/server/engine/types";

const engineListMock = vi.hoisted(() => ({
  fetchEngineConfigs: vi.fn<typeof EngineList.fetchEngineConfigs>(),
}));

let snapshot: ReturnType<typeof EngineList.getEngineConfigCacheSnapshot>;

function updateSnapshot(configs: EngineConfig[], fetchedAt = Date.now()) {
  snapshot = { configs, revision: snapshot.revision + 1, fetchedAt };
}

vi.mock("@/server/engine/list", () => ({
  getEngineConfigCacheSnapshot: () => snapshot,
  async fetchEngineConfigs() {
    const configs = await engineListMock.fetchEngineConfigs();
    updateSnapshot(configs);
    return configs;
  },
}));

import {
  buildEngineOrderRanks,
  resetAnalysisEngineOrderForTest,
  sortAnalysisResultsForDisplay,
} from "@/server/analysis/engine_order";

function config(id: string, extra: Partial<EngineConfig> = {}): EngineConfig {
  return { id, name: id, ...extra };
}

function row(
  overrides: Partial<DBAnalysisResult> &
    Pick<DBAnalysisResult, "engine_id" | "engine_name" | "multipv">,
): DBAnalysisResult {
  return {
    engine_key: `key-${overrides.engine_id}`,
    depth: 10,
    seldepth: null,
    nodes: null,
    score_cp: 0,
    score_mate: null,
    score_bound: "exact",
    pv: "7g7f",
    updated_at: 0,
    ...overrides,
  };
}

describe("analysis engine order", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    resetAnalysisEngineOrderForTest();
    snapshot = { configs: [], revision: 0, fetchedAt: 0 };
    engineListMock.fetchEngineConfigs.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAnalysisEngineOrderForTest();
  });

  it("orders by launcher engine order, then PV rank instead of depth", async () => {
    updateSnapshot([config("c", { name: "Engine C" }), config("a", { name: "Engine A" })]);
    const results = [
      row({ engine_id: 1, engine_key: "a", engine_name: "Engine A", multipv: 2, depth: 40 }),
      row({ engine_id: 3, engine_key: "c", engine_name: "Engine C", multipv: 1, depth: 5 }),
      row({ engine_id: 1, engine_key: "a", engine_name: "Engine A", multipv: 1, depth: 10 }),
      row({
        engine_id: 2,
        engine_key: "b",
        engine_name: "Alpha (unregistered)",
        multipv: 1,
        depth: 99,
      }),
    ];

    const sorted = await sortAnalysisResultsForDisplay(results);

    expect(sorted.map((result) => `${result.engine_id}:${result.multipv}`)).toEqual([
      "3:1",
      "1:1",
      "1:2",
      "2:1",
    ]);
    expect(sorted.every((result) => !("engine_key" in result))).toBe(true);
    expect(engineListMock.fetchEngineConfigs).not.toHaveBeenCalled();
  });

  it("places a DB group at its earliest launcher member and keeps its PV rank order", async () => {
    const configs = [
      config("member-1", { analysisDBGroupId: "group-x", analysisDBGroupName: "Group X" }),
      config("other", { name: "Other" }),
      config("member-2", { analysisDBGroupId: "group-x", analysisDBGroupName: "Group X" }),
    ];
    expect([...buildEngineOrderRanks(configs)]).toEqual([
      ["group-x", 0],
      ["other", 1],
    ]);
    updateSnapshot(configs);
    const results = [
      row({ engine_id: 20, engine_key: "other", engine_name: "Other", multipv: 1 }),
      row({ engine_id: 10, engine_key: "group-x", engine_name: "Group X", multipv: 2 }),
      row({ engine_id: 10, engine_key: "group-x", engine_name: "Group X", multipv: 1 }),
    ];

    const sorted = await sortAnalysisResultsForDisplay(results);

    expect(sorted.map((result) => `${result.engine_id}:${result.multipv}`)).toEqual([
      "10:1",
      "10:2",
      "20:1",
    ]);
  });

  it("orders engines missing from the registry by natural name, engine id, and PV rank", async () => {
    engineListMock.fetchEngineConfigs.mockRejectedValue(new Error("wrapper unavailable"));
    const results = [
      row({ engine_id: 3, engine_key: "e10", engine_name: "Engine 10", multipv: 2 }),
      row({ engine_id: 2, engine_key: "e2b", engine_name: "Engine 2", multipv: 1 }),
      row({ engine_id: 1, engine_key: "e2a", engine_name: "engine 2", multipv: 1 }),
      row({ engine_id: 3, engine_key: "e10", engine_name: "Engine 10", multipv: 1 }),
      row({ engine_id: 5, engine_key: "alpha", engine_name: "Alpha", multipv: 1 }),
    ];

    const sorted = await sortAnalysisResultsForDisplay(results);

    expect(sorted.map((result) => `${result.engine_id}:${result.multipv}`)).toEqual([
      "5:1",
      "1:1",
      "2:1",
      "3:1",
      "3:2",
    ]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledOnce();
  });

  it("adopts a revised launcher order from the shared engine list cache", async () => {
    updateSnapshot([config("a"), config("b")]);
    const results = [
      row({ engine_id: 2, engine_key: "b", engine_name: "Engine B", multipv: 1 }),
      row({ engine_id: 1, engine_key: "a", engine_name: "Engine A", multipv: 1 }),
    ];
    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([1, 2]);

    updateSnapshot([config("b"), config("a")]);
    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([2, 1]);
    expect(engineListMock.fetchEngineConfigs).not.toHaveBeenCalled();
  });

  it("refreshes an expired shared snapshot on the first search without blocking it", async () => {
    vi.useFakeTimers();
    updateSnapshot([config("b"), config("a")], Date.now() - 30_000);
    engineListMock.fetchEngineConfigs.mockResolvedValue([config("a"), config("b")]);
    const results = [
      row({ engine_id: 1, engine_key: "a", engine_name: "Engine A", multipv: 1 }),
      row({ engine_id: 2, engine_key: "b", engine_name: "Engine B", multipv: 1 }),
    ];

    const stale = await sortAnalysisResultsForDisplay(results);
    expect(stale.map((result) => result.engine_id)).toEqual([2, 1]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(0);
    const refreshed = await sortAnalysisResultsForDisplay(results);
    expect(refreshed.map((result) => result.engine_id)).toEqual([1, 2]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledOnce();
  });

  it("uses the cached order and refreshes it in the background after the TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    engineListMock.fetchEngineConfigs.mockResolvedValue([
      config("a", { name: "Engine A" }),
      config("b", { name: "Engine B" }),
    ]);
    const results = [
      row({ engine_id: 2, engine_key: "b", engine_name: "Engine B", multipv: 1 }),
      row({ engine_id: 1, engine_key: "a", engine_name: "Engine A", multipv: 1 }),
    ];

    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([1, 2]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledTimes(1);
    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([1, 2]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-01-01T00:00:30.001Z"));
    engineListMock.fetchEngineConfigs.mockResolvedValue([
      config("b", { name: "Engine B" }),
      config("a", { name: "Engine A" }),
    ]);
    const stale = await sortAnalysisResultsForDisplay(results);
    expect(stale.map((result) => result.engine_id)).toEqual([1, 2]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(0);
    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([2, 1]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledTimes(2);
  });

  it("returns name order after the initial wait and applies a late fetch result", async () => {
    vi.useFakeTimers();
    let resolveFetch!: (configs: EngineConfig[]) => void;
    engineListMock.fetchEngineConfigs.mockReturnValue(
      new Promise<EngineConfig[]>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    const results = [
      row({ engine_id: 2, engine_key: "beta", engine_name: "Beta", multipv: 1 }),
      row({ engine_id: 1, engine_key: "alpha", engine_name: "Alpha", multipv: 1 }),
    ];

    let firstSettled = false;
    const first = sortAnalysisResultsForDisplay(results).then((sorted) => {
      firstSettled = true;
      return sorted;
    });
    await vi.advanceTimersByTimeAsync(149);
    await Promise.resolve();
    expect(firstSettled).toBe(false);

    const second = sortAnalysisResultsForDisplay(results);
    await vi.advanceTimersByTimeAsync(1);
    expect((await first).map((result) => result.engine_id)).toEqual([1, 2]);
    expect(firstSettled).toBe(true);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledOnce();

    resolveFetch([config("beta", { name: "Beta" }), config("alpha", { name: "Alpha" })]);
    expect((await second).map((result) => result.engine_id)).toEqual([2, 1]);
    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([2, 1]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledOnce();
  });

  it("keeps the last successful order and suppresses retries during the cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    engineListMock.fetchEngineConfigs.mockResolvedValue([
      config("a", { name: "Engine A" }),
      config("b", { name: "Engine B" }),
    ]);
    const results = [
      row({ engine_id: 2, engine_key: "b", engine_name: "Engine B", multipv: 1 }),
      row({ engine_id: 1, engine_key: "a", engine_name: "Engine A", multipv: 1 }),
    ];
    await sortAnalysisResultsForDisplay(results);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-01-01T00:00:30.001Z"));
    engineListMock.fetchEngineConfigs.mockRejectedValue(new Error("wrapper down"));
    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([1, 2]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0);

    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([1, 2]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledTimes(2);

    vi.setSystemTime(new Date("2026-01-01T00:01:00.000Z"));
    await sortAnalysisResultsForDisplay(results);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledTimes(2);

    vi.setSystemTime(new Date("2026-01-01T00:01:00.001Z"));
    engineListMock.fetchEngineConfigs.mockResolvedValue([
      config("b", { name: "Engine B" }),
      config("a", { name: "Engine A" }),
    ]);
    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([1, 2]);
    expect(engineListMock.fetchEngineConfigs).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(
      (await sortAnalysisResultsForDisplay(results)).map((result) => result.engine_id),
    ).toEqual([2, 1]);
  });

  it("skips registry resolution for empty and single-engine results", async () => {
    expect(await sortAnalysisResultsForDisplay([])).toEqual([]);
    const single = await sortAnalysisResultsForDisplay([
      row({ engine_id: 1, engine_key: "a", engine_name: "Engine A", multipv: 2 }),
      row({ engine_id: 1, engine_key: "a", engine_name: "Engine A", multipv: 1 }),
    ]);
    expect(single.map((result) => result.multipv)).toEqual([1, 2]);
    expect(engineListMock.fetchEngineConfigs).not.toHaveBeenCalled();
  });
});
