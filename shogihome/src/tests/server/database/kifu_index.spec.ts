import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { decodeKifuPrecedents } from "@/common/file/kifu_statistics";
import { strategyGroups } from "@/common/kifu/strategy_taxonomy";
import {
  initDatabase,
  closeDatabase,
  upsertKifuFile,
  deleteKifuFile,
  getKifuFileByPath,
  searchKifu,
  getKifuPrecedents,
  getKifuSearchCount,
  getKifuSearchStatistics,
  getKifuSearchFilePaths,
  getKifuCount,
  backfillKifuFileMetadata,
  KifuFileMetadata,
} from "@/server/database/kifu_index";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

describe("server/database/kifu_index", () => {
  const testDataDir = path.join(__dirname, "test_kifu_data");

  beforeEach(() => {
    if (fs.existsSync(testDataDir)) {
      try {
        fs.rmSync(testDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    initDatabase(testDataDir);
  });

  afterEach(() => {
    closeDatabase();
    if (fs.existsSync(testDataDir)) {
      try {
        fs.rmSync(testDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  function makeMetadata(filePath: string): Omit<KifuFileMetadata, "indexed_at"> {
    return {
      file_path: filePath,
      mtime: Date.now(),
      size: 1000,
      black_name: "Player A",
      white_name: "Player B",
      start_date: "2024/01/01",
      event: "Test Event",
    };
  }

  function getPositionCount(): number {
    const testDb = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    try {
      const row = testDb.prepare("SELECT COUNT(*) AS count FROM positions").get() as {
        count: number;
      };
      return row.count;
    } finally {
      testDb.close();
    }
  }

  it("should return matched_ply when searching by position", () => {
    const positions = [
      { sfen: "pos1", ply: 0 },
      { sfen: "pos2", ply: 5 },
      { sfen: "pos3", ply: 10 },
    ];

    upsertKifuFile(makeMetadata("test1.kif"), positions);

    const results = searchKifu({ sfen: "pos2" });
    expect(results.length).toBe(1);
    expect(results[0].file_path).toBe("test1.kif");
    expect(results[0].matched_ply).toBe(5);
  });

  it("rejects invalid filters and pagination even for internal callers", () => {
    for (const query of [
      { keyword: "x".repeat(129) },
      { keyword: Array(17).fill("x").join(" ") },
      { player1: "x".repeat(129) },
    ]) {
      for (const search of [
        searchKifu,
        getKifuSearchCount,
        getKifuSearchStatistics,
        getKifuSearchFilePaths,
      ])
        expect(() => search(query)).toThrow();
    }
    for (const pagination of [
      { limit: -1 },
      { limit: 0 },
      { limit: 1001 },
      { offset: -1 },
      { offset: Number.MAX_SAFE_INTEGER + 1 },
    ])
      expect(() => searchKifu(pagination)).toThrow();
  });

  it("stores internal inference metadata but exposes only the search-safe strategy fields", () => {
    const metadata = makeMetadata("strategy.kif");
    metadata.strategy = "角換わり";
    metadata.strategy_source = "inferred";
    metadata.strategy_score = 0.99;
    metadata.strategy_classifier_version = "v3-12-24-moves";
    metadata.strategy_index_version = 1;
    upsertKifuFile(metadata, [{ sfen: "pos1", ply: 0 }]);

    const results = searchKifu({ strategy: "角換わり" });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      strategy: "角換わり",
      strategy_source: "inferred",
    });
    expect(results[0]).not.toHaveProperty("strategy_score");
    expect(getKifuFileByPath("strategy.kif")).toMatchObject({
      strategy_score: 0.99,
      strategy_classifier_version: "v3-12-24-moves",
    });
    expect(getKifuSearchCount({ strategy: "相掛かり" })).toBe(0);
    expect(getKifuSearchFilePaths({ strategy: "角換わり" })).toEqual(["strategy.kif"]);
  });

  it("searches only files without strategy metadata as unclassified", () => {
    const unclassified = makeMetadata("unclassified.kif");
    const rawOnly = makeMetadata("raw-only.kif");
    rawOnly.strategy_raw = "未判定";
    const classified = makeMetadata("classified.kif");
    classified.strategy = "その他";

    upsertKifuFile(unclassified, []);
    upsertKifuFile(rawOnly, []);
    upsertKifuFile(classified, []);

    const results = searchKifu({ strategy: "unclassified" });
    expect(results.map((result) => result.file_path)).toEqual(["unclassified.kif"]);
    expect(getKifuSearchCount({ strategy: "unclassified" })).toBe(1);
    expect(getKifuSearchFilePaths({ strategy: "unclassified" })).toEqual(["unclassified.kif"]);
  });

  it("searches strategy groups as the union of their standard classifications", () => {
    for (const strategy of ["相掛かり", "角換わり", "横歩取り", "矢倉", "雁木"] as const) {
      upsertKifuFile({ ...makeMetadata(`strategy-${strategy}.kif`), strategy }, []);
    }
    for (const strategy of [
      "中飛車",
      "四間飛車",
      "三間飛車",
      "向かい飛車",
      "角交換型振り飛車",
      "相振り飛車",
    ] as const) {
      upsertKifuFile({ ...makeMetadata(`strategy-${strategy}.kif`), strategy }, []);
    }
    upsertKifuFile({ ...makeMetadata("strategy-その他.kif"), strategy: "その他" }, []);
    upsertKifuFile({ ...makeMetadata("strategy-raw.kif"), strategy_raw: "未知の戦型" }, []);
    upsertKifuFile(makeMetadata("strategy-unclassified.kif"), []);

    for (const group of strategyGroups) {
      const expectedPaths = group.strategies.map((strategy) => `strategy-${strategy}.kif`).sort();
      const results = searchKifu({ strategy: group.name });
      expect(results.map((result) => result.file_path).sort()).toEqual(expectedPaths);
      expect(getKifuSearchCount({ strategy: group.name })).toBe(expectedPaths.length);
      expect(getKifuSearchFilePaths({ strategy: group.name }).sort()).toEqual(expectedPaths);
      expect(searchKifu({ strategy: group.name, keyword: group.strategies[0] })).toHaveLength(1);
      const statistics = getKifuSearchStatistics({ strategy: group.name });
      expect(statistics.total).toBe(expectedPaths.length);
      expect(statistics.strategies.map((row) => row.strategy).sort()).toEqual(
        [...group.strategies].sort(),
      );
    }
  });

  it("migrates an existing index and marks legacy rows for strategy backfill", () => {
    closeDatabase();
    fs.rmSync(path.join(testDataDir, "kifu_index.db"), { force: true });
    const legacyDb = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    legacyDb.exec(`
      CREATE TABLE IF NOT EXISTS kifu_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_path TEXT UNIQUE NOT NULL,
        mtime INTEGER NOT NULL,
        size INTEGER NOT NULL,
        black_name TEXT,
        white_name TEXT,
        start_date TEXT,
        event TEXT,
        strategy TEXT,
        strategy_source TEXT,
        strategy_score REAL,
        strategy_model_version TEXT,
        strategy_alternatives TEXT,
        indexed_at INTEGER NOT NULL
      );
      INSERT INTO kifu_files (file_path, mtime, size, strategy, strategy_source, indexed_at)
      VALUES ('legacy.kif', 1, 1, 'experimental-label', 'experimental', 1);
    `);
    legacyDb.close();

    initDatabase(testDataDir);
    const migratedDb = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    try {
      const row = migratedDb
        .prepare(
          "SELECT strategy, strategy_raw, strategy_source, strategy_score, strategy_classifier_version, strategy_index_version FROM kifu_files",
        )
        .get() as Record<string, null>;
      expect(row).toEqual({
        strategy: null,
        strategy_raw: null,
        strategy_source: null,
        strategy_score: null,
        strategy_classifier_version: null,
        strategy_index_version: 0,
      });
      expect(migratedDb.prepare("PRAGMA user_version").get()).toEqual({ user_version: 4 });
    } finally {
      migratedDb.close();
    }
  });

  it("keeps the index disabled when its schema version is newer", () => {
    closeDatabase();
    fs.rmSync(path.join(testDataDir, "kifu_index.db"), { force: true });
    const futureDb = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    futureDb.exec("PRAGMA user_version = 5");
    futureDb.close();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      expect(() => initDatabase(testDataDir)).not.toThrow();
      expect(getKifuCount()).toBe(0);
      expect(searchKifu({})).toEqual([]);

      fs.rmSync(path.join(testDataDir, "kifu_index.db"), { force: true });
      initDatabase(testDataDir);
      upsertKifuFile(makeMetadata("recovered.kif"), []);
      expect(getKifuCount()).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("rebuilds the optimized indexes when migrating from schema version 3", () => {
    const positionQuery = { sfen: "shared" };
    upsertKifuFile(
      {
        ...makeMetadata("legacy.kif"),
        strategy: "角換わり",
        strategy_index_version: 1,
        position_index_version: 1,
        outcome: "blackWin",
      },
      [{ sfen: "shared", ply: 4, next_move: "☗７六歩" }],
    );
    const beforePath = getKifuFileByPath("legacy.kif");
    const beforeSearch = searchKifu({ ...positionQuery, startDate: "2024/01" });
    expect(beforeSearch).toHaveLength(1);

    // Downgrade only the index definitions and schema version, keeping the
    // current tables and rows intact.
    closeDatabase();
    const legacyDb = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    legacyDb.exec(`
      DROP INDEX idx_kifu_files_sort;
      CREATE INDEX idx_kifu_files_sort ON kifu_files(start_date DESC, indexed_at DESC);
      DROP INDEX idx_kifu_positions_lookup;
      CREATE INDEX idx_kifu_positions_lookup ON kifu_positions(position_id);
      ALTER TABLE positions ADD COLUMN sfen_hash INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX idx_positions_hash ON positions(sfen_hash);
      PRAGMA user_version = 3;
    `);
    const legacySchemaVersion = legacyDb.prepare("PRAGMA schema_version").get();
    legacyDb.close();

    initDatabase(testDataDir);
    expect(getKifuFileByPath("legacy.kif")).toEqual(beforePath);
    expect(searchKifu({ ...positionQuery, startDate: "2024/01" })).toEqual(beforeSearch);

    const migratedDb = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    try {
      expect(migratedDb.prepare("PRAGMA user_version").get()).toEqual({ user_version: 4 });
      expect(migratedDb.prepare("PRAGMA schema_version").get()).not.toEqual(legacySchemaVersion);
      const indexes = migratedDb
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('idx_kifu_files_sort', 'idx_kifu_positions_lookup', 'idx_positions_hash') ORDER BY name",
        )
        .all() as { name: string; sql: string }[];
      expect(indexes).toEqual([
        {
          name: "idx_kifu_files_sort",
          sql: expect.stringContaining("ON kifu_files(start_date, indexed_at)"),
        },
        {
          name: "idx_kifu_positions_lookup",
          sql: expect.stringContaining(
            "ON kifu_positions(position_id, is_variation, kifu_id, ply, next_move)",
          ),
        },
      ]);
      expect(
        (migratedDb.prepare("PRAGMA table_info(positions)").all() as { name: string }[]).map(
          (column) => column.name,
        ),
      ).toEqual(["id", "sfen"]);
    } finally {
      migratedDb.close();
    }

    // Reinitializing an up-to-date database must not rebuild its indexes.
    const schemaVersion = (() => {
      const db = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
      try {
        return db.prepare("PRAGMA schema_version").get();
      } finally {
        db.close();
      }
    })();
    initDatabase(testDataDir);
    expect(getKifuCount()).toBe(1);
    expect(getKifuFileByPath("legacy.kif")).toEqual(beforePath);
    const restartedDb = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    try {
      expect(restartedDb.prepare("PRAGMA schema_version").get()).toEqual(schemaVersion);
    } finally {
      restartedDb.close();
    }
  });

  it("searches start dates by prefix range at year, month, and day precision", () => {
    for (const [filePath, startDate] of [
      ["year-only.kif", "2024"],
      ["month.kif", "2024/01"],
      ["day.kif", "2024/01/01"],
      ["february.kif", "2024/02/01"],
      ["december.kif", "2024/12"],
      ["next-year.kif", "2025"],
      ["undated.kif", undefined],
    ] as const) {
      upsertKifuFile({ ...makeMetadata(filePath), start_date: startDate }, []);
    }

    const pathsFor = (startDate: string) =>
      searchKifu({ startDate })
        .map((row) => row.file_path)
        .sort();
    expect(pathsFor("2024")).toEqual([
      "day.kif",
      "december.kif",
      "february.kif",
      "month.kif",
      "year-only.kif",
    ]);
    expect(pathsFor("2024/01")).toEqual(["day.kif", "month.kif"]);
    expect(pathsFor("2024/01/01")).toEqual(["day.kif"]);
    expect(pathsFor("2024/12")).toEqual(["december.kif"]);
    expect(getKifuSearchCount({ startDate: "2024" })).toBe(5);
    expect(() => searchKifu({ startDate: "2024/1" })).toThrow();
    expect(() => searchKifu({ startDate: "2024/13" })).toThrow();
  });

  it("searches start dates at month, leap-day, and year boundaries", () => {
    for (const [filePath, startDate] of [
      ["september-09.kif", "2024/09/09"],
      ["september-30.kif", "2024/09/30"],
      ["october.kif", "2024/10"],
      ["leap-day.kif", "2024/02/29"],
      ["year-end.kif", "2024/12/31"],
      ["max-year.kif", "9999/12/31"],
    ] as const) {
      upsertKifuFile({ ...makeMetadata(filePath), start_date: startDate }, []);
    }

    const pathsFor = (startDate: string) =>
      searchKifu({ startDate })
        .map((row) => row.file_path)
        .sort();
    expect(pathsFor("2024/09")).toEqual(["september-09.kif", "september-30.kif"]);
    expect(pathsFor("2024/09/09")).toEqual(["september-09.kif"]);
    expect(pathsFor("2024/02/29")).toEqual(["leap-day.kif"]);
    expect(pathsFor("2024/12")).toEqual(["year-end.kif"]);
    expect(pathsFor("2024/12/31")).toEqual(["year-end.kif"]);
    expect(pathsFor("9999")).toEqual(["max-year.kif"]);
    expect(pathsFor("9999/12/31")).toEqual(["max-year.kif"]);
  });

  it("orders equal dates by indexed_at then id, with null dates last", () => {
    for (const [filePath, startDate] of [
      ["first.kif", "2024/05/01"],
      ["second.kif", "2024/05/01"],
      ["third.kif", "2024/05/01"],
      ["undated.kif", undefined],
      ["dated-later.kif", "2024/05/02"],
    ] as const) {
      upsertKifuFile({ ...makeMetadata(filePath), start_date: startDate }, []);
    }

    // Force deterministic indexed_at values, including ties broken by id.
    closeDatabase();
    const db = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    try {
      const update = db.prepare("UPDATE kifu_files SET indexed_at = ? WHERE file_path = ?");
      for (const [filePath, indexedAt] of [
        ["first.kif", 1000],
        ["second.kif", 3000],
        ["third.kif", 3000],
        ["undated.kif", 9999],
        ["dated-later.kif", 1],
      ] as const) {
        update.run(indexedAt, filePath);
      }
    } finally {
      db.close();
    }
    initDatabase(testDataDir);

    expect(searchKifu({}).map((row) => row.file_path)).toEqual([
      "dated-later.kif",
      "third.kif",
      "second.kif",
      "first.kif",
      "undated.kif",
    ]);
  });

  it("updates only strategy fields during a backfill", () => {
    const metadata = makeMetadata("backfill.kif");
    upsertKifuFile(metadata, [{ sfen: "pos1", ply: 0 }]);
    backfillKifuFileMetadata(
      {
        ...metadata,
        strategy: "角換わり",
        strategy_source: "rule",
        strategy_classifier_version: "rules-v2",
        strategy_index_version: 1,
      },
      getKifuFileByPath("backfill.kif")!,
    );

    expect(searchKifu({ strategy: "角換わり" })).toHaveLength(1);
    expect(searchKifu({ sfen: "pos1" })).toHaveLength(1);
  });

  it("keeps the first registered occurrence when the same position appears multiple times", () => {
    const positions = [
      { sfen: "pos1", ply: 0 },
      { sfen: "shared", ply: 10 },
      { sfen: "pos3", ply: 15 },
      { sfen: "shared", ply: 2 },
      { sfen: "shared", ply: 50 },
    ];

    upsertKifuFile(makeMetadata("test1.kif"), positions);

    const results = searchKifu({ sfen: "shared" });
    expect(results.length).toBe(1);
    expect(results[0].matched_ply).toBe(10);
  });

  it("reuses shared positions and links newly inserted positions", () => {
    upsertKifuFile(makeMetadata("first.kif"), [
      { sfen: "shared", ply: 4, next_move: "☗７六歩" },
      { sfen: "unique-first", ply: 6 },
    ]);
    upsertKifuFile(makeMetadata("second.kif"), [
      { sfen: "shared", ply: 2, next_move: "☗２六歩" },
      { sfen: "unique-second", ply: 8 },
    ]);

    expect(getPositionCount()).toBe(3);
    expect(searchKifu({ sfen: "shared" })).toMatchObject([
      { file_path: "second.kif", matched_ply: 2, next_move: "☗２六歩" },
      { file_path: "first.kif", matched_ply: 4, next_move: "☗７六歩" },
    ]);
    expect(searchKifu({ sfen: "unique-first" })).toMatchObject([
      { file_path: "first.kif", matched_ply: 6 },
    ]);
    expect(searchKifu({ sfen: "unique-second" })).toMatchObject([
      { file_path: "second.kif", matched_ply: 8 },
    ]);

    deleteKifuFile("first.kif");
    expect(getPositionCount()).toBe(2);
    expect(searchKifu({ sfen: "shared" })).toMatchObject([{ file_path: "second.kif" }]);
    expect(searchKifu({ sfen: "unique-first" })).toEqual([]);
    expect(searchKifu({ sfen: "unique-second" })).toMatchObject([{ file_path: "second.kif" }]);
  });

  it("preserves unique position matches and ordering with pagination", () => {
    const positions = [
      { sfen: "shared", ply: 10, next_move: "☗２五歩" },
      { sfen: "shared", ply: 2, next_move: "☗５六歩" },
      { sfen: "different", ply: 20 },
    ];
    for (const [filePath, startDate] of [
      ["older.kif", "2024/05/01"],
      ["latest.kif", "2024/05/03"],
      ["newer.kif", "2024/05/02"],
    ]) {
      upsertKifuFile({ ...makeMetadata(filePath), start_date: startDate }, positions);
    }
    upsertKifuFile(makeMetadata("unrelated.kif"), [{ sfen: "other", ply: 0 }]);

    const query = { sfen: "shared" };
    const paths = ["latest.kif", "newer.kif", "older.kif"];
    const results = searchKifu(query);
    expect(results.map((row) => row.file_path)).toEqual(paths);
    for (const row of results) {
      expect(row).toMatchObject({ matched_ply: 10, matched_sfen: "shared", next_move: "☗２五歩" });
    }
    expect(searchKifu({ ...query, limit: 1, offset: 1 })).toEqual([results[1]]);
    expect(getKifuSearchCount({ ...query, limit: 1, offset: 1 })).toBe(3);
    expect(getKifuSearchCount({ ...query, sfen: "missing" })).toBe(0);
    expect(getKifuSearchCount({})).toBe(4);
    expect(getKifuSearchFilePaths({ ...query, limit: 1, offset: 1 })).toEqual(paths);
    expect(getKifuSearchFilePaths(query, { strict: true, limit: 1 })).toEqual(paths.slice(0, 2));
    expect(getKifuSearchFilePaths(query, { strict: true, limit: 3 })).toEqual(paths);
  });

  it("keeps variation-only matches in position search but excludes them from precedents", () => {
    const query = { sfen: "variation" };
    upsertKifuFile({ ...makeMetadata("variation.kif"), outcome: "whiteWin" }, [
      { sfen: "variation", ply: 4, next_move: "☗５六歩", is_variation: true },
    ]);

    expect(searchKifu(query)).toMatchObject([
      { file_path: "variation.kif", matched_is_variation: true },
    ]);
    expect(getKifuPrecedents(query)).toMatchObject({
      total: 0,
      outcomes: { whiteWin: 0 },
      nextMoves: [],
      results: [],
    });
  });

  it("aggregates all precedents but only returns the first 100 representative matches", () => {
    const query = { sfen: "shared" };
    const position = { sfen: "shared", ply: 10, next_move: "☗２五歩" };
    for (let i = 0; i < 100; i++) {
      upsertKifuFile({ ...makeMetadata(`${i}.kif`), outcome: "blackWin" }, [
        position,
        { ...position, ply: 2, next_move: "☗５六歩" },
      ]);
    }
    upsertKifuFile({ ...makeMetadata("latest.kif"), start_date: "2025/01/01", outcome: "draw" }, [
      { ...position, next_move: "" },
    ]);
    upsertKifuFile({ ...makeMetadata("old.kif"), start_date: undefined }, [
      { ...position, next_move: undefined },
    ]);
    upsertKifuFile(makeMetadata("unrelated.kif"), [{ ...position, sfen: "other" }]);

    const response = getKifuPrecedents(query);
    expect(decodeKifuPrecedents(response)).toEqual(response);
    expect(response.total).toBe(102);
    expect(response.outcomes).toEqual({
      blackWin: 100,
      whiteWin: 0,
      draw: 1,
      none: 0,
      unindexed: 1,
    });
    expect(response.nextMoves).toEqual([
      { move: "☗２五歩", count: 100 },
      { move: "", count: 1 },
      { move: null, count: 1 },
    ]);
    expect(response.results).toHaveLength(100);
    expect(response.results.map((row) => row.file_path)).toEqual(
      searchKifu(query).map((row) => row.file_path),
    );
    expect(response.results[0]).toMatchObject({
      file_path: "latest.kif",
      next_move: "",
      matched_ply: 10,
    });
    expect(response.results[1]).toMatchObject({
      next_move: "☗２五歩",
      matched_ply: 10,
    });
  });

  it("distinguishes empty precedents from an unavailable index", () => {
    const query = { sfen: "missing" };
    expect(decodeKifuPrecedents(getKifuPrecedents(query))).toMatchObject({
      total: 0,
      results: [],
      nextMoves: [],
      outcomes: { blackWin: 0, whiteWin: 0, draw: 0, none: 0, unindexed: 0 },
    });
    closeDatabase();
    expect(() => getKifuPrecedents(query)).toThrow("unavailable");
  });

  it("distinguishes unavailable search indexes from empty matches for batch enumeration", () => {
    expect(getKifuSearchFilePaths({ player1: "missing" }, { strict: true })).toEqual([]);
    closeDatabase();
    expect(getKifuSearchFilePaths({})).toEqual([]);
    expect(() => getKifuSearchFilePaths({}, { strict: true })).toThrow("unavailable");
  });

  it("should not include matched_ply when searching by keyword only", () => {
    const positions = [
      { sfen: "pos1", ply: 0 },
      { sfen: "pos2", ply: 5 },
    ];

    upsertKifuFile(makeMetadata("test1.kif"), positions);

    const results = searchKifu({ keyword: "Player A" });
    expect(results.length).toBe(1);
    expect(results[0].file_path).toBe("test1.kif");
    expect(results[0].matched_ply).toBeUndefined();
  });

  it("should return matched_ply with combined position and keyword search", () => {
    const positions = [
      { sfen: "pos1", ply: 0 },
      { sfen: "pos2", ply: 7 },
    ];

    upsertKifuFile(makeMetadata("test1.kif"), positions);

    const results = searchKifu({ sfen: "pos2", keyword: "Player A" });
    expect(results.length).toBe(1);
    expect(results[0].matched_ply).toBe(7);
  });

  it("should return correct matched_ply for multiple kifu files", () => {
    const positions1 = [
      { sfen: "pos1", ply: 0 },
      { sfen: "shared", ply: 12 },
    ];
    const positions2 = [
      { sfen: "pos1", ply: 0 },
      { sfen: "shared", ply: 25 },
    ];

    upsertKifuFile(makeMetadata("test1.kif"), positions1);
    upsertKifuFile(makeMetadata("test2.kif"), positions2);

    const results = searchKifu({ sfen: "shared" });
    expect(results.length).toBe(2);

    const file1 = results.find((r) => r.file_path === "test1.kif");
    const file2 = results.find((r) => r.file_path === "test2.kif");
    expect(file1?.matched_ply).toBe(12);
    expect(file2?.matched_ply).toBe(25);
  });

  it("uses the same combined filters and ordering for search, count, and file paths", () => {
    const matchingPosition = { sfen: "shared", ply: 7 };
    const matchingMetadata = {
      ...makeMetadata("matching.kif"),
      black_name: "Sato",
      white_name: "Tanaka",
      start_date: "2024/05/01",
      event: "Championship Final",
    };
    upsertKifuFile(matchingMetadata, [matchingPosition]);
    upsertKifuFile(
      {
        ...matchingMetadata,
        file_path: "newest.kif",
        start_date: "2024/05/02",
      },
      [matchingPosition],
    );
    upsertKifuFile(
      {
        ...matchingMetadata,
        file_path: "wrong-player.kif",
        black_name: "Tanaka",
        white_name: "Sato",
      },
      [matchingPosition],
    );
    upsertKifuFile(
      {
        ...matchingMetadata,
        file_path: "wrong-event.kif",
        event: "Qualifier",
      },
      [matchingPosition],
    );
    upsertKifuFile({ ...matchingMetadata, file_path: "wrong-position.kif" }, [
      { sfen: "other", ply: 2 },
    ]);

    const params = {
      sfen: "shared",
      keyword: "Championship Final",
      player1: "Sato",
      player2: "Tanaka",
      isStrictTurn: true,
      startDate: "2024/05",
    };

    const results = searchKifu(params);
    expect(results.map((result) => result.file_path)).toEqual(["newest.kif", "matching.kif"]);
    expect(results.map((result) => result.matched_ply)).toEqual([7, 7]);
    expect(results.map((result) => result.matched_sfen)).toEqual(["shared", "shared"]);
    expect(getKifuSearchCount(params)).toBe(2);
    expect(getKifuSearchFilePaths(params)).toEqual(["newest.kif", "matching.kif"]);
  });

  it("returns every matching file path while preserving the default search limit", () => {
    for (let index = 0; index < 125; index += 1) {
      upsertKifuFile(
        {
          ...makeMetadata(`bulk-${index.toString().padStart(3, "0")}.kif`),
          start_date: "2024/06/01",
          event: "Bulk Export",
        },
        [],
      );
    }

    const params = { keyword: "Bulk Export" };
    const results = searchKifu(params);
    const filePaths = getKifuSearchFilePaths(params);

    expect(results).toHaveLength(100);
    expect(getKifuSearchCount(params)).toBe(125);
    expect(filePaths).toHaveLength(125);
    expect(results.map((result) => result.file_path)).toEqual(filePaths.slice(0, 100));
    expect(new Set(filePaths).size).toBe(125);
    const statistics = getKifuSearchStatistics({ ...params, limit: 1, offset: 100 });
    expect(statistics.total).toBe(125);
    expect(statistics.strategies).toEqual([{ strategy: "unclassified", count: 125 }]);
    expect(statistics.players).toEqual([
      { name: "Player A", black: 125, white: 0, total: 125 },
      { name: "Player B", black: 0, white: 125, total: 125 },
    ]);
    expect(statistics.otherPlayers).toEqual({ black: 0, white: 0, total: 0 });
  });

  it.each([false, true])(
    "returns the top fifty players and omitted appearances across all matching files (position search: %s)",
    (isPositionSearch) => {
      for (let index = 59; index >= 0; index -= 1) {
        upsertKifuFile(
          {
            ...makeMetadata(`ranked-${index}.kif`),
            black_name: `Player ${index.toString().padStart(2, "0")}`,
            white_name: "Frequent",
            event: "Ranked",
          },
          [
            { sfen: "shared", ply: 0, next_move: "☗７六歩" },
            { sfen: "shared", ply: 4, next_move: "☗２六歩" },
          ],
        );
      }
      upsertKifuFile(makeMetadata("outside.kif"), [{ sfen: "shared", ply: 0 }]);

      const statistics = getKifuSearchStatistics({
        keyword: "Ranked",
        ...(isPositionSearch ? { sfen: "shared" } : {}),
        limit: 1,
        offset: 100,
      });
      expect(statistics.total).toBe(60);
      expect(statistics.strategies).toEqual([{ strategy: "unclassified", count: 60 }]);
      expect(statistics.players).toEqual([
        { name: "Frequent", black: 0, white: 60, total: 60 },
        ...Array.from({ length: 49 }, (_, index) => ({
          name: `Player ${index.toString().padStart(2, "0")}`,
          black: 1,
          white: 0,
          total: 1,
        })),
      ]);
      expect(statistics.otherPlayers).toEqual({ black: 11, white: 0, total: 11 });
      expect(
        statistics.players.reduce((sum, row) => sum + row.total, 0) + statistics.otherPlayers.total,
      ).toBe(statistics.total * 2);
      if (isPositionSearch) {
        expect(statistics.nextMoves).toEqual([{ move: "☗７六歩", count: 60 }]);
      } else {
        expect(statistics.nextMoves).toBeUndefined();
      }
    },
  );

  it.each([0, 49, 50])("preserves player counts at the cap boundary for %i files", (fileCount) => {
    for (let index = 0; index < fileCount; index += 1) {
      upsertKifuFile(
        { ...makeMetadata(`boundary-${index}.kif`), black_name: `Player ${index}` },
        [],
      );
    }
    const statistics = getKifuSearchStatistics({});
    expect(statistics.players).toHaveLength(fileCount ? Math.min(fileCount + 1, 50) : 0);
    const omitted = Math.max(0, fileCount - 49);
    expect(statistics.otherPlayers).toEqual({ black: omitted, white: 0, total: omitted });
  });

  it("aggregates strategies and player appearances without merging names or missing metadata", () => {
    upsertKifuFile(
      { ...makeMetadata("classified.kif"), strategy: "角換わり", black_name: "A", white_name: "A" },
      [],
    );
    upsertKifuFile(
      {
        ...makeMetadata("other.kif"),
        strategy: "その他",
        black_name: "A 九段",
        white_name: undefined,
      },
      [],
    );
    upsertKifuFile(
      { ...makeMetadata("raw.kif"), strategy_raw: "未知の戦型", black_name: "", white_name: "A" },
      [],
    );
    upsertKifuFile({ ...makeMetadata("unknown.kif"), black_name: " ", white_name: "B" }, []);
    const statistics = getKifuSearchStatistics({});
    expect(statistics.total).toBe(4);
    expect(statistics.strategies).toEqual([
      { strategy: "raw-only", count: 1 },
      { strategy: "unclassified", count: 1 },
      { strategy: "その他", count: 1 },
      { strategy: "角換わり", count: 1 },
    ]);
    expect(statistics.players).toEqual([
      { name: null, black: 2, white: 1, total: 3 },
      { name: "A", black: 1, white: 2, total: 3 },
      { name: "A 九段", black: 1, white: 0, total: 1 },
      { name: "B", black: 0, white: 1, total: 1 },
    ]);
    expect(statistics.otherPlayers).toEqual({ black: 0, white: 0, total: 0 });
    expect(getKifuSearchStatistics({ strategy: "unclassified" }).total).toBe(1);
    expect(getKifuSearchStatistics({ keyword: "not found" })).toMatchObject({
      total: 0,
      strategies: [],
      players: [],
    });
  });

  it("uses all combined search filters and counts repeated positions only once", () => {
    const metadata = {
      ...makeMetadata("matching.kif"),
      event: "Final",
      strategy: "角換わり" as const,
    };
    const positions = [
      { sfen: "shared", ply: 4 },
      { sfen: "shared", ply: 8 },
    ];
    upsertKifuFile(metadata, positions);
    upsertKifuFile({ ...metadata, file_path: "other.kif", white_name: "Other" }, positions);
    const query = {
      sfen: "shared",
      keyword: "Final",
      player1: "Player A",
      player2: "Player B",
      isStrictTurn: true,
      startDate: "2024/01",
      strategy: "角換わり" as const,
    };
    expect(getKifuSearchStatistics(query).total).toBe(getKifuSearchCount(query));
    expect(getKifuSearchStatistics(query)).toMatchObject({
      total: 1,
      strategies: [{ strategy: "角換わり", count: 1 }],
    });
  });

  it("aggregates the representative next move per file for position search", () => {
    upsertKifuFile(makeMetadata("mainline.kif"), [
      { sfen: "shared", ply: 4, next_move: "☗２五歩" },
      // A repeated position does not add another next move for the same file.
      { sfen: "shared", ply: 8, next_move: "☗２四歩" },
    ]);
    // Variation representatives are counted by move only.
    upsertKifuFile(makeMetadata("variation.kif"), [
      { sfen: "shared", ply: 2, next_move: "☗２五歩", is_variation: true },
    ]);
    upsertKifuFile(makeMetadata("finished.kif"), [{ sfen: "shared", ply: 6, next_move: "" }]);
    upsertKifuFile(makeMetadata("unavailable.kif"), [{ sfen: "shared", ply: 1 }]);
    upsertKifuFile(makeMetadata("other.kif"), [{ sfen: "other", ply: 3, next_move: "☗５六歩" }]);

    const statistics = getKifuSearchStatistics({ sfen: "shared" });
    expect(statistics.total).toBe(4);
    expect(statistics.nextMoves).toEqual([
      { move: "☗２五歩", count: 2 },
      { move: "", count: 1 },
      { move: null, count: 1 },
    ]);
    expect(statistics.nextMoves?.reduce((sum, row) => sum + row.count, 0)).toBe(statistics.total);
    expect(getKifuSearchStatistics({}).nextMoves).toBeUndefined();
    expect(getKifuSearchStatistics({ sfen: "missing", keyword: "mainline" })).toMatchObject({
      total: 0,
      strategies: [],
      players: [],
      otherPlayers: { black: 0, white: 0, total: 0 },
      nextMoves: [],
    });
  });

  it("aggregates outcomes for all matching files, including those not indexed yet", () => {
    const position = { sfen: "shared", ply: 5 };
    for (const outcome of ["blackWin", "whiteWin", "draw", "none", null] as const) {
      const file = makeMetadata(`matching-${outcome}.kif`);
      upsertKifuFile({ ...file, outcome }, [position, { ...position, ply: 8 }]);
    }
    upsertKifuFile({ ...makeMetadata("excluded.kif"), outcome: "whiteWin" }, [
      { ...position, sfen: "other" },
    ]);

    for (const query of [{ sfen: "shared" }, { keyword: "matching" }]) {
      expect(searchKifu(query).map((file) => file.outcome)).toEqual([
        null,
        "none",
        "draw",
        "whiteWin",
        "blackWin",
      ]);
      const statistics = getKifuSearchStatistics({ ...query, limit: 1, offset: 2 });
      expect(statistics.total).toBe(5);
      expect(statistics.outcomes).toEqual({
        blackWin: 1,
        whiteWin: 1,
        draw: 1,
        none: 1,
        unindexed: 1,
      });
    }
    expect(getKifuSearchStatistics({ keyword: "missing" }).outcomes).toEqual({
      blackWin: 0,
      whiteWin: 0,
      draw: 0,
      none: 0,
      unindexed: 0,
    });
  });

  it("propagates a statistics query error without leaving a transaction open", () => {
    const statisticsError = new Error("statistics query failed");
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementationOnce(() => {
      throw statisticsError;
    });
    try {
      expect(() => getKifuSearchStatistics({})).toThrow(statisticsError);
    } finally {
      prepare.mockRestore();
    }
    upsertKifuFile(makeMetadata("after-error.kif"), []);
    expect(getKifuSearchStatistics({}).total).toBe(1);
  });

  it("applies each outcome filter to results, counts, statistics and file paths", () => {
    const outcomes = ["blackWin", "whiteWin", "draw", "none"] as const;
    const position = { sfen: "shared" };
    const positions = [{ sfen: "shared", ply: 5 }];
    for (const outcome of [...outcomes, null]) {
      upsertKifuFile({ ...makeMetadata(`matching-${outcome}.kif`), outcome }, positions);
    }
    upsertKifuFile({ ...makeMetadata("other-blackWin.kif"), outcome: "blackWin" }, positions);
    upsertKifuFile({ ...makeMetadata("matching-elsewhere.kif"), outcome: "blackWin" }, []);

    for (const outcome of outcomes) {
      const query = { ...position, keyword: "matching", outcome };
      const path = `matching-${outcome}.kif`;
      expect(searchKifu(query)).toMatchObject([{ file_path: path, outcome }]);
      expect(getKifuSearchCount(query)).toBe(1);
      expect(getKifuSearchFilePaths(query)).toEqual([path]);
      expect(getKifuSearchStatistics(query)).toMatchObject({
        total: 1,
        outcomes: {
          blackWin: 0,
          whiteWin: 0,
          draw: 0,
          none: 0,
          unindexed: 0,
          [outcome]: 1,
        },
      });
    }
    expect(getKifuSearchCount({ ...position, keyword: "matching" })).toBe(5);
    expect(getKifuSearchCount({ outcome: "blackWin" })).toBe(3);
  });

  it("migrates version one without discarding strategies and distinguishes unavailable next moves", () => {
    upsertKifuFile(
      {
        ...makeMetadata("legacy.kif"),
        strategy: "角換わり",
        strategy_raw: "角換わり",
        strategy_index_version: 1,
      },
      [{ sfen: "shared", ply: 4 }],
    );
    closeDatabase();
    const legacy = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    legacy.exec(`
      DROP INDEX idx_kifu_positions_lookup;
      ALTER TABLE kifu_files DROP COLUMN position_index_version;
      ALTER TABLE kifu_files DROP COLUMN outcome;
      ALTER TABLE kifu_positions DROP COLUMN next_move;
      ALTER TABLE kifu_positions DROP COLUMN is_variation;
      PRAGMA user_version = 1;
    `);
    legacy.close();
    initDatabase(testDataDir);
    expect(getKifuFileByPath("legacy.kif")).toMatchObject({
      strategy: "角換わり",
      strategy_index_version: 1,
      position_index_version: 0,
    });
    expect(searchKifu({ sfen: "shared" })[0].next_move).toBeNull();
    upsertKifuFile(makeMetadata("ending.kif"), [{ sfen: "shared", ply: 4, next_move: "" }]);
    expect(
      searchKifu({ sfen: "shared" }).find((row) => row.file_path === "ending.kif")?.next_move,
    ).toBe("");
  });

  it("migrates version two without rebuilding the index or sweeping legacy orphans", () => {
    upsertKifuFile(
      { ...makeMetadata("kept.kif"), strategy_index_version: 1, position_index_version: 1 },
      [{ sfen: "linked", ply: 2, next_move: "☗７六歩" }],
    );
    const before = getKifuFileByPath("kept.kif");
    closeDatabase();
    const legacy = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    try {
      legacy.exec(`
        ALTER TABLE kifu_files DROP COLUMN outcome;
        INSERT INTO positions (sfen) VALUES ('orphan');
        PRAGMA user_version = 2;
      `);
      initDatabase(testDataDir);
      expect(legacy.prepare("PRAGMA user_version").get()).toEqual({ user_version: 4 });
    } finally {
      legacy.close();
    }
    expect(getPositionCount()).toBe(2);
    expect(getKifuFileByPath("kept.kif")).toEqual(before);
    expect(searchKifu({ keyword: "kept" })[0]?.outcome).toBeNull();
    expect(searchKifu({ sfen: "linked" })[0]?.next_move).toBe("☗７六歩");

    const orphanQuery = { sfen: "orphan" };
    expect(searchKifu(orphanQuery)).toEqual([]);
    expect(getKifuSearchCount(orphanQuery)).toBe(0);
    expect(getKifuSearchStatistics(orphanQuery)).toMatchObject({ total: 0, nextMoves: [] });
  });

  it("removes only positions orphaned by an upsert", () => {
    const sharedPosition = { sfen: "shared", ply: 0 };
    upsertKifuFile(makeMetadata("test1.kif"), [sharedPosition, { sfen: "obsolete", ply: 1 }]);
    upsertKifuFile(makeMetadata("test2.kif"), [sharedPosition]);

    upsertKifuFile(makeMetadata("test1.kif"), [{ sfen: "replacement", ply: 0 }]);

    expect(getPositionCount()).toBe(2);
    expect(searchKifu({ sfen: "shared" })).toHaveLength(1);
    expect(searchKifu({ sfen: "obsolete" })).toHaveLength(0);
  });

  it("removes only positions orphaned by a file deletion", () => {
    const sharedPosition = { sfen: "shared", ply: 0 };
    upsertKifuFile(makeMetadata("test1.kif"), [sharedPosition, { sfen: "unique", ply: 1 }]);
    upsertKifuFile(makeMetadata("test2.kif"), [sharedPosition]);

    deleteKifuFile("test1.kif");

    expect(getPositionCount()).toBe(1);
    expect(searchKifu({ sfen: "shared" })).toHaveLength(1);

    deleteKifuFile("test2.kif");

    expect(getPositionCount()).toBe(0);
  });

  it("rolls back a file deletion when position cleanup fails", () => {
    upsertKifuFile(makeMetadata("test1.kif"), [{ sfen: "unique", ply: 0 }]);
    const testDb = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    try {
      testDb.exec(`
        CREATE TRIGGER fail_position_delete
        BEFORE DELETE ON positions
        BEGIN
          SELECT RAISE(ABORT, 'blocked position delete');
        END
      `);
    } finally {
      testDb.close();
    }

    expect(() => deleteKifuFile("test1.kif")).toThrow("blocked position delete");

    expect(getKifuFileByPath("test1.kif")).toBeDefined();
    expect(searchKifu({ sfen: "unique" })).toHaveLength(1);
  });

  it("rolls back a file upsert when position cleanup fails", () => {
    upsertKifuFile(makeMetadata("test1.kif"), [{ sfen: "unique", ply: 0 }]);
    const testDb = new DatabaseSync(path.join(testDataDir, "kifu_index.db"));
    try {
      testDb.exec(`
        CREATE TRIGGER fail_position_delete
        BEFORE DELETE ON positions
        BEGIN
          SELECT RAISE(ABORT, 'blocked position delete');
        END
      `);
    } finally {
      testDb.close();
    }

    expect(() =>
      upsertKifuFile(makeMetadata("test1.kif"), [{ sfen: "replacement", ply: 0 }]),
    ).toThrow("blocked position delete");

    expect(getKifuFileByPath("test1.kif")).toBeDefined();
    expect(searchKifu({ sfen: "unique" })).toHaveLength(1);
    expect(searchKifu({ sfen: "replacement" })).toHaveLength(0);
    expect(getPositionCount()).toBe(1);
  });
});
