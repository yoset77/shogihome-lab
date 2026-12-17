import { DatabaseSync, type StatementSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import { isUSIPVEnd, ScoreBound, USIInfoCommand } from "@/common/game/usi";
import { t } from "@/common/i18n";
import { HttpError } from "@/server/errors";

let db: DatabaseSync | null = null;
let insertPositionStmt: StatementSync | null = null;
let getPositionStmt: StatementSync | null = null;
let insertEngineStmt: StatementSync | null = null;
let updateEngineStmt: StatementSync | null = null;
let getEngineStmt: StatementSync | null = null;
let upsertResultStmt: StatementSync | null = null;
let deleteResultStmt: StatementSync | null = null;
let deleteOrphanedPositionStmt: StatementSync | null = null;
let deleteOrphanedEngineStmt: StatementSync | null = null;

export function initDatabase(dataDir: string) {
  try {
    if (db) {
      closeDatabase();
    }
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const dbPath = path.join(dataDir, "analysis.db");
    // Node.js v24 から利用可能な timeout オプションを指定し、
    // 書き込み競合時の「database is locked」エラーを緩和します。
    // 同期APIを使用していますが、書き込み頻度が低いためメインスレッドへの影響は限定的です。
    db = new DatabaseSync(dbPath, { timeout: 5000 });

    // 外部キー制約を有効化
    db.exec("PRAGMA foreign_keys = ON;");

    // 高速化とイベントループのブロック軽減のためWALモードを有効化
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");

    db.exec(`
      CREATE TABLE IF NOT EXISTS positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sfen TEXT UNIQUE NOT NULL
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS engines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        engine_key TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS analysis_results (
        position_id INTEGER NOT NULL,
        engine_id INTEGER NOT NULL,
        multipv INTEGER NOT NULL,
        depth INTEGER NOT NULL,
        seldepth INTEGER,
        nodes INTEGER,
        score_cp INTEGER,
        score_mate INTEGER,
        score_bound TEXT NOT NULL DEFAULT 'exact'
          CHECK (score_bound IN ('exact', 'lower', 'upper')),
        pv TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (position_id, engine_id, multipv),
        FOREIGN KEY(position_id) REFERENCES positions(id),
        FOREIGN KEY(engine_id) REFERENCES engines(id)
      )
    `);

    db.exec("BEGIN IMMEDIATE");
    try {
      const positionColumns = db.prepare("PRAGMA table_info(positions)").all() as {
        name: string;
      }[];
      if (positionColumns.some((column) => column.name === "sfen_hash")) {
        db.exec("DROP INDEX IF EXISTS idx_positions_hash;");
        db.exec("ALTER TABLE positions DROP COLUMN sfen_hash;");
      }
      const resultColumns = db.prepare("PRAGMA table_info(analysis_results)").all() as unknown as {
        name: string;
      }[];
      if (!resultColumns.some((column) => column.name === "score_bound")) {
        db.exec(`
          ALTER TABLE analysis_results ADD COLUMN score_bound TEXT NOT NULL DEFAULT 'exact'
            CHECK (score_bound IN ('exact', 'lower', 'upper'))
        `);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }

    insertPositionStmt = db.prepare("INSERT OR IGNORE INTO positions (sfen) VALUES (?)");
    getPositionStmt = db.prepare("SELECT id FROM positions WHERE sfen = ?");
    insertEngineStmt = db.prepare("INSERT OR IGNORE INTO engines (engine_key, name) VALUES (?, ?)");
    updateEngineStmt = db.prepare("UPDATE engines SET name = ? WHERE engine_key = ? AND name != ?");
    getEngineStmt = db.prepare("SELECT id FROM engines WHERE engine_key = ?");
    deleteResultStmt = db.prepare(`
      DELETE FROM analysis_results
      WHERE position_id = (SELECT id FROM positions WHERE sfen = ?)
        AND engine_id = ?
        AND multipv = ?
    `);
    deleteOrphanedPositionStmt = db.prepare(`
      DELETE FROM positions
      WHERE sfen = ?
        AND NOT EXISTS (SELECT 1 FROM analysis_results WHERE analysis_results.position_id = positions.id)
    `);
    deleteOrphanedEngineStmt = db.prepare(`
      DELETE FROM engines
      WHERE id = ?
        AND NOT EXISTS (SELECT 1 FROM analysis_results WHERE analysis_results.engine_id = engines.id)
    `);
    upsertResultStmt = db.prepare(`
      INSERT INTO analysis_results (
        position_id, engine_id, multipv, depth, seldepth, nodes,
        score_cp, score_mate, score_bound, pv, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(position_id, engine_id, multipv) DO UPDATE SET
        depth = excluded.depth,
        seldepth = excluded.seldepth,
        nodes = excluded.nodes,
        score_cp = excluded.score_cp,
        score_mate = excluded.score_mate,
        score_bound = excluded.score_bound,
        pv = excluded.pv,
        updated_at = excluded.updated_at
      WHERE excluded.depth > analysis_results.depth
         OR (excluded.depth = analysis_results.depth
             AND excluded.score_bound = 'exact'
             AND (excluded.score_cp IS NOT NULL OR excluded.score_mate IS NOT NULL)
             AND analysis_results.score_bound != 'exact')
    `);
  } catch (e) {
    console.error("Failed to initialize analysis database:", e);
    try {
      closeDatabase();
    } catch (closeError) {
      console.error("Failed to close analysis database:", closeError);
    }
  }
}

export function closeDatabase() {
  insertPositionStmt = null;
  getPositionStmt = null;
  insertEngineStmt = null;
  updateEngineStmt = null;
  getEngineStmt = null;
  upsertResultStmt = null;
  deleteResultStmt = null;
  deleteOrphanedPositionStmt = null;
  deleteOrphanedEngineStmt = null;
  const conn = db;
  db = null;
  conn?.close();
}

function requireDatabase(): DatabaseSync {
  if (!db) {
    throw new HttpError(503, t.serverAnalysisDatabaseUnavailable);
  }
  return db;
}

export function saveAnalysisResults(
  sfen: string,
  engineKey: string,
  engineName: string,
  infos: Map<number, USIInfoCommand>,
) {
  if (!db || infos.size === 0) return;
  const conn = db;

  const now = Date.now();

  try {
    if (
      !insertPositionStmt ||
      !getPositionStmt ||
      !insertEngineStmt ||
      !updateEngineStmt ||
      !getEngineStmt ||
      !upsertResultStmt
    ) {
      throw new Error("Analysis database statements are not initialized");
    }

    // トランザクション内で3テーブルの更新を一括処理
    conn.exec("BEGIN IMMEDIATE");

    // 1. 局面の確保 (存在しない場合は挿入)
    insertPositionStmt.run(sfen);

    // position_id の取得
    const positionRow = getPositionStmt.get(sfen) as { id: number };
    if (!positionRow) throw new Error("Failed to get position_id");
    const positionId = positionRow.id;

    // 2. エンジンの確保 (存在しない場合は挿入、存在する場合は表示名が古ければ更新)
    insertEngineStmt.run(engineKey, engineName);

    // 表示名の更新 (変更があった場合)
    updateEngineStmt.run(engineName, engineKey, engineName);

    // engine_id の取得
    const engineRow = getEngineStmt.get(engineKey) as { id: number };
    if (!engineRow) throw new Error("Failed to get engine_id");
    const engineId = engineRow.id;

    for (const [multipv, info] of infos.entries()) {
      if (info.depth === undefined) continue;

      const scoreBound = getScoreBound(info);
      if (!scoreBound) continue;

      upsertResultStmt.run(
        positionId,
        engineId,
        multipv,
        info.depth,
        info.seldepth ?? null,
        info.nodes ?? null,
        info.scoreCP ?? null,
        info.scoreMate ?? null,
        scoreBound,
        info.pv ? info.pv.join(" ") : null,
        now,
      );
    }

    conn.exec("COMMIT");
  } catch (e) {
    try {
      db?.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    console.error("Failed to save analysis results to DB:", e);
  }
}

function getScoreBound(info: USIInfoCommand): ScoreBound | null {
  if (info.lowerbound && info.upperbound) return null;
  if (
    (info.lowerbound || info.upperbound) &&
    info.scoreCP === undefined &&
    info.scoreMate === undefined
  ) {
    return null;
  }
  if (info.lowerbound) return "lower";
  if (info.upperbound) return "upper";
  return "exact";
}

export interface DBAnalysisResult {
  engine_id: number;
  engine_key: string;
  engine_name: string;
  multipv: number;
  depth: number;
  seldepth: number | null;
  nodes: number | null;
  score_cp: number | null;
  score_mate: number | null;
  score_bound: ScoreBound;
  pv: string | null;
  updated_at: number;
}

export function getAnalysisResults(sfen: string): DBAnalysisResult[] {
  const stmt = requireDatabase().prepare(`
    SELECT
      e.id as engine_id,
      e.engine_key as engine_key,
      e.name as engine_name,
      r.multipv,
      r.depth,
      r.seldepth,
      r.nodes,
      r.score_cp,
      r.score_mate,
      r.score_bound,
      r.pv,
      r.updated_at
    FROM analysis_results r
    JOIN engines e ON r.engine_id = e.id
    JOIN positions p ON r.position_id = p.id
    WHERE p.sfen = ?
  `);

  return stmt.all(sfen) as unknown as DBAnalysisResult[];
}

export interface DBEngineStats {
  id: number;
  engine_key: string;
  name: string;
  record_count: number;
  min_depth: number;
  max_depth: number;
  last_updated: number;
}

export function getAnalysisDBStats(): DBEngineStats[] {
  const conn = requireDatabase();
  try {
    const stmt = conn.prepare(`
      SELECT
        e.id,
        e.engine_key,
        e.name,
        COUNT(r.position_id) as record_count,
        MIN(r.depth) as min_depth,
        MAX(r.depth) as max_depth,
        MAX(r.updated_at) as last_updated
      FROM engines e
      LEFT JOIN analysis_results r ON e.id = r.engine_id
      GROUP BY e.id
      HAVING record_count > 0
      ORDER BY last_updated DESC
    `);
    return stmt.all() as unknown as DBEngineStats[];
  } catch (e) {
    console.error("Failed to get analysis DB stats:", e);
    throw e;
  }
}

export function deleteAnalysisResultsByEngine(engineId: number): void {
  const conn = requireDatabase();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const stmt = conn.prepare("DELETE FROM analysis_results WHERE engine_id = ?");
    stmt.run(engineId);
    // 参照されなくなった局面データをクリーンアップ
    conn.exec(`
      DELETE FROM positions
      WHERE NOT EXISTS (SELECT 1 FROM analysis_results WHERE analysis_results.position_id = positions.id)
    `);
    // 参照されなくなったエンジンデータをクリーンアップ
    conn.exec(`
      DELETE FROM engines
      WHERE NOT EXISTS (SELECT 1 FROM analysis_results WHERE analysis_results.engine_id = engines.id)
    `);
    conn.exec("COMMIT");
  } catch (e) {
    try {
      conn.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    console.error("Failed to delete analysis results by engine:", e);
    throw e;
  }
}

export function cleanupAnalysisResults(minDepth: number): void {
  const conn = requireDatabase();
  try {
    conn.exec("BEGIN IMMEDIATE");
    const stmt = conn.prepare("DELETE FROM analysis_results WHERE depth < ?");
    stmt.run(minDepth);
    // 参照されなくなった局面データをクリーンアップ
    conn.exec(`
      DELETE FROM positions
      WHERE NOT EXISTS (SELECT 1 FROM analysis_results WHERE analysis_results.position_id = positions.id)
    `);
    // 参照されなくなったエンジンデータをクリーンアップ
    conn.exec(`
      DELETE FROM engines
      WHERE NOT EXISTS (SELECT 1 FROM analysis_results WHERE analysis_results.engine_id = engines.id)
    `);
    conn.exec("COMMIT");
  } catch (e) {
    try {
      conn.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    console.error("Failed to cleanup analysis results:", e);
    throw e;
  }
}

export function deleteAnalysisResult(sfen: string, engineId: number, multipv: number): void {
  const conn = requireDatabase();
  if (!deleteResultStmt || !deleteOrphanedPositionStmt || !deleteOrphanedEngineStmt) {
    throw new Error("Analysis database delete statement is not initialized");
  }
  try {
    conn.exec("BEGIN IMMEDIATE");
    const result = deleteResultStmt.run(sfen, engineId, multipv);
    if (result.changes > 0) {
      // Only the deleted result's position and engine can become orphaned.
      deleteOrphanedPositionStmt.run(sfen);
      deleteOrphanedEngineStmt.run(engineId);
    }
    conn.exec("COMMIT");
  } catch (e) {
    try {
      conn.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    console.error("Failed to delete analysis result:", e);
    throw e;
  }
}

export function* exportAnalysisResultsByEngine(engineId: number): Generator<string> {
  const conn = requireDatabase();

  yield "#YANEURAOU-DB2016 1.00\n";

  const stmt = conn.prepare(`
    SELECT
      p.sfen,
      r.multipv,
      r.score_cp,
      r.score_mate,
      r.depth,
      r.pv
    FROM analysis_results r
    JOIN positions p ON r.position_id = p.id
    WHERE r.engine_id = ?
      AND r.score_bound = 'exact'
    ORDER BY p.sfen ASC, r.multipv ASC
  `);

  let currentSfen: string | null = null;

  for (const row of stmt.iterate(engineId) as IterableIterator<{
    sfen: string;
    multipv: number;
    score_cp: number | null;
    score_mate: number | null;
    depth: number;
    pv: string | null;
  }>) {
    const usi = row.pv ? row.pv.split(" ")[0] : "none";
    if (isUSIPVEnd(usi)) continue;

    if (row.sfen !== currentSfen) {
      // 局面の出力。末尾に手数 1 を付与する
      yield `sfen ${row.sfen} 1\n`;
      currentSfen = row.sfen;
    }

    const usi2 = "none";
    let scoreText = "none";
    if (row.score_mate !== null) {
      // 詰みの場合は大きな値（30000など）にマッピング
      scoreText = (row.score_mate > 0 ? 30000 : -30000).toString();
    } else if (row.score_cp !== null) {
      scoreText = row.score_cp.toString();
    }

    // <usi> <usi2> <score> <depth> <counts>
    // counts は空にする
    yield `${usi} ${usi2} ${scoreText} ${row.depth} \n`;
  }
}

export interface MigrationSummary {
  sourceEngineKey: string;
  sourceEngineName: string;
  targetEngineKey: string;
  targetEngineName: string;
  recordCount: number;
}

export function getMigrationSummary(
  mapping: Map<string, string>,
  nameMapping: Map<string, string>,
): MigrationSummary[] {
  const conn = requireDatabase();
  const results: MigrationSummary[] = [];
  try {
    const stmt = conn.prepare(`
      SELECT
        e.engine_key,
        e.name,
        COUNT(r.position_id) as record_count
      FROM engines e
      JOIN analysis_results r ON e.id = r.engine_id
      GROUP BY e.id
    `);

    const stats = stmt.all() as { engine_key: string; name: string; record_count: number }[];
    for (const stat of stats) {
      const targetKey = mapping.get(stat.engine_key);
      if (targetKey && targetKey !== stat.engine_key) {
        results.push({
          sourceEngineKey: stat.engine_key,
          sourceEngineName: stat.name,
          targetEngineKey: targetKey,
          targetEngineName: nameMapping.get(targetKey) || "Target Group",
          recordCount: stat.record_count,
        });
      }
    }
  } catch (e) {
    console.error("Failed to get migration summary:", e);
    throw e;
  }
  return results;
}

export function executeMigration(mapping: Map<string, string>, nameMapping: Map<string, string>) {
  const conn = requireDatabase();
  try {
    conn.exec("BEGIN IMMEDIATE");

    const getEngineIdStmt = conn.prepare("SELECT id FROM engines WHERE engine_key = ?");
    const insertEngineIgnoreStmt = conn.prepare(
      "INSERT OR IGNORE INTO engines (engine_key, name) VALUES (?, ?)",
    );
    const updateEngineNameStmt = conn.prepare("UPDATE engines SET name = ? WHERE id = ?");
    const migrateStmt = conn.prepare(`
      INSERT INTO analysis_results (
        position_id, engine_id, multipv, depth, seldepth, nodes,
        score_cp, score_mate, score_bound, pv, updated_at
      )
      SELECT
        position_id, ?, multipv, depth, seldepth, nodes,
        score_cp, score_mate, score_bound, pv, updated_at
      FROM analysis_results
      WHERE engine_id = ?
      ON CONFLICT(position_id, engine_id, multipv) DO UPDATE SET
        depth = excluded.depth,
        seldepth = excluded.seldepth,
        nodes = excluded.nodes,
        score_cp = excluded.score_cp,
        score_mate = excluded.score_mate,
        score_bound = excluded.score_bound,
        pv = excluded.pv,
        updated_at = excluded.updated_at
      WHERE excluded.depth > analysis_results.depth
         OR (excluded.depth = analysis_results.depth
             AND excluded.score_bound = 'exact'
             AND (excluded.score_cp IS NOT NULL OR excluded.score_mate IS NOT NULL)
             AND analysis_results.score_bound != 'exact')
    `);
    const deleteSourceStmt = conn.prepare("DELETE FROM analysis_results WHERE engine_id = ?");

    for (const [sourceKey, targetKey] of mapping.entries()) {
      if (sourceKey === targetKey) continue;

      // 1. 移行元が存在するか確認
      const sourceRow = getEngineIdStmt.get(sourceKey) as { id: number } | undefined;
      if (!sourceRow) continue;
      const sourceId = sourceRow.id;

      // 2. 移行先エンジンレコードを確保
      const targetName = nameMapping.get(targetKey) || targetKey;
      insertEngineIgnoreStmt.run(targetKey, targetName);
      const targetRow = getEngineIdStmt.get(targetKey) as { id: number };
      const targetId = targetRow.id;

      // 3. 移行先エンジン名がデフォルトなら更新
      updateEngineNameStmt.run(targetName, targetId);

      // 4. データの移行 (衝突時は depth が大きい方を残す)
      migrateStmt.run(targetId, sourceId);

      // 5. 移行元データの削除
      deleteSourceStmt.run(sourceId);
    }

    // 6. 参照されなくなったエンジンと局面のクリーンアップ
    conn.exec(`
      DELETE FROM engines
      WHERE NOT EXISTS (SELECT 1 FROM analysis_results WHERE analysis_results.engine_id = engines.id)
    `);
    conn.exec(`
      DELETE FROM positions
      WHERE NOT EXISTS (SELECT 1 FROM analysis_results WHERE analysis_results.position_id = positions.id)
    `);

    conn.exec("COMMIT");
  } catch (e) {
    try {
      conn.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    console.error("Failed to execute migration:", e);
    throw e;
  }
}
