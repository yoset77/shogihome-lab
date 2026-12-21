import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { buildKifuPositions, parseKifuFile } from "@/server/kifu_index/engine";
import { normalizeKifuSearchQuery } from "@/server/kifu_index/query";
import { onKifuFileEvent, syncKifuDirectory } from "@/server/kifu_index/sync";
import { STRATEGY_INDEX_VERSION } from "@/server/kifu_index/strategy";
import {
  initDatabase,
  closeDatabase,
  upsertKifuFile,
  searchKifu,
  getKifuFileByPath,
  KIFU_POSITION_INDEX_VERSION,
} from "@/server/database/kifu_index";
import { encodeText } from "@/common/helpers/encode";
import { t } from "@/common/i18n";
import { Position, Record } from "tsshogi";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

async function parseAndIndexFile(baseDir: string, relPath: string) {
  const parsed = await parseKifuFile(baseDir, relPath);
  return parsed && { metadata: parsed.metadata, positions: buildKifuPositions(parsed.first) };
}

describe("server/kifu_index/engine", () => {
  let tempDir: string;
  let dbDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-test-engine-"));
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-test-db-"));
    initDatabase(dbDir);
  });

  afterEach(() => {
    closeDatabase();
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(dbDir, { recursive: true, force: true });
  });

  it("should parse KIF file with metadata and branches", async () => {
    const kifContent = [
      "#KIF1.0",
      "対局ID：123",
      "開始日時：2023/10/01 10:00:00",
      "棋戦：テスト棋戦",
      "戦型：角換わり",
      "先手：先手太郎",
      "後手：後手次郎",
      "手合割：平手",
      "先手番",
      "手数----指手----消費時間--",
      "   1 ７六歩(77)   ( 0:01/00:00:01)",
      "   2 ３四歩(33)   ( 0:02/00:00:02)",
      "   3 ５八金右(49)   ( 0:03/00:00:03)",
      "",
      "変化：3手",
      "   3 ７八金(69)   ( 0:01/00:00:01)",
    ].join("\r\n");
    const kifPath = "test.kif";
    fs.writeFileSync(path.join(tempDir, kifPath), encodeText(kifContent, "SJIS"));

    const result = await parseAndIndexFile(tempDir, kifPath);
    expect(result).not.toBeNull();
    if (!result) return;

    expect(result.metadata.black_name).toBe("先手太郎");
    expect(result.metadata.white_name).toBe("後手次郎");
    expect(result.metadata.start_date).toBe("2023/10/01");
    expect(result.metadata.event).toBe("テスト棋戦");
    expect(result.metadata.strategy).toBe("角換わり");
    expect(result.metadata.strategy_raw).toBe("角換わり");
    expect(result.metadata.strategy_source).toBe("metadata");
    expect(result.metadata.strategy_index_version).toBe(STRATEGY_INDEX_VERSION);

    // ply 0 (initial), 1 (76歩), 2 (34歩), 3 (26歩), 3-branch (78金)
    // Total 5 positions
    expect(result.positions).toHaveLength(5);

    // Check initial position (ply 0)
    expect(result.positions[0].ply).toBe(0);
    expect(result.positions[0].sfen).toBe(
      "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -",
    );

    // Check that we have two ply 3 positions
    const ply3Positions = result.positions.filter((p) => p.ply === 3);
    expect(ply3Positions).toHaveLength(2);
  });

  it("skips an array-like JKF fork bomb during automatic indexing and continues with valid files", async () => {
    fs.writeFileSync(
      path.join(tempDir, "bad.jkf"),
      '{"header":{},"moves":[{"forks":{"length":1000000000}}]}',
    );
    fs.writeFileSync(
      path.join(tempDir, "good.kifu"),
      "戦型：角換わり\n手合割：平手\n手数----指手----\n1 ７六歩(77)\n",
    );
    await expect(parseAndIndexFile(tempDir, "bad.jkf")).resolves.toBeNull();
    await syncKifuDirectory(tempDir);
    expect(getKifuFileByPath("bad.jkf")).toBeUndefined();
    expect(getKifuFileByPath("good.kifu")).toBeDefined();
  });

  it("should parse KIF file with handicap names", async () => {
    const kifContent = [
      "#KIF1.0",
      "下手：下手太郎",
      "上手：上手次郎",
      "手合割：二枚落ち",
      "上手番",
      "手数----指手----消費時間--",
      "   1 ６二銀(71)   ( 0:01/00:00:01)",
    ].join("\r\n");
    const kifPath = "handicap.kif";
    fs.writeFileSync(path.join(tempDir, kifPath), encodeText(kifContent, "SJIS"));

    const result = await parseAndIndexFile(tempDir, kifPath);
    expect(result).not.toBeNull();
    if (!result) return;

    expect(result.metadata.black_name).toBe("下手太郎");
    expect(result.metadata.white_name).toBe("上手次郎");
  });

  it.each([
    ["投了", "blackWin"],
    ["反則勝ち", "whiteWin"],
    ["入玉勝ち", "whiteWin"],
    ["千日手", "draw"],
    ["持将棋", "draw"],
    ["引き分け", "draw"],
    ["トライ", "blackWin"],
    ["中断", "none"],
  ])("indexes a KIF mainline ending of %s as %s", async (ending, outcome) => {
    const filename = "main.kif";
    fs.writeFileSync(
      path.join(tempDir, filename),
      `戦型：角換わり\n手数----指手----\n1 ７六歩(77)\n2 ${ending}\n`,
    );
    await expect(parseKifuFile(tempDir, filename)).resolves.toMatchObject({
      metadata: { outcome },
    });
  });

  it("does not take a KIF result from the footer or a variation", async () => {
    const filename = "unfinished.kif";
    fs.writeFileSync(
      path.join(tempDir, filename),
      "手数----指手----\n1 ７六歩(77)\nまで1手で先手の勝ち\n\n変化：1手\n1 ２六歩(27)\n2 投了\n",
    );
    await expect(parseKifuFile(tempDir, filename)).resolves.toMatchObject({
      metadata: { outcome: "none" },
    });
  });

  it("ignores a KIF variation that extends the same moves as the mainline", async () => {
    const filename = "unfinished.kifu";
    fs.writeFileSync(
      path.join(tempDir, filename),
      "手数----指手----\n1 ７六歩(77)\n\n変化：1手\n1 ７六歩(77)\n2 投了\n",
    );
    await expect(parseKifuFile(tempDir, filename)).resolves.toMatchObject({
      metadata: { outcome: "none" },
    });
  });

  it.each([
    ["game.ki2", "▲７六歩\nまで1手で後手の勝ち\n", "whiteWin"],
    ["game.ki2u", "▲７六歩\nまで1手で時間切れにより後手の勝ち\n", "whiteWin"],
    ["game.ki2", "▲７六歩\nまで1手で先手の反則負け\n", "whiteWin"],
    ["game.ki2", "▲７六歩\nまで1手で投了\n", "blackWin"],
    ["game.ki2", "▲７六歩\n変化：1手\n▲２六歩\nまで1手で後手の勝ち\n", "none"],
    ["game.ki2", "▲７六歩\n変化：2手\nまで1手で後手の勝ち\n", "none"],
    [
      "game.ki2",
      "変化：1手\n▲７六歩\nまで1手で後手の勝ち\n\n変化：1手\n▲２六歩\nまで1手で先手の勝ち\n",
      "whiteWin",
    ],
    ["game.ki2", "手合割：香落ち\n上手番\n△３四歩\nまで1手で下手の勝ち\n", "blackWin"],
  ])("uses the mainline KI2 result in %s from %j", async (filename, source, outcome) => {
    fs.writeFileSync(
      path.join(tempDir, filename),
      encodeText(source, filename.endsWith(".ki2") ? "SJIS" : "UTF8"),
    );
    await expect(parseKifuFile(tempDir, filename)).resolves.toMatchObject({
      metadata: { outcome },
    });
  });

  it.each([
    ["game.csa", "PI\n+\n+7776FU\n%TIME_UP\n", "blackWin"],
    ["handicap.csa", "PI82HI\n-\n%KACHI\n", "whiteWin"],
    ["max-moves.csa", "PI\n+\n+7776FU\n%MAX_MOVES\n", "draw"],
    ["game.jkf", '{"header":{},"moves":[{},{"special":"SENNICHITE"}]}', "draw"],
    ["max-moves.jkf", '{"header":{},"moves":[{},{"special":"MAX_MOVES"}]}', "draw"],
    ["game.jkf", '{"header":{},"moves":[{"forks":[[{"special":"TORYO"}]]}]}', "none"],
  ])("indexes the parsed outcome of %s", async (filename, source, outcome) => {
    fs.writeFileSync(path.join(tempDir, filename), source);
    await expect(parseKifuFile(tempDir, filename)).resolves.toMatchObject({
      metadata: { outcome },
    });
  });

  it("indexes one representative continuation and preserves variation and ending states", async () => {
    fs.copyFileSync(
      "src/tests/testdata/kifu-search/transpositions.kif",
      path.join(tempDir, "transpositions.kif"),
    );
    const result = await parseAndIndexFile(tempDir, "transpositions.kif");
    if (!result) throw new Error("Failed to parse fixture");
    const matches = result.positions.filter((row) => row.ply === 4);
    expect(matches[0].sfen).toBe(matches[1].sfen);
    expect(matches[0]).toMatchObject({ next_move: "☗２五歩", is_variation: false });
    expect(matches[1]).toMatchObject({ next_move: "☗５六歩", is_variation: true });
    expect(result.positions[0]).toMatchObject({ ply: 0, next_move: "☗７六歩" });
    const ply5 = result.positions.filter((row) => row.ply === 5);
    expect(ply5[0].next_move).toBe("投了");
    expect(ply5[1].next_move).toBe("");
    upsertKifuFile(result.metadata, result.positions);
    expect(searchKifu({ sfen: matches[0].sfen })).toEqual([
      expect.objectContaining({
        matched_ply: 4,
        next_move: "☗２五歩",
        matched_is_variation: false,
      }),
    ]);
    expect(searchKifu({ sfen: ply5[1].sfen })[0]).toMatchObject({
      next_move: "",
      matched_is_variation: true,
    });
  });

  it("formats a continuation independently of the previous move's destination", async () => {
    fs.writeFileSync(
      path.join(tempDir, "same.kif"),
      "戦型：角換わり\n手合割：平手\n手数----指手----\n1 ７六歩(77)\n2 ３四歩(33)\n3 ２二角成(88)\n4 同銀(31)\n",
    );
    const result = await parseAndIndexFile(tempDir, "same.kif");
    if (!result) throw new Error("Failed to parse fixture");
    upsertKifuFile(result.metadata, result.positions);

    for (const [sfen, ply, next_move] of [
      ["startpos", 0, "☗７六歩"],
      ["startpos moves 7g7f 3c3d 8h2b+", 3, "☖２二銀"],
    ] as const) {
      expect(searchKifu(normalizeKifuSearchQuery({ sfen }))).toEqual([
        expect.objectContaining({ matched_ply: ply, next_move }),
      ]);
    }
  });

  it("normalizes consecutive same-destination continuations", async () => {
    const filename = "same-square.kif";
    fs.writeFileSync(
      path.join(tempDir, filename),
      [
        "手合割：平手",
        "手数----指手----",
        "1 ７六歩(77)",
        "2 ３四歩(33)",
        "3 ２六歩(27)",
        "4 ８四歩(83)",
        "5 ２五歩(26)",
        "6 ８五歩(84)",
        "7 ２四歩(25)",
        "8 同歩(23)",
        "9 同飛(28)",
      ].join("\n"),
    );
    const result = await parseAndIndexFile(tempDir, filename);
    if (!result) throw new Error("Failed to parse fixture");
    upsertKifuFile(result.metadata, result.positions);

    for (const [sfen, ply, next_move] of [
      ["startpos moves 7g7f 3c3d 2g2f 8c8d 2f2e 8d8e 2e2d", 7, "☖２四歩"],
      ["startpos moves 7g7f 3c3d 2g2f 8c8d 2f2e 8d8e 2e2d 2c2d", 8, "☗２四飛"],
    ] as const) {
      expect(searchKifu(normalizeKifuSearchQuery({ sfen }))).toEqual([
        expect.objectContaining({ matched_ply: ply, next_move }),
      ]);
    }
  });

  it("indexes every position of a handicap game without re-validating SFENs", async () => {
    const filename = "handicap-positions.kif";
    fs.writeFileSync(
      path.join(tempDir, filename),
      "手合割：二枚落ち\n上手番\n手数----指手----\n1 ６二銀(71)\n2 ７六歩(77)\n",
    );
    const result = await parseAndIndexFile(tempDir, filename);
    if (!result) throw new Error("Failed to parse fixture");

    expect(result.positions).toHaveLength(3);
    expect(result.positions[0].sfen).toBe(
      "lnsgkgsnl/9/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w -",
    );
    expect(result.positions[0].next_move).toBe("☖６二銀");
    expect(result.positions[1].next_move).toBe("☗７六歩");
  });

  it("expands a 同 continuation preserving a non-promotion suffix", () => {
    const record = new Record();
    for (const usi of ["2g2f", "3c3d", "3g3f", "3d3e", "3i3h", "3e3f", "3h3g", "3f3g"]) {
      const move = record.position.createMoveByUSI(usi);
      if (!move || !record.append(move)) throw new Error(`failed to append ${usi}`);
    }
    // The pawn captures on the promotion zone without promoting; only the
    // leading 同 may be replaced by its square.
    expect(buildKifuPositions(record.first)[7].next_move).toBe("☖３七歩不成");
  });

  it("expands a 同 gold capture to its square", () => {
    const record = new Record();
    for (const usi of [
      "7g7f",
      "3c3d",
      "5g5f",
      "3d3e",
      "5f5e",
      "3e3f",
      "5e5d",
      "3f3g",
      "5d5c",
      "3g3h",
      "4i3h",
    ]) {
      const move = record.position.createMoveByUSI(usi);
      if (!move || !record.append(move)) throw new Error(`failed to append ${usi}`);
    }
    expect(buildKifuPositions(record.first)[10].next_move).toBe("☗３八金");
  });

  it("expands a 同 continuation preserving its direction modifier", () => {
    const record = Record.newByUSI(
      "position sfen 4k4/9/9/9/9/4p4/9/3G1G3/4K4 w - 1 moves 5f5g 4h5g",
    );
    if (record instanceof Error) throw record;

    expect(record.current.displayText).toBe("☗同　金右");
    expect(buildKifuPositions(record.first).at(-2)?.next_move).toBe("☗５七金右");
  });

  it("keeps a JKF position whose SFEN is syntactically malformed", async () => {
    const board: unknown[][] = Array.from({ length: 9 }, () => Array(9).fill(null));
    board[4][0] = { kind: "OU", color: 0 };
    board[4][8] = { kind: "OU", color: 1 };
    fs.writeFileSync(
      path.join(tempDir, "bad-hand.jkf"),
      JSON.stringify({
        header: {},
        initial: { preset: "OTHER", data: { color: 0, board, hands: [{ FU: 100 }, {}] } },
        moves: [],
      }),
    );
    const result = await parseAndIndexFile(tempDir, "bad-hand.jkf");
    if (!result) throw new Error("Failed to parse fixture");
    expect(result.positions).toHaveLength(1);
    expect(result.positions[0].sfen).toBe("4K4/9/9/9/9/9/9/9/4k4 b 100P");
    expect(Position.isValidSFEN(result.positions[0].sfen)).toBe(false);
    expect(() => normalizeKifuSearchQuery({ sfen: "4K4/9/9/9/9/9/9/9/4k4 b 99PP 1" })).toThrow(
      t.serverInvalidKifuSearch,
    );
  });

  it("backfills next moves for unchanged files instead of updating only strategy metadata", async () => {
    const name = "legacy.kif";
    fs.writeFileSync(
      path.join(tempDir, name),
      "戦型：角換わり\n手合割：平手\n手数----指手----\n1 ７六歩(77)\n",
    );
    const parsed = await parseAndIndexFile(tempDir, name);
    if (!parsed) throw new Error("Failed to parse fixture");
    upsertKifuFile(
      { ...parsed.metadata, position_index_version: 0 },
      parsed.positions.map((row) => ({ sfen: row.sfen, ply: row.ply })),
    );
    const query = { sfen: parsed.positions[0].sfen };
    expect(searchKifu(query)[0].next_move).toBeNull();
    await syncKifuDirectory(tempDir);
    expect(searchKifu(query)[0].next_move).toBe("☗７六歩");
    expect(getKifuFileByPath(name)?.position_index_version).toBe(KIFU_POSITION_INDEX_VERSION);
  });

  it("preserves an unsearchable manual strategy without automatic classification", async () => {
    const kifPath = "manual-unknown.kif";
    fs.writeFileSync(
      path.join(tempDir, kifPath),
      "戦型：未判定\n手合割：平手\n手数----指手----\n1 ７六歩(77)\n",
    );

    const result = await parseAndIndexFile(tempDir, kifPath);

    expect(result?.metadata).toMatchObject({
      strategy_raw: "未判定",
      strategy_source: "metadata",
      strategy_index_version: STRATEGY_INDEX_VERSION,
    });
    expect(result?.metadata.strategy).toBeUndefined();
    expect(result?.metadata.strategy_classifier_version).toBeUndefined();
  });

  it("should index and search by position", async () => {
    const kifContent =
      "手合割：平手\n先手番\n手数----指手----消費時間--\n 1 ７g７f(76)\n 2 ３c３d(33)\n";
    const kifPath = "test.kif";
    fs.writeFileSync(path.join(tempDir, kifPath), kifContent);

    const result = await parseAndIndexFile(tempDir, kifPath);
    expect(result).not.toBeNull();
    if (!result) return;

    upsertKifuFile(result.metadata, result.positions);

    // Search for 7g7f 3c3d position
    const targetPos = result.positions[2]; // ply 2
    const searchResult = searchKifu({
      sfen: targetPos.sfen,
    });

    expect(searchResult).toHaveLength(1);
    expect(searchResult[0].file_path).toBe(kifPath);
  });

  it("should search by keyword", async () => {
    const kifContent =
      "先手：羽生善治\n後手：藤井聡太\n棋戦：竜王戦\n手合割：平手\n先手番\n手数----指手----\n 1 ７g７f(76)\n";
    const kifPath = "habu_fujii.kif";
    fs.writeFileSync(path.join(tempDir, kifPath), kifContent);

    const result = await parseAndIndexFile(tempDir, kifPath);
    if (!result) return;
    upsertKifuFile(result.metadata, result.positions);

    const search1 = searchKifu({ keyword: "羽生" });
    expect(search1).toHaveLength(1);
    expect(search1[0].black_name).toBe("羽生善治");

    const search2 = searchKifu({ keyword: "竜王" });
    expect(search2).toHaveLength(1);
    expect(search2[0].event).toBe("竜王戦");

    const search3 = searchKifu({ keyword: "藤井" });
    expect(search3).toHaveLength(1);
    expect(search3[0].white_name).toBe("藤井聡太");

    const search4 = searchKifu({ keyword: "存在しない" });
    expect(search4).toHaveLength(0);
  });

  it("does not index symlinked files or files inside symlinked directories", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-index-outside-"));
    const content = "先手：境界確認\n手合割：平手\n手数----指手----\n1 ７六歩(77)\n";
    try {
      fs.writeFileSync(path.join(tempDir, "real.kif"), content);
      fs.writeFileSync(path.join(outside, "outside.kif"), content);
      fs.symlinkSync(path.join(outside, "outside.kif"), path.join(tempDir, "outside.kif"));
      fs.symlinkSync(path.join(tempDir, "real.kif"), path.join(tempDir, "inside.kif"));
      fs.symlinkSync(outside, path.join(tempDir, "linked"), "dir");

      expect(await parseAndIndexFile(tempDir, "outside.kif")).toBeNull();
      expect(await parseAndIndexFile(tempDir, "inside.kif")).toBeNull();
      expect(await parseAndIndexFile(tempDir, "linked/outside.kif")).toBeNull();
      expect(await parseAndIndexFile(tempDir, "../outside.kif")).toBeNull();
      expect(await parseAndIndexFile(tempDir, "real.kif")).not.toBeNull();

      const linkedRoot = path.join(outside, "root");
      fs.symlinkSync(tempDir, linkedRoot, "dir");
      expect(await parseAndIndexFile(linkedRoot, "real.kif")).not.toBeNull();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects a file replaced by a symlink between validation and opening", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-index-outside-"));
    const name = "swapped.kif";
    const content = "先手：境界確認\n手合割：平手\n手数----指手----\n1 ７六歩(77)\n";
    fs.writeFileSync(path.join(tempDir, name), content);
    fs.writeFileSync(path.join(outside, name), content);
    const originalOpen = fs.promises.open.bind(fs.promises);
    const open = vi.spyOn(fs.promises, "open").mockImplementation((...args) => {
      fs.rmSync(path.join(tempDir, name));
      fs.symlinkSync(path.join(outside, name), path.join(tempDir, name));
      return originalOpen(...args);
    });
    try {
      expect(await parseAndIndexFile(tempDir, name)).toBeNull();
    } finally {
      open.mockRestore();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("removes an indexed file when a change event replaces it with a symlink", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-index-outside-"));
    const name = "replaced.kif";
    const content = "先手：境界確認\n手合割：平手\n手数----指手----\n1 ７六歩(77)\n";
    try {
      fs.writeFileSync(path.join(tempDir, name), content);
      fs.writeFileSync(path.join(outside, name), content);
      await syncKifuDirectory(tempDir);
      expect(searchKifu({ keyword: "境界確認" })).toHaveLength(1);

      fs.rmSync(path.join(tempDir, name));
      fs.symlinkSync(path.join(outside, name), path.join(tempDir, name));
      onKifuFileEvent("change", tempDir, name);
      await vi.waitFor(() => expect(searchKifu({ keyword: "境界確認" })).toHaveLength(0), {
        timeout: 3000,
      });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("drops stale descendants when a watched directory is removed", async () => {
    fs.mkdirSync(path.join(tempDir, "games"));
    fs.writeFileSync(
      path.join(tempDir, "games", "game.kif"),
      "先手：境界確認\n手合割：平手\n手数----指手----\n1 ７六歩(77)\n",
    );
    await syncKifuDirectory(tempDir);
    expect(searchKifu({ keyword: "境界確認" })).toHaveLength(1);
    fs.rmSync(path.join(tempDir, "games"), { recursive: true });
    onKifuFileEvent("unlinkDir", tempDir, "games");
    await vi.waitFor(() => expect(searchKifu({ keyword: "境界確認" })).toHaveLength(0), {
      timeout: 3000,
    });
  });

  it("removes previously indexed files replaced by symlinks during a full sync", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-index-outside-"));
    const name = "replaced.kif";
    const content = "先手：境界確認\n手合割：平手\n手数----指手----\n1 ７六歩(77)\n";
    try {
      fs.writeFileSync(path.join(tempDir, name), content);
      fs.writeFileSync(path.join(outside, name), content);
      await syncKifuDirectory(tempDir);
      expect(searchKifu({ keyword: "境界確認" })).toHaveLength(1);
      fs.rmSync(path.join(tempDir, name));
      fs.symlinkSync(path.join(outside, name), path.join(tempDir, name));
      await syncKifuDirectory(tempDir);
      expect(searchKifu({ keyword: "境界確認" })).toHaveLength(0);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
