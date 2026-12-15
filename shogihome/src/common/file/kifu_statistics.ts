import { searchableStrategies, type SearchableStrategy } from "@/common/kifu/strategy_taxonomy";
import { kifuOutcomes, type KifuOutcome } from "@/common/kifu/outcome";

export const KIFU_STATISTICS_PLAYER_LIMIT = 50;
export const KIFU_PRECEDENT_LIMIT = 100;

export type KifuStatisticsStrategy = SearchableStrategy | "raw-only" | "unclassified";

// move is the recorded continuation of the representative position: an empty
// string means no continuation, and null means the next move is not indexed yet.
export interface KifuStatisticsNextMove {
  move: string | null;
  count: number;
}

export type KifuStatisticsOutcomes = Record<KifuOutcome | "unindexed", number>;
const outcomeFields = [...kifuOutcomes, "unindexed"] as const;

export interface KifuPrecedent {
  id: number;
  file_path: string;
  black_name: string | null;
  white_name: string | null;
  start_date: string | null;
  event: string | null;
  outcome: KifuOutcome | null;
  next_move: string | null;
  matched_ply: number;
}

export interface KifuPrecedents {
  sfen: string;
  total: number;
  outcomes: KifuStatisticsOutcomes;
  nextMoves: KifuStatisticsNextMove[];
  results: KifuPrecedent[];
  indexing?: { total: number; indexed: number };
}

export interface KifuSearchStatistics {
  total: number;
  generatedAt: number;
  strategies: { strategy: KifuStatisticsStrategy; count: number }[];
  players: { name: string | null; black: number; white: number; total: number }[];
  otherPlayers: { black: number; white: number; total: number };
  outcomes?: KifuStatisticsOutcomes;
  nextMoves?: KifuStatisticsNextMove[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isOutcomeCounts = (value: unknown, total: number): value is KifuStatisticsOutcomes =>
  isObject(value) &&
  outcomeFields.every((field) => isCount(value[field])) &&
  outcomeFields.reduce((sum, field) => sum + (value[field] as number), 0) === total;
const isNextMove = (value: unknown): value is KifuStatisticsNextMove =>
  isObject(value) &&
  (typeof value.move === "string" || value.move === null) &&
  isCount(value.count);
const isNextMoveCounts = (value: unknown, total: number): value is KifuStatisticsNextMove[] =>
  Array.isArray(value) &&
  value.every(isNextMove) &&
  new Set(value.map((row) => row.move)).size === value.length &&
  value.reduce((sum, row) => sum + row.count, 0) === total;
const isPlayerCounts = (value: unknown): value is KifuSearchStatistics["otherPlayers"] =>
  isObject(value) &&
  isCount(value.black) &&
  isCount(value.white) &&
  isCount(value.total) &&
  value.total === value.black + value.white;

function isPrecedent(value: unknown): value is KifuPrecedent {
  return (
    isObject(value) &&
    isCount(value.id) &&
    typeof value.file_path === "string" &&
    value.file_path.length > 0 &&
    [value.black_name, value.white_name, value.start_date, value.event, value.next_move].every(
      (text) => text === null || typeof text === "string",
    ) &&
    (value.outcome === null || kifuOutcomes.some((outcome) => outcome === value.outcome)) &&
    isCount(value.matched_ply)
  );
}

export function decodeKifuPrecedents(value: unknown): KifuPrecedents | null {
  if (
    !isObject(value) ||
    typeof value.sfen !== "string" ||
    !value.sfen ||
    !isCount(value.total) ||
    !isOutcomeCounts(value.outcomes, value.total) ||
    !isNextMoveCounts(value.nextMoves, value.total) ||
    !Array.isArray(value.results) ||
    value.results.length !== Math.min(value.total, KIFU_PRECEDENT_LIMIT) ||
    !value.results.every(isPrecedent) ||
    new Set(value.results.map((row) => row.id)).size !== value.results.length ||
    (value.indexing !== undefined &&
      (!isObject(value.indexing) ||
        !isCount(value.indexing.total) ||
        !isCount(value.indexing.indexed)))
  )
    return null;
  return value as unknown as KifuPrecedents;
}

export function decodeKifuSearchStatistics(value: unknown): KifuSearchStatistics | null {
  if (
    !isObject(value) ||
    !isCount(value.total) ||
    !isCount(value.generatedAt) ||
    !Array.isArray(value.strategies) ||
    !Array.isArray(value.players) ||
    value.players.length > KIFU_STATISTICS_PLAYER_LIMIT ||
    !isPlayerCounts(value.otherPlayers)
  )
    return null;
  if (
    !value.strategies.every(
      (row: unknown) =>
        isObject(row) &&
        isCount(row.count) &&
        [...searchableStrategies, "raw-only", "unclassified"].includes(row.strategy as string),
    )
  )
    return null;
  if (
    !value.players.every(
      (row: unknown) =>
        isObject(row) && (row.name === null || typeof row.name === "string") && isPlayerCounts(row),
    )
  )
    return null;
  if (value.nextMoves !== undefined && !isNextMoveCounts(value.nextMoves, value.total)) return null;
  if (value.outcomes !== undefined && !isOutcomeCounts(value.outcomes, value.total)) return null;
  const statistics = value as unknown as KifuSearchStatistics;
  const playerTotals = statistics.players.reduce(
    (sum, row) => ({
      black: sum.black + row.black,
      white: sum.white + row.white,
      total: sum.total + row.total,
    }),
    statistics.otherPlayers,
  );
  if (
    statistics.strategies.reduce((sum, row) => sum + row.count, 0) !== statistics.total ||
    playerTotals.black !== statistics.total ||
    playerTotals.white !== statistics.total ||
    playerTotals.total !== statistics.total * 2
  )
    return null;
  return statistics;
}
