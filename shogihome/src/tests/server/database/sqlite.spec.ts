import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  initDatabase,
  saveAnalysisResults,
  getAnalysisResults,
  getAnalysisDBStats,
  deleteAnalysisResult,
  deleteAnalysisResultsByEngine,
  cleanupAnalysisResults,
  exportAnalysisResultsByEngine,
  getMigrationSummary,
  executeMigration,
  closeDatabase,
} from "@/server/database/sqlite";
import { USIInfoCommand, USI_PV_ENDS } from "@/common/game/usi";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

describe("server/database/sqlite", () => {
  const testDataDir = path.join(__dirname, "test_data");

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
        // Windows file locking might still cause issues occasionally, safe to ignore during teardown
      }
    }
  });

  it("reports an initialization failure for every query and management operation", () => {
    expect(getAnalysisResults("sfen")).toEqual([]);
    closeDatabase();
    const dbPath = path.join(testDataDir, "analysis.db");
    fs.writeFileSync(dbPath, "not a database");
    initDatabase(testDataDir);
    for (const operation of [
      () => getAnalysisResults("sfen"),
      () => getAnalysisDBStats(),
      () => deleteAnalysisResult("sfen", 1, 1),
      () => deleteAnalysisResultsByEngine(1),
      () => cleanupAnalysisResults(10),
      () => exportAnalysisResultsByEngine(1).next(),
      () => getMigrationSummary(new Map(), new Map()),
      () => executeMigration(new Map(), new Map()),
    ]) {
      expect(operation).toThrow(expect.objectContaining({ status: 503 }));
    }
    fs.rmSync(dbPath);
    initDatabase(testDataDir);
    expect(getAnalysisResults("sfen")).toEqual([]);
  });

  it("propagates SQL errors while querying the initialized database", () => {
    const conn = new DatabaseSync(path.join(testDataDir, "analysis.db"));
    try {
      conn.exec("DROP TABLE analysis_results");
    } finally {
      conn.close();
    }
    expect(() => getAnalysisResults("sfen")).toThrow("no such table");
    expect(() => getMigrationSummary(new Map(), new Map())).toThrow("no such table");
  });

  it("should save analysis results and update when depth is higher", () => {
    const infos = new Map<number, USIInfoCommand>();
    infos.set(1, { depth: 10, scoreCP: 300, pv: ["7g7f"] });

    saveAnalysisResults("test sfen 1", "test-engine", "Test Engine v1", infos);

    const dbPath = path.join(testDataDir, "analysis.db");
    const db = new DatabaseSync(dbPath);

    interface AnalysisResultRow {
      depth: number;
      score_cp: number;
    }

    const rows = db
      .prepare("SELECT * FROM analysis_results")
      .all() as unknown as AnalysisResultRow[];
    expect(rows.length).toBe(1);
    expect(rows[0].depth).toBe(10);
    expect(rows[0].score_cp).toBe(300);

    // Save with higher depth
    infos.set(1, { depth: 12, scoreCP: 350, pv: ["7g7f", "3c3d"] });
    saveAnalysisResults("test sfen 1", "test-engine", "Test Engine v1", infos);

    const rows2 = db
      .prepare("SELECT * FROM analysis_results")
      .all() as unknown as AnalysisResultRow[];
    expect(rows2.length).toBe(1);
    expect(rows2[0].depth).toBe(12);
    expect(rows2[0].score_cp).toBe(350);

    // Save with lower depth (should not update)
    infos.set(1, { depth: 8, scoreCP: 200, pv: ["7g7f"] });
    saveAnalysisResults("test sfen 1", "test-engine", "Test Engine v1", infos);

    const rows3 = db
      .prepare("SELECT * FROM analysis_results")
      .all() as unknown as AnalysisResultRow[];
    expect(rows3.length).toBe(1);
    expect(rows3[0].depth).toBe(12); // remains 12

    db.close();
  });

  it("should handle multiple PVs", () => {
    const infos = new Map<number, USIInfoCommand>();
    infos.set(1, { depth: 15, scoreCP: 400, pv: ["7g7f"] });
    infos.set(2, { depth: 14, scoreCP: 200, pv: ["2g2f"] });

    saveAnalysisResults("test sfen 2", "test-engine", "Test Engine v1", infos);

    const dbPath = path.join(testDataDir, "analysis.db");
    const db = new DatabaseSync(dbPath);

    interface MultiPVRow {
      multipv: number;
      depth: number;
    }

    const rows = db
      .prepare("SELECT * FROM analysis_results ORDER BY multipv")
      .all() as unknown as MultiPVRow[];

    expect(rows.length).toBe(2);
    expect(rows[0].multipv).toBe(1);
    expect(rows[0].depth).toBe(15);
    expect(rows[1].multipv).toBe(2);
    expect(rows[1].depth).toBe(14);

    db.close();
  });

  it("should save and return score bounds", () => {
    const infos = new Map<number, USIInfoCommand>();
    infos.set(1, { depth: 15, scoreCP: 100, lowerbound: true, pv: ["7g7f"] });
    infos.set(2, { depth: 15, scoreCP: -50, upperbound: true, pv: ["2g2f"] });

    saveAnalysisResults("bounded sfen", "test-engine", "Test Engine", infos);

    const results = getAnalysisResults("bounded sfen");
    expect(results).toHaveLength(2);
    expect(results.find((result) => result.multipv === 1)?.score_bound).toBe("lower");
    expect(results.find((result) => result.multipv === 2)?.score_bound).toBe("upper");
  });

  it("should prefer an exact result at the same depth", () => {
    const infos = new Map<number, USIInfoCommand>();
    infos.set(1, { depth: 15, scoreCP: 100, lowerbound: true, pv: ["7g7f"] });
    saveAnalysisResults("same-depth sfen", "test-engine", "Test Engine", infos);

    infos.set(1, { depth: 15, scoreCP: 120, pv: ["7g7f", "3c3d"] });
    saveAnalysisResults("same-depth sfen", "test-engine", "Test Engine", infos);

    const result = getAnalysisResults("same-depth sfen")[0];
    expect(result.score_cp).toBe(120);
    expect(result.score_bound).toBe("exact");
  });

  it("should not replace a bounded score with scoreless info at the same depth", () => {
    const infos = new Map<number, USIInfoCommand>();
    infos.set(1, { depth: 15, scoreCP: 100, lowerbound: true, pv: ["7g7f"] });
    saveAnalysisResults("scoreless sfen", "test-engine", "Test Engine", infos);

    infos.set(1, { depth: 15, pv: ["7g7f", "3c3d"] });
    saveAnalysisResults("scoreless sfen", "test-engine", "Test Engine", infos);

    const result = getAnalysisResults("scoreless sfen")[0];
    expect(result.score_cp).toBe(100);
    expect(result.score_bound).toBe("lower");
  });

  it("should migrate an existing analysis database to add score bounds and remove the position hash", () => {
    closeDatabase();
    const dbPath = path.join(testDataDir, "analysis.db");
    fs.rmSync(dbPath, { force: true });
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sfen_hash INTEGER NOT NULL,
        sfen TEXT UNIQUE NOT NULL
      );
      CREATE INDEX idx_positions_hash ON positions(sfen_hash);
      CREATE TABLE engines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        engine_key TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL
      );
      CREATE TABLE analysis_results (
        position_id INTEGER NOT NULL,
        engine_id INTEGER NOT NULL,
        multipv INTEGER NOT NULL,
        depth INTEGER NOT NULL,
        seldepth INTEGER,
        nodes INTEGER,
        score_cp INTEGER,
        score_mate INTEGER,
        pv TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (position_id, engine_id, multipv)
      );
      INSERT INTO positions (sfen_hash, sfen) VALUES (1, 'legacy sfen');
      INSERT INTO engines (engine_key, name) VALUES ('legacy-engine', 'Legacy Engine');
      INSERT INTO analysis_results
        (position_id, engine_id, multipv, depth, score_cp, pv, updated_at)
      VALUES (1, 1, 1, 10, 50, '7g7f', 1);
    `);
    legacyDb.close();

    initDatabase(testDataDir);

    const migratedDb = new DatabaseSync(dbPath);
    try {
      expect(
        (migratedDb.prepare("PRAGMA table_info(positions)").all() as { name: string }[]).map(
          (column) => column.name,
        ),
      ).toEqual(["id", "sfen"]);
      expect(
        migratedDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_positions_hash'",
          )
          .get(),
      ).toBeUndefined();
    } finally {
      migratedDb.close();
    }

    const result = getAnalysisResults("legacy sfen")[0];
    expect(result.score_bound).toBe("exact");
    expect(result.score_cp).toBe(50);
  });

  it("should keep distinct SFEN positions separate", () => {
    const infos1 = new Map<number, USIInfoCommand>();
    infos1.set(1, { depth: 10, scoreCP: 100, pv: ["7g7f"] });

    const infos2 = new Map<number, USIInfoCommand>();
    infos2.set(1, { depth: 10, scoreCP: 200, pv: ["2g2f"] });

    saveAnalysisResults("sfen A", "engine-1", "Engine 1", infos1);
    saveAnalysisResults("sfen B", "engine-1", "Engine 1", infos2);

    const resultsA = getAnalysisResults("sfen A");
    const resultsB = getAnalysisResults("sfen B");

    expect(resultsA.length).toBe(1);
    expect(resultsA[0].score_cp).toBe(100);

    expect(resultsB.length).toBe(1);
    expect(resultsB[0].score_cp).toBe(200);

    const resultsC = getAnalysisResults("sfen C");
    expect(resultsC.length).toBe(0);
  });

  it("should enforce foreign key constraints", () => {
    const dbPath = path.join(testDataDir, "analysis.db");
    const db = new DatabaseSync(dbPath);

    // Try to insert a result with non-existent position/engine ID
    // Note: DatabaseSync might throw or fail silently depending on configuration,
    // but with foreign_keys = ON, it should fail.
    expect(() => {
      db.prepare(
        `
        INSERT INTO analysis_results (position_id, engine_id, multipv, depth, updated_at)
        VALUES (999, 999, 1, 10, 0)
      `,
      ).run();
    }).toThrow();

    db.close();
  });

  it("should return correct stats for engines", () => {
    const infos = new Map<number, USIInfoCommand>();
    infos.set(1, { depth: 10, scoreCP: 100, pv: ["7g7f"] });
    saveAnalysisResults("sfen 1", "engine-1", "Engine 1", infos);

    const stats = getAnalysisDBStats();
    expect(stats.length).toBe(1);
    expect(stats[0].name).toBe("Engine 1");
    expect(stats[0].record_count).toBe(1);
    expect(stats[0].min_depth).toBe(10);
    expect(stats[0].max_depth).toBe(10);
  });

  it("should delete results by engine", () => {
    const infos = new Map<number, USIInfoCommand>();
    infos.set(1, { depth: 10, scoreCP: 100, pv: ["7g7f"] });
    saveAnalysisResults("sfen 1", "engine-1", "Engine 1", infos);
    saveAnalysisResults("sfen 2", "engine-2", "Engine 2", infos);

    const statsBefore = getAnalysisDBStats();
    expect(statsBefore.length).toBe(2);

    const engine1Id = statsBefore.find((s) => s.engine_key === "engine-1")!.id;
    deleteAnalysisResultsByEngine(engine1Id);

    const statsAfter = getAnalysisDBStats();
    expect(statsAfter.length).toBe(1);
    expect(statsAfter[0].engine_key).toBe("engine-2");
  });

  it("should cleanup results by depth", () => {
    const infos1 = new Map<number, USIInfoCommand>();
    infos1.set(1, { depth: 10, scoreCP: 100, pv: ["7g7f"] });
    const infos2 = new Map<number, USIInfoCommand>();
    infos2.set(1, { depth: 20, scoreCP: 200, pv: ["7g7f"] });

    saveAnalysisResults("sfen 1", "engine-1", "Engine 1", infos1);
    saveAnalysisResults("sfen 2", "engine-1", "Engine 1", infos2);

    expect(getAnalysisDBStats()[0].record_count).toBe(2);

    cleanupAnalysisResults(15);

    const statsAfter = getAnalysisDBStats();
    expect(statsAfter[0].record_count).toBe(1);
    expect(statsAfter[0].min_depth).toBe(20);
  });

  it("removes only records orphaned by a single result deletion", () => {
    const infos = new Map<number, USIInfoCommand>([[1, { depth: 10, scoreCP: 100, pv: ["7g7f"] }]]);
    saveAnalysisResults("shared sfen", "engine-1", "Engine 1", infos);
    saveAnalysisResults("shared sfen", "engine-2", "Engine 2", infos);
    saveAnalysisResults("other sfen", "engine-1", "Engine 1", infos);

    const initialStats = getAnalysisDBStats();
    const engine1Id = initialStats.find((stat) => stat.engine_key === "engine-1")!.id;
    const engine2Id = initialStats.find((stat) => stat.engine_key === "engine-2")!.id;

    deleteAnalysisResult("shared sfen", engine1Id, 1);
    expect(getAnalysisResults("shared sfen")).toMatchObject([
      { engine_key: "engine-2", multipv: 1 },
    ]);
    expect(getAnalysisDBStats().map((stat) => [stat.engine_key, stat.record_count])).toEqual(
      expect.arrayContaining([
        ["engine-1", 1],
        ["engine-2", 1],
      ]),
    );

    deleteAnalysisResult("shared sfen", engine2Id, 1);
    expect(getAnalysisResults("shared sfen")).toEqual([]);
    const remainingStats = getAnalysisDBStats();
    expect(remainingStats.map((stat) => [stat.engine_key, stat.record_count])).toEqual([
      ["engine-1", 1],
    ]);

    const dbPath = path.join(testDataDir, "analysis.db");
    const db = new DatabaseSync(dbPath);
    try {
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM positions WHERE sfen = ?").get("shared sfen"),
      ).toEqual({ count: 0 });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM engines WHERE engine_key = ?").get("engine-2"),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }

    deleteAnalysisResult("other sfen", engine1Id, 1);
    expect(getAnalysisDBStats()).toEqual([]);
  });

  it("should export results in YaneuraOu format", () => {
    const infos = new Map<number, USIInfoCommand>();
    infos.set(1, { depth: 15, scoreCP: 50, pv: ["7g7f", "3c3d"] });
    infos.set(2, { depth: 15, scoreCP: -20, pv: ["2g2f"] });
    saveAnalysisResults("sfen-data", "engine-1", "Engine 1", infos);

    const stats = getAnalysisDBStats();
    const generator = exportAnalysisResultsByEngine(stats[0].id);
    const lines = Array.from(generator);

    expect(lines[0]).toBe("#YANEURAOU-DB2016 1.00\n");
    expect(lines[1]).toBe("sfen sfen-data 1\n");
    expect(lines[2]).toBe("7g7f none 50 15 \n");
    expect(lines[3]).toBe("2g2f none -20 15 \n");
  });

  it.each(USI_PV_ENDS)("preserves %s in the DB without exporting it as a book move", (end) => {
    const infos = new Map<number, USIInfoCommand>([[1, { depth: 15, scoreCP: 0, pv: [end] }]]);
    saveAnalysisResults("sfen-data", "engine-1", "Engine 1", infos);
    const engineId = getAnalysisDBStats()[0].id;
    expect(getAnalysisResults("sfen-data")[0]).toMatchObject({ score_cp: 0, pv: end });
    expect([...exportAnalysisResultsByEngine(engineId)]).toEqual(["#YANEURAOU-DB2016 1.00\n"]);

    infos.set(2, { depth: 15, scoreCP: 0, pv: ["7g7f", end] });
    saveAnalysisResults("sfen-data", "engine-1", "Engine 1", infos);
    expect([...exportAnalysisResultsByEngine(engineId)]).toEqual([
      "#YANEURAOU-DB2016 1.00\n",
      "sfen sfen-data 1\n",
      "7g7f none 0 15 \n",
    ]);
  });

  it("should exclude bounded results from YaneuraOu export", () => {
    const infos = new Map<number, USIInfoCommand>();
    infos.set(1, { depth: 15, scoreCP: 50, lowerbound: true, pv: ["7g7f"] });
    infos.set(2, { depth: 15, scoreCP: -20, pv: ["2g2f"] });
    saveAnalysisResults("sfen-data", "engine-1", "Engine 1", infos);

    const generator = exportAnalysisResultsByEngine(getAnalysisDBStats()[0].id);
    expect(Array.from(generator)).toEqual([
      "#YANEURAOU-DB2016 1.00\n",
      "sfen sfen-data 1\n",
      "2g2f none -20 15 \n",
    ]);
  });
});
