import { describe, expect, it } from "vitest";
import { decodeKifuPrecedents, decodeKifuSearchStatistics } from "@/common/file/kifu_statistics";

const valid = {
  total: 1,
  generatedAt: 100,
  strategies: [{ strategy: "角換わり", count: 1 }],
  players: [{ name: "A", black: 1, white: 1, total: 2 }],
  otherPlayers: { black: 0, white: 0, total: 0 },
};

const validNextMoves = {
  total: 3,
  generatedAt: 100,
  strategies: [{ strategy: "角換わり", count: 3 }],
  players: [{ name: "A", black: 3, white: 3, total: 6 }],
  otherPlayers: { black: 0, white: 0, total: 0 },
  nextMoves: [
    { move: "☗２五歩", count: 1 },
    { move: "", count: 1 },
    { move: null, count: 1 },
  ],
};

const outcomes = { blackWin: 0, whiteWin: 0, draw: 0, none: 0, unindexed: 1 };

describe("decodeKifuPrecedents", () => {
  const game = {
    id: 1,
    file_path: "game.kif",
    black_name: null,
    white_name: null,
    start_date: null,
    event: null,
    outcome: null,
    next_move: null,
    matched_ply: 0,
  };
  const response = {
    sfen: "position",
    total: 1,
    outcomes,
    nextMoves: [{ move: null, count: 1 }],
    results: [game],
  };

  it("requires valid preview targets, bounded rows and consistent totals", () => {
    expect(decodeKifuPrecedents(response)).toEqual(response);
    for (const invalid of [
      { sfen: "" },
      { results: [] },
      { results: [{ ...game, matched_ply: -1 }] },
      { results: [{ ...game, outcome: "unknown" }] },
      { results: [{ ...game, next_move: 1 }] },
      { results: [{ ...game, next_move: undefined }] },
      { outcomes: { ...outcomes, none: 1 } },
      { nextMoves: [] },
      { indexing: { total: 10, indexed: -1 } },
      {
        total: 101,
        outcomes: { ...outcomes, unindexed: 101 },
        nextMoves: [{ move: null, count: 101 }],
        results: Array.from({ length: 101 }, (_, id) => ({ ...game, id })),
      },
    ]) {
      expect(decodeKifuPrecedents({ ...response, ...invalid })).toBeNull();
    }
  });
});

describe("decodeKifuSearchStatistics", () => {
  it("accepts consistent aggregates and empty results", () => {
    expect(decodeKifuSearchStatistics(valid)).toEqual(valid);
    expect(
      decodeKifuSearchStatistics({
        total: 0,
        generatedAt: 100,
        strategies: [],
        players: [],
        otherPlayers: { black: 0, white: 0, total: 0 },
      }),
    ).not.toBeNull();
  });
  it("accepts the top fifty players when omitted appearances complete the totals", () => {
    const statistics = {
      ...valid,
      total: 60,
      strategies: [{ strategy: "角換わり", count: 60 }],
      players: Array.from({ length: 50 }, (_, index) => ({
        name: `Player ${index}`,
        black: 1,
        white: 1,
        total: 2,
      })),
      otherPlayers: { black: 10, white: 10, total: 20 },
    };
    expect(decodeKifuSearchStatistics(statistics)).toEqual(statistics);
  });
  it("accepts next move aggregates including empty and unavailable moves", () => {
    expect(decodeKifuSearchStatistics(validNextMoves)).toEqual(validNextMoves);
    expect(
      decodeKifuSearchStatistics({ ...valid, nextMoves: [{ move: "☗２五歩", count: 1 }] }),
    ).not.toBeNull();
  });
  it("accepts outcome aggregates with a separate count of records not yet indexed", () => {
    expect(decodeKifuSearchStatistics({ ...valid, outcomes })).toEqual({ ...valid, outcomes });
  });
  it.each([
    null,
    [],
    { ...valid, total: -1 },
    { ...valid, generatedAt: "now" },
    { ...valid, strategies: [{ strategy: "unsupported", count: 1 }] },
    { ...valid, strategies: [{ strategy: "raw-only", count: 2 }] },
    { ...valid, players: [{ name: "A", black: 1, white: 0, total: 2 }] },
    { ...valid, players: [{ name: 42, black: 1, white: 1, total: 2 }] },
    { ...valid, players: [{ name: "A", black: 2, white: 0, total: 2 }] },
    { ...valid, otherPlayers: undefined },
    { ...valid, otherPlayers: null },
    { ...valid, otherPlayers: { black: "0", white: 0, total: 0 } },
    { ...valid, otherPlayers: { black: -1, white: 1, total: 0 } },
    { ...valid, otherPlayers: { black: 0, white: 0, total: 1 } },
    { ...valid, otherPlayers: { black: 1, white: 0, total: 1 } },
    { ...valid, outcomes: { ...outcomes, unindexed: undefined } },
    { ...valid, outcomes: { ...outcomes, none: -1 } },
    { ...valid, outcomes: { ...outcomes, blackWin: 1 } },
    {
      ...valid,
      total: 51,
      strategies: [{ strategy: "角換わり", count: 51 }],
      players: Array.from({ length: 51 }, (_, index) => ({
        name: `Player ${index}`,
        black: 1,
        white: 1,
        total: 2,
      })),
    },
    { ...valid, nextMoves: "invalid" },
    { ...valid, nextMoves: [{ move: 42, count: 1 }] },
    { ...valid, nextMoves: [{ move: "☗２五歩" }] },
    { ...valid, nextMoves: [{ move: "☗２五歩", count: -1 }] },
    { ...valid, nextMoves: [] },
    { ...valid, nextMoves: [{ move: null, count: 2 }] },
    {
      ...validNextMoves,
      nextMoves: [
        { move: "☗２五歩", count: 1 },
        { move: "☗２五歩", count: 2 },
      ],
    },
  ])("rejects malformed or inconsistent aggregates", (value) => {
    expect(decodeKifuSearchStatistics(value)).toBeNull();
  });
});
