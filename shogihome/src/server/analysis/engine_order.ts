import type { DBAnalysisResult } from "@/server/database/sqlite";
import type { EngineConfig } from "@/server/engine/types";
import { fetchEngineConfigs, getEngineConfigCacheSnapshot } from "@/server/engine/list";

const ORDER_CACHE_TTL_MS = 30_000;
const INITIAL_FETCH_WAIT_MS = 150;
const FETCH_RETRY_COOLDOWN_MS = 30_000;

const nameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

type EngineOrderRanks = ReadonlyMap<string, number>;

let cachedRanks: EngineOrderRanks | null = null;
let cachedRevision: number | null = null;
let cachedAt = 0;
let pendingFetch: Promise<void> | null = null;
let retryAfter = 0;

/**
 * Ranks database engine keys by launcher registry order.
 * A group uses its earliest member's position; unregistered keys are absent.
 */
export function buildEngineOrderRanks(configs: readonly EngineConfig[]): EngineOrderRanks {
  const ranks = new Map<string, number>();
  configs.forEach((config, index) => {
    const key = config.analysisDBGroupId || config.id;
    if (!ranks.has(key)) ranks.set(key, index);
  });
  return ranks;
}

function compareResults(
  a: DBAnalysisResult,
  b: DBAnalysisResult,
  ranks: EngineOrderRanks | null,
): number {
  const rankA = ranks?.get(a.engine_key);
  const rankB = ranks?.get(b.engine_key);
  if (rankA !== undefined || rankB !== undefined) {
    if (rankA === undefined) return 1;
    if (rankB === undefined) return -1;
    if (rankA !== rankB) return rankA - rankB;
  } else {
    const nameCompare = nameCollator.compare(a.engine_name, b.engine_name);
    if (nameCompare !== 0) return nameCompare;
  }
  if (a.engine_id !== b.engine_id) return a.engine_id - b.engine_id;
  return a.multipv - b.multipv;
}

function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      resolve();
    }, ms);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    void promise.then(finish, finish);
  });
}

function refreshFromSnapshot(): void {
  const snapshot = getEngineConfigCacheSnapshot();
  const revisionChanged = snapshot.revision > 0 && snapshot.revision !== cachedRevision;
  const hasInitialSnapshot = cachedRanks === null && snapshot.configs.length > 0;
  if (revisionChanged || hasInitialSnapshot) {
    cachedRanks = buildEngineOrderRanks(snapshot.configs);
    cachedRevision = snapshot.revision;
    cachedAt = snapshot.fetchedAt;
  }
}

function startFetch(): Promise<void> {
  if (pendingFetch) return pendingFetch;
  const promise = fetchEngineConfigs()
    .then(() => {
      refreshFromSnapshot();
      retryAfter = 0;
    })
    .catch(() => {
      retryAfter = Date.now() + FETCH_RETRY_COOLDOWN_MS;
    })
    .finally(() => {
      if (pendingFetch === promise) pendingFetch = null;
    });
  pendingFetch = promise;
  return promise;
}

async function resolveEngineOrderRanks(): Promise<EngineOrderRanks | null> {
  const now = Date.now();
  refreshFromSnapshot();
  if (cachedRanks !== null && now - cachedAt < ORDER_CACHE_TTL_MS) {
    return cachedRanks;
  }
  if (now < retryAfter) {
    return cachedRanks;
  }
  if (pendingFetch) {
    if (cachedRanks === null) await waitAtMost(pendingFetch, INITIAL_FETCH_WAIT_MS);
    return cachedRanks;
  }
  const fetchPromise = startFetch();
  if (cachedRanks === null) {
    await waitAtMost(fetchPromise, INITIAL_FETCH_WAIT_MS);
  }
  return cachedRanks;
}

/**
 * Orders Analysis DB rows by launcher engine order, then PV rank.
 * Unregistered engines follow registered ones in natural name order.
 */
export async function sortAnalysisResultsForDisplay(
  results: readonly DBAnalysisResult[],
): Promise<Omit<DBAnalysisResult, "engine_key">[]> {
  if (results.length === 0) return [];
  const hasMultipleEngines = new Set(results.map((result) => result.engine_id)).size > 1;
  const ranks = hasMultipleEngines ? await resolveEngineOrderRanks() : null;
  return [...results].sort((a, b) => compareResults(a, b, ranks)).map(toDisplayResult);
}

function toDisplayResult(result: DBAnalysisResult): Omit<DBAnalysisResult, "engine_key"> {
  return {
    engine_id: result.engine_id,
    engine_name: result.engine_name,
    multipv: result.multipv,
    depth: result.depth,
    seldepth: result.seldepth,
    nodes: result.nodes,
    score_cp: result.score_cp,
    score_mate: result.score_mate,
    score_bound: result.score_bound,
    pv: result.pv,
    updated_at: result.updated_at,
  };
}

export function resetAnalysisEngineOrderForTest(): void {
  cachedRanks = null;
  cachedRevision = null;
  cachedAt = 0;
  pendingFetch = null;
  retryAfter = 0;
}
