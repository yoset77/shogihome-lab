import type { KifuSearchQuery } from "./sfen_export";
import { kifuOutcomes } from "@/common/kifu/outcome";
import { searchableStrategies, UNCLASSIFIED_STRATEGY } from "@/common/kifu/strategy_taxonomy";

export const MAX_KIFU_KEYWORD_LENGTH = 1_024;
export const MAX_KIFU_KEYWORDS = 16;
export const MAX_KIFU_KEYWORD_WORD_LENGTH = 128;
export const MAX_KIFU_SEARCH_LIMIT = 1_000;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isValidKifuSearchStartDate(value: string): boolean {
  const match = value.match(/^(\d{4})(?:\/(\d{2})(?:\/(\d{2}))?)?$/);
  if (!match) return false;
  const year = Number(match[1]);
  if (year === 0) return false;
  if (match[2] === undefined) return true;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return false;
  if (match[3] === undefined) return true;
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const day = Number(match[3]);
  return day >= 1 && day <= daysInMonth[month - 1];
}

// Normalize the dialog's year/month inputs to the API date format. The
// semantic validity of the result is decided by the shared API validator.
export function normalizeKifuSearchDateInputs(
  yearValue: string,
  monthValue: string,
): string | undefined {
  const year = yearValue.trim();
  const month = monthValue.trim();
  if (!year && !month) return undefined;
  if (!year || !/^\d{4}$/.test(year)) {
    throw new Error("Invalid search date");
  }
  let candidate = year;
  if (month) {
    if (!/^\d{2}$/.test(month)) {
      throw new Error("Invalid search date");
    }
    candidate = `${year}/${month}`;
  }
  if (!isValidKifuSearchStartDate(candidate)) {
    throw new Error("Invalid search date");
  }
  return candidate;
}

export function readKifuSearchQuery(value: unknown): KifuSearchQuery {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid search query");
  const input = value as Record<string, unknown>;
  const query: KifuSearchQuery = {};
  const limits = {
    sfen: 1_024,
    keyword: MAX_KIFU_KEYWORD_LENGTH,
    player1: 128,
    player2: 128,
    startDate: 32,
  };
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
    const text = input[key];
    if (text !== undefined) {
      if (typeof text !== "string" || text.length > limits[key])
        throw new Error("Invalid search text");
      query[key] = text;
    }
  }
  if (query.startDate && !isValidKifuSearchStartDate(query.startDate)) {
    throw new Error("Invalid search date");
  }
  if (query.keyword) {
    const words = query.keyword.split(/\s+/).filter(Boolean);
    if (
      words.length > MAX_KIFU_KEYWORDS ||
      words.some((word) => word.length > MAX_KIFU_KEYWORD_WORD_LENGTH)
    )
      throw new Error("Search keyword limit exceeded");
  }
  if (input.isStrictTurn !== undefined) {
    if (typeof input.isStrictTurn !== "boolean") throw new Error("Invalid search turn filter");
    query.isStrictTurn = input.isStrictTurn;
  }
  if (input.strategy !== undefined && input.strategy !== "") {
    if (
      input.strategy !== UNCLASSIFIED_STRATEGY &&
      !searchableStrategies.some((strategy) => strategy === input.strategy)
    )
      throw new Error("Invalid search strategy");
    query.strategy = input.strategy as KifuSearchQuery["strategy"];
  }
  if (input.outcome !== undefined && input.outcome !== "") {
    const outcome = kifuOutcomes.find((candidate) => candidate === input.outcome);
    if (!outcome) throw new Error("Invalid search outcome");
    query.outcome = outcome;
  }
  return query;
}

export function validateKifuSearchPagination(limit?: number, offset?: number): void {
  if (
    (limit !== undefined &&
      (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_KIFU_SEARCH_LIMIT)) ||
    (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0))
  )
    throw new Error("Invalid search pagination");
}
