import {
  MAX_KIFU_KEYWORD_LENGTH,
  MAX_KIFU_KEYWORDS,
  MAX_KIFU_KEYWORD_WORD_LENGTH,
  MAX_KIFU_SEARCH_LIMIT,
  normalizeKifuSearchDateInputs,
  readKifuSearchQuery,
  validateKifuSearchPagination,
} from "@/common/file/kifu_search";
import { readBatchSource } from "@/common/analysis/batch";

export const invalidKifuSearchQueries = [
  { keyword: "x".repeat(MAX_KIFU_KEYWORD_LENGTH + 1) },
  {
    keyword: Array(MAX_KIFU_KEYWORDS + 1)
      .fill("x")
      .join(" "),
  },
  { keyword: "x".repeat(MAX_KIFU_KEYWORD_WORD_LENGTH + 1) },
  { player1: "x".repeat(129) },
  { player2: "x".repeat(129) },
  { startDate: "x".repeat(33) },
  { sfen: "x".repeat(1_025) },
  { keyword: ["x", "y"] },
  { isStrictTurn: "" },
  { isStrictTurn: "false" },
  { isStrictTurn: "true" },
  { strategy: "unsupported" },
  { outcome: "unindexed" },
  { outcome: null },
  { outcome: ["blackWin", "whiteWin"] },
  { startDate: "2024/1" },
  { startDate: "2024/00" },
  { startDate: "2024/13" },
  { startDate: "2024/01/00" },
  { startDate: "2024/02/30" },
  { startDate: "2023/02/29" },
  { startDate: "2024-01" },
  { startDate: "202%" },
  { startDate: "0000" },
  { startDate: " 2024" },
];

describe("shared record search validation", () => {
  it.each([null, [], ...invalidKifuSearchQueries])("rejects invalid filters: %j", (query) => {
    expect(() => readKifuSearchQuery(query)).toThrow();
    expect(() => readBatchSource({ kind: "search", search: query })).toThrow();
  });

  it("accepts boundary values and whitespace without truncating input", () => {
    const query = {
      keyword: Array(MAX_KIFU_KEYWORDS).fill("x".repeat(63)).join(" ") + " ",
      player1: "x".repeat(128),
      player2: "y".repeat(128),
      startDate: "2026/11/07",
      isStrictTurn: true,
      strategy: "unclassified" as const,
      outcome: "draw" as const,
    };
    expect(query.keyword).toHaveLength(MAX_KIFU_KEYWORD_LENGTH);
    expect(readKifuSearchQuery(query)).toEqual(query);
    expect(readBatchSource({ kind: "search", search: query })).toEqual({
      kind: "search",
      search: query,
    });
    expect(readKifuSearchQuery({ keyword: "a\t b\n c　d" }).keyword).toBe("a\t b\n c　d");
    expect(
      readKifuSearchQuery({ keyword: "x".repeat(MAX_KIFU_KEYWORD_WORD_LENGTH) }).keyword,
    ).toHaveLength(MAX_KIFU_KEYWORD_WORD_LENGTH);
  });

  it.each(["相居飛車", "振り飛車"])("accepts the strategy group filter %s", (strategy) => {
    const query = { strategy };
    expect(readKifuSearchQuery(query)).toEqual(query);
    expect(readBatchSource({ kind: "search", search: query })).toEqual({
      kind: "search",
      search: query,
    });
  });

  it.each(["0001", "1999/12", "2024", "2024/02", "2024/02/29", "9999/12/31"])(
    "accepts valid start dates: %s",
    (startDate) => {
      expect(readKifuSearchQuery({ startDate })).toEqual({ startDate });
    },
  );

  it("normalizes dialog year and month inputs", () => {
    expect(normalizeKifuSearchDateInputs("", "")).toBeUndefined();
    expect(normalizeKifuSearchDateInputs(" 2024 ", " ")).toBe("2024");
    expect(normalizeKifuSearchDateInputs("2024", "12")).toBe("2024/12");
    expect(normalizeKifuSearchDateInputs("1999", "01")).toBe("1999/01");
  });

  it.each([
    ["", "1"],
    ["24", ""],
    ["0000", ""],
    ["2024", "1"],
    ["2024", "0"],
    ["2024", "13"],
    ["2024", "1x"],
    ["2024", "001"],
    ["abcd", ""],
  ])("rejects invalid dialog date inputs: %j", (year, month) => {
    expect(() => normalizeKifuSearchDateInputs(year, month)).toThrow();
  });

  it("omits an empty outcome filter", () => {
    expect(readKifuSearchQuery({ outcome: "" })).toEqual({});
  });

  it("allows bounded numeric pagination including the default values", () => {
    expect(() => validateKifuSearchPagination()).not.toThrow();
    expect(() => validateKifuSearchPagination(1, 0)).not.toThrow();
    expect(() =>
      validateKifuSearchPagination(MAX_KIFU_SEARCH_LIMIT, Number.MAX_SAFE_INTEGER),
    ).not.toThrow();
  });

  it.each([-1, 0, 1.5, NaN, Infinity, MAX_KIFU_SEARCH_LIMIT + 1])(
    "rejects invalid limits: %s",
    (limit) => {
      expect(() => validateKifuSearchPagination(limit)).toThrow();
    },
  );
  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid offsets: %s",
    (offset) => {
      expect(() => validateKifuSearchPagination(100, offset)).toThrow();
    },
  );
});
