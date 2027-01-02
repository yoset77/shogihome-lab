import { DatabaseSync, type StatementSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import type { KifuSearchResult } from "@/common/file/record";
import type { KifuSearchQuery } from "@/common/file/sfen_export";
import type { KifuOutcome } from "@/common/kifu/outcome";
import { readKifuSearchQuery, validateKifuSearchPagination } from "@/common/file/kifu_search";
import {
  KIFU_PRECEDENT_LIMIT,
  KIFU_STATISTICS_PLAYER_LIMIT,
  type KifuPrecedents,
  type KifuSearchStatistics,
  type KifuStatisticsOutcomes,
} from "@/common/file/kifu_statistics";
import {
  getStrategyGroupStrategies,
  isStrategyGroup,
  UNCLASSIFIED_STRATEGY,
  type SearchableStrategy,
  type StrategySource,
} from "@/common/kifu/strategy_taxonomy";

let db: DatabaseSync | null = null;
let insertKifuFileStmt: StatementSync | null = null;
let updateKifuFileStmt: StatementSync | null = null;
let updateKifuStrategyStmt: StatementSync | null = null;
let updateKifuOutcomeStmt: StatementSync | null = null;
let deleteKifuFileStmt: StatementSync | null = null;
let getKifuFileIdStmt: StatementSync | null = null;
let getKifuFileByPathStmt: StatementSync | null = null;
let getAllKifuFilePathsStmt: StatementSync | null = null;
let insertPositionStmt: StatementSync | null = null;
let getPositionIdStmt: StatementSync | null = null;
let insertKifuPositionStmt: StatementSync | null = null;
let deleteKifuPositionsStmt: StatementSync | null = null;
let getKifuPositionIdsStmt: StatementSync | null = null;
let deleteOrphanedPositionStmt: StatementSync | null = null;
let getKifuCountStmt: StatementSync | null = null;

export const KIFU_POSITION_INDEX_VERSION = 1;

export function initDatabase(dataDir: string) {
  try {
    if (db) {
      closeDatabase();
    }
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const dbPath = path.join(dataDir, "kifu_index.db");
    db = new DatabaseSync(dbPath, { timeout: 5000 });

    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");

    db.exec("BEGIN IMMEDIATE");
    db.exec(`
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
        strategy_raw TEXT,
        strategy_source TEXT,
        strategy_score REAL,
        strategy_classifier_version TEXT,
        strategy_index_version INTEGER NOT NULL DEFAULT 0,
        position_index_version INTEGER NOT NULL DEFAULT 0,
        outcome TEXT CHECK (outcome IN ('blackWin', 'whiteWin', 'draw', 'none')),
        indexed_at INTEGER NOT NULL
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sfen TEXT UNIQUE NOT NULL
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS kifu_positions (
        kifu_id INTEGER NOT NULL,
        position_id INTEGER NOT NULL,
        ply INTEGER NOT NULL,
        next_move TEXT,
        is_variation INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (kifu_id, position_id),
        FOREIGN KEY (kifu_id) REFERENCES kifu_files(id) ON DELETE CASCADE,
        FOREIGN KEY (position_id) REFERENCES positions(id) ON DELETE CASCADE
      )
    `);

    migrateKifuIndexSchema();
    createSearchIndexes();
    db.exec("COMMIT");

    insertKifuFileStmt = db.prepare(`
      INSERT INTO kifu_files (
        file_path, mtime, size, black_name, white_name, start_date, event,
        strategy, strategy_raw, strategy_source, strategy_score, strategy_classifier_version,
        strategy_index_version, position_index_version, outcome, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    updateKifuFileStmt = db.prepare(`
      UPDATE kifu_files SET
        mtime = ?, size = ?, black_name = ?, white_name = ?, start_date = ?, event = ?,
        strategy = ?, strategy_raw = ?, strategy_source = ?, strategy_score = ?,
        strategy_classifier_version = ?, strategy_index_version = ?, position_index_version = ?,
        outcome = ?, indexed_at = ?
      WHERE id = ?
    `);
    updateKifuStrategyStmt = db.prepare(`
      UPDATE kifu_files SET
        strategy = ?, strategy_raw = ?, strategy_source = ?, strategy_score = ?,
        strategy_classifier_version = ?, strategy_index_version = ?, outcome = ?, indexed_at = ?
      WHERE file_path = ?
    `);
    updateKifuOutcomeStmt = db.prepare("UPDATE kifu_files SET outcome = ? WHERE file_path = ?");
    deleteKifuFileStmt = db.prepare("DELETE FROM kifu_files WHERE file_path = ?");
    getKifuFileIdStmt = db.prepare("SELECT id FROM kifu_files WHERE file_path = ?");
    getKifuFileByPathStmt = db.prepare("SELECT * FROM kifu_files WHERE file_path = ?");
    getAllKifuFilePathsStmt = db.prepare("SELECT file_path FROM kifu_files");
    insertPositionStmt = db.prepare("INSERT OR IGNORE INTO positions (sfen) VALUES (?)");
    getPositionIdStmt = db.prepare("SELECT id FROM positions WHERE sfen = ?");
    insertKifuPositionStmt = db.prepare(`
      INSERT OR IGNORE INTO kifu_positions (kifu_id, position_id, ply, next_move, is_variation)
      VALUES (?, ?, ?, ?, ?)
    `);
    deleteKifuPositionsStmt = db.prepare("DELETE FROM kifu_positions WHERE kifu_id = ?");
    getKifuPositionIdsStmt = db.prepare("SELECT position_id FROM kifu_positions WHERE kifu_id = ?");
    deleteOrphanedPositionStmt = db.prepare(`
      DELETE FROM positions
      WHERE id = ?
        AND NOT EXISTS (
          SELECT 1 FROM kifu_positions WHERE kifu_positions.position_id = positions.id
        )
    `);
    getKifuCountStmt = db.prepare("SELECT COUNT(*) as count FROM kifu_files");
  } catch (e) {
    try {
      db?.close();
    } catch {
      // Preserve the initialization error.
    }
    console.error("Failed to initialize kifu index database:", e);
    insertKifuFileStmt = null;
    updateKifuFileStmt = null;
    updateKifuStrategyStmt = null;
    updateKifuOutcomeStmt = null;
    deleteKifuFileStmt = null;
    getKifuFileIdStmt = null;
    getKifuFileByPathStmt = null;
    getAllKifuFilePathsStmt = null;
    insertPositionStmt = null;
    getPositionIdStmt = null;
    insertKifuPositionStmt = null;
    deleteKifuPositionsStmt = null;
    getKifuPositionIdsStmt = null;
    deleteOrphanedPositionStmt = null;
    getKifuCountStmt = null;
    db = null;
  }
}

export function closeDatabase() {
  insertKifuFileStmt = null;
  updateKifuFileStmt = null;
  updateKifuStrategyStmt = null;
  updateKifuOutcomeStmt = null;
  deleteKifuFileStmt = null;
  getKifuFileIdStmt = null;
  getKifuFileByPathStmt = null;
  getAllKifuFilePathsStmt = null;
  insertPositionStmt = null;
  getPositionIdStmt = null;
  insertKifuPositionStmt = null;
  deleteKifuPositionsStmt = null;
  getKifuPositionIdsStmt = null;
  deleteOrphanedPositionStmt = null;
  getKifuCountStmt = null;
  if (db) {
    db.close();
    db = null;
  }
}

export interface KifuFileMetadata {
  file_path: string;
  mtime: number;
  size: number;
  black_name?: string;
  white_name?: string;
  start_date?: string;
  event?: string;
  strategy?: SearchableStrategy;
  strategy_raw?: string;
  strategy_source?: StrategySource;
  strategy_score?: number;
  strategy_classifier_version?: string;
  strategy_index_version?: number;
  position_index_version?: number;
  outcome?: KifuOutcome | null;
  indexed_at: number;
}

export interface KifuPositionData {
  sfen: string;
  ply: number;
  next_move?: string;
  is_variation?: boolean;
}

export interface KifuSearchParams extends KifuSearchQuery {
  limit?: number;
  offset?: number;
}

type KifuSearchValue = string | number;

interface KifuSearchSql {
  from: string;
  where: string;
  args: KifuSearchValue[];
  isPositionSearch: boolean;
}

const KIFU_SEARCH_ORDER = " ORDER BY f.start_date DESC NULLS LAST, f.indexed_at DESC, f.id DESC";

function getKifuPositionIds(kifuId: number): number[] {
  const rows = getKifuPositionIdsStmt?.all(kifuId) ?? [];
  return rows
    .map((row) => Number(row.position_id))
    .filter((positionId) => Number.isSafeInteger(positionId));
}

const KIFU_INDEX_SCHEMA_VERSION = 4;

const SEARCH_INDEX_DEFINITIONS = [
  "CREATE INDEX IF NOT EXISTS idx_kifu_files_metadata ON kifu_files(black_name, white_name, start_date, event)",
  // Scan this ascending index in reverse to satisfy the descending search
  // order, including the implicit rowid (id) tiebreaker.
  "CREATE INDEX IF NOT EXISTS idx_kifu_files_sort ON kifu_files(start_date, indexed_at)",
  "CREATE INDEX IF NOT EXISTS idx_kifu_files_strategy ON kifu_files(strategy)",
  "CREATE INDEX IF NOT EXISTS idx_kifu_positions_lookup ON kifu_positions(position_id, is_variation, kifu_id, ply, next_move)",
] as const;

function createSearchIndexes(): void {
  if (!db) return;
  for (const definition of SEARCH_INDEX_DEFINITIONS) db.exec(definition);
}

function migrateKifuIndexSchema(): void {
  if (!db) return;
  const currentVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  if (currentVersion > KIFU_INDEX_SCHEMA_VERSION) {
    throw new Error(`Unsupported kifu index schema version: ${currentVersion}`);
  }
  if (currentVersion === KIFU_INDEX_SCHEMA_VERSION) return;
  const columns = db.prepare("PRAGMA table_info(kifu_files)").all() as { name: string }[];
  const columnNames = new Set(columns.map((column) => column.name));
  const additions = [
    ["strategy", "TEXT"],
    ["strategy_raw", "TEXT"],
    ["strategy_source", "TEXT"],
    ["strategy_score", "REAL"],
    ["strategy_classifier_version", "TEXT"],
    ["strategy_index_version", "INTEGER NOT NULL DEFAULT 0"],
    ["position_index_version", "INTEGER NOT NULL DEFAULT 0"],
    ["outcome", "TEXT CHECK (outcome IN ('blackWin', 'whiteWin', 'draw', 'none'))"],
  ] as const;
  for (const [name, type] of additions) {
    if (!columnNames.has(name)) {
      db.exec(`ALTER TABLE kifu_files ADD COLUMN ${name} ${type}`);
    }
  }
  // Earlier experimental columns may contain unvalidated labels or rejected candidates.
  // Force every existing row through the current pipeline before exposing strategy filters.
  if (currentVersion < 1)
    db.exec(`
    UPDATE kifu_files
    SET strategy = NULL,
        strategy_raw = NULL,
        strategy_source = NULL,
        strategy_score = NULL,
        strategy_classifier_version = NULL,
        strategy_index_version = 0
  `);
  const positionColumns = new Set(
    db
      .prepare("PRAGMA table_info(kifu_positions)")
      .all()
      .map((column) => column.name),
  );
  if (!positionColumns.has("next_move"))
    db.exec("ALTER TABLE kifu_positions ADD COLUMN next_move TEXT");
  if (!positionColumns.has("is_variation")) {
    db.exec("ALTER TABLE kifu_positions ADD COLUMN is_variation INTEGER NOT NULL DEFAULT 0");
  }
  if (currentVersion < 4) {
    // Recreate the sort and position lookup indexes with their optimized
    // definitions; CREATE INDEX IF NOT EXISTS would keep the old ones.
    db.exec("DROP INDEX IF EXISTS idx_kifu_files_sort;");
    db.exec("DROP INDEX IF EXISTS idx_kifu_positions_lookup;");
    // SFEN itself identifies a position; the hash column and its index were
    // redundant because every lookup also compared the normalized SFEN.
    db.exec("DROP INDEX IF EXISTS idx_positions_hash;");
    const positionTableColumns = db.prepare("PRAGMA table_info(positions)").all() as {
      name: string;
    }[];
    if (positionTableColumns.some((column) => column.name === "sfen_hash"))
      db.exec("ALTER TABLE positions DROP COLUMN sfen_hash;");
  }
  db.exec(`PRAGMA user_version = ${KIFU_INDEX_SCHEMA_VERSION}`);
}

// Assumes the caller already opened a transaction.
function upsertKifuFileInTransaction(
  metadata: Omit<KifuFileMetadata, "indexed_at">,
  positions: KifuPositionData[],
) {
  const now = Date.now();

  // Check if file already exists
  const existing = getKifuFileIdStmt?.get(metadata.file_path) as { id: number } | undefined;

  let kifuId: number;
  let previousPositionIds: number[] = [];
  if (existing) {
    kifuId = existing.id;
    previousPositionIds = getKifuPositionIds(kifuId);
    deleteKifuPositionsStmt?.run(kifuId);

    updateKifuFileStmt?.run(
      metadata.mtime,
      metadata.size,
      metadata.black_name ?? null,
      metadata.white_name ?? null,
      metadata.start_date ?? null,
      metadata.event ?? null,
      metadata.strategy ?? null,
      metadata.strategy_raw ?? null,
      metadata.strategy_source ?? null,
      metadata.strategy_score ?? null,
      metadata.strategy_classifier_version ?? null,
      metadata.strategy_index_version ?? 0,
      metadata.position_index_version ?? 0,
      metadata.outcome ?? null,
      now,
      kifuId,
    );
  } else {
    const result = insertKifuFileStmt?.run(
      metadata.file_path,
      metadata.mtime,
      metadata.size,
      metadata.black_name ?? null,
      metadata.white_name ?? null,
      metadata.start_date ?? null,
      metadata.event ?? null,
      metadata.strategy ?? null,
      metadata.strategy_raw ?? null,
      metadata.strategy_source ?? null,
      metadata.strategy_score ?? null,
      metadata.strategy_classifier_version ?? null,
      metadata.strategy_index_version ?? 0,
      metadata.position_index_version ?? 0,
      metadata.outcome ?? null,
      now,
    );
    kifuId = Number(result?.lastInsertRowid);
  }

  for (const pos of positions) {
    const result = insertPositionStmt?.run(pos.sfen);
    const posRow =
      result?.changes === 1
        ? { id: Number(result.lastInsertRowid) }
        : (getPositionIdStmt?.get(pos.sfen) as { id: number } | undefined);
    if (posRow) {
      insertKifuPositionStmt?.run(
        kifuId,
        posRow.id,
        pos.ply,
        pos.next_move ?? null,
        pos.is_variation ? 1 : 0,
      );
    }
  }

  for (const positionId of previousPositionIds) {
    deleteOrphanedPositionStmt?.run(positionId);
  }
}

function runInTransaction(label: string, fn: () => void) {
  if (!db) return;
  try {
    db.exec("BEGIN IMMEDIATE");
    fn();
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback errors to preserve original error
    }
    console.error(`Failed to ${label} in DB:`, e);
    throw e;
  }
}

export function upsertKifuFile(
  metadata: Omit<KifuFileMetadata, "indexed_at">,
  positions: KifuPositionData[],
) {
  runInTransaction("upsert kifu file", () => upsertKifuFileInTransaction(metadata, positions));
}

export function backfillKifuFileMetadata(
  metadata: Omit<KifuFileMetadata, "indexed_at">,
  existing: KifuFileMetadata,
) {
  const outcome = existing.outcome ?? metadata.outcome ?? null;
  if (
    metadata.strategy_index_version !== undefined &&
    metadata.strategy_index_version !== existing.strategy_index_version
  ) {
    updateKifuStrategyStmt?.run(
      metadata.strategy ?? null,
      metadata.strategy_raw ?? null,
      metadata.strategy_source ?? null,
      metadata.strategy_score ?? null,
      metadata.strategy_classifier_version ?? null,
      metadata.strategy_index_version,
      outcome,
      Date.now(),
      metadata.file_path,
    );
  } else if (existing.outcome == null && outcome !== null) {
    // An outcome-only backfill must not change search result ordering.
    updateKifuOutcomeStmt?.run(outcome, metadata.file_path);
  }
}

export function deleteKifuFile(filePath: string) {
  runInTransaction("delete kifu file", () => {
    const existing = getKifuFileIdStmt?.get(filePath) as { id: number } | undefined;
    const previousPositionIds = existing ? getKifuPositionIds(existing.id) : [];

    deleteKifuFileStmt?.run(filePath);

    for (const positionId of previousPositionIds) {
      deleteOrphanedPositionStmt?.run(positionId);
    }
  });
}

export function getKifuFileByPath(
  filePath: string,
): (KifuFileMetadata & { id: number }) | undefined {
  if (!db) return;
  return getKifuFileByPathStmt?.get(filePath) as (KifuFileMetadata & { id: number }) | undefined;
}

export function getAllKifuFilePaths(): string[] {
  if (!db) return [];
  const rows = getAllKifuFilePathsStmt?.all() as { file_path: string }[];
  return rows.map((r) => r.file_path);
}

function buildKifuSearchSql(params: KifuSearchParams): KifuSearchSql {
  readKifuSearchQuery(params);
  const isPositionSearch = params.sfen !== undefined;
  let from = " FROM kifu_files f";
  const conditions: string[] = [];
  const args: KifuSearchValue[] = [];

  if (isPositionSearch) {
    from += ` JOIN kifu_positions kp ON f.id = kp.kifu_id
              JOIN positions p ON kp.position_id = p.id`;
    conditions.push("p.sfen = ?");
    args.push(params.sfen as string);
  }

  if (params.keyword) {
    const keywords = params.keyword.split(/\s+/).filter((k) => k.length > 0);
    for (const keyword of keywords) {
      const kw = `%${keyword}%`;
      conditions.push(
        "(f.black_name LIKE ? OR f.white_name LIKE ? OR f.event LIKE ? OR f.file_path LIKE ?)",
      );
      args.push(kw, kw, kw, kw);
    }
  }

  if (params.player1 && params.player2) {
    const p1 = `%${params.player1}%`;
    const p2 = `%${params.player2}%`;
    if (params.isStrictTurn) {
      conditions.push("(f.black_name LIKE ? AND f.white_name LIKE ?)");
      args.push(p1, p2);
    } else {
      conditions.push(
        "((f.black_name LIKE ? AND f.white_name LIKE ?) OR (f.black_name LIKE ? AND f.white_name LIKE ?))",
      );
      args.push(p1, p2, p2, p1);
    }
  } else if (params.player1) {
    const p1 = `%${params.player1}%`;
    if (params.isStrictTurn) {
      conditions.push("f.black_name LIKE ?");
      args.push(p1);
    } else {
      conditions.push("(f.black_name LIKE ? OR f.white_name LIKE ?)");
      args.push(p1, p1);
    }
  } else if (params.player2) {
    const p2 = `%${params.player2}%`;
    if (params.isStrictTurn) {
      conditions.push("f.white_name LIKE ?");
      args.push(p2);
    } else {
      conditions.push("(f.black_name LIKE ? OR f.white_name LIKE ?)");
      args.push(p2, p2);
    }
  }

  if (params.startDate) {
    // Stored dates use YYYY, YYYY/MM, or YYYY/MM/DD. Incrementing the last
    // digit yields the exclusive lexicographic prefix bound (for example,
    // 2024/12 -> 2024/13), which also excludes longer values such as 2025.
    const upperBound =
      params.startDate.slice(0, -1) +
      String.fromCharCode(params.startDate.charCodeAt(params.startDate.length - 1) + 1);
    conditions.push("f.start_date >= ? AND f.start_date < ?");
    args.push(params.startDate, upperBound);
  }

  if (params.strategy === UNCLASSIFIED_STRATEGY) {
    conditions.push("f.strategy IS NULL AND f.strategy_raw IS NULL");
  } else if (params.strategy && isStrategyGroup(params.strategy)) {
    const strategies = getStrategyGroupStrategies(params.strategy);
    conditions.push(`f.strategy IN (${strategies.map(() => "?").join(", ")})`);
    args.push(...strategies);
  } else if (params.strategy) {
    conditions.push("f.strategy = ?");
    args.push(params.strategy);
  }

  if (params.outcome) {
    conditions.push("f.outcome = ?");
    args.push(params.outcome);
  }

  return {
    from,
    where: conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "",
    args,
    isPositionSearch,
  };
}

export function searchKifu(params: KifuSearchParams) {
  validateKifuSearchPagination(params.limit, params.offset);
  if (!db) return [];
  const limit = params.limit ?? 100;
  const offset = params.offset ?? 0;
  const searchSql = buildKifuSearchSql(params);

  const query = `SELECT f.id, f.file_path, f.mtime, f.size, f.black_name, f.white_name, f.start_date,
    f.event, f.strategy, f.strategy_raw, f.strategy_source, f.outcome, f.indexed_at${
      searchSql.isPositionSearch
        ? ", kp.ply as matched_ply, p.sfen as matched_sfen, kp.next_move, kp.is_variation as matched_is_variation"
        : ""
    }${searchSql.from}${searchSql.where}${KIFU_SEARCH_ORDER} LIMIT ? OFFSET ?`;

  try {
    const stmt = db.prepare(query);
    const rows = stmt.all(...searchSql.args, limit, offset);
    return rows.map((row) => ({
      ...row,
      ...(searchSql.isPositionSearch
        ? { matched_is_variation: row.matched_is_variation === 1 }
        : {}),
    })) as unknown as KifuSearchResult[];
  } catch (e) {
    console.error("Failed to search kifu:", e);
    return [];
  }
}

export function getKifuSearchCount(params: KifuSearchParams): number {
  if (!db) return 0;
  const searchSql = buildKifuSearchSql(params);
  // SFEN is unique, and (kifu_id, position_id) permits only one match per file.
  const query = `SELECT COUNT(*) as count${searchSql.from}${searchSql.where}`;

  try {
    const result = db.prepare(query).get(...searchSql.args) as { count: number } | undefined;
    return result?.count ?? 0;
  } catch (e) {
    console.error("Failed to count kifu search results:", e);
    return 0;
  }
}

const OUTCOME_COUNTS = `COUNT(*) FILTER (WHERE outcome = 'blackWin') AS blackWin,
          COUNT(*) FILTER (WHERE outcome = 'whiteWin') AS whiteWin,
          COUNT(*) FILTER (WHERE outcome = 'draw') AS draw,
          COUNT(*) FILTER (WHERE outcome = 'none') AS none,
          COUNT(*) FILTER (WHERE outcome IS NULL) AS unindexed`;
const NEXT_MOVE_COUNTS = `(SELECT json_group_array(json_object('move', move, 'count', count)
          ORDER BY count DESC, move IS NULL, move ASC)
          FROM (SELECT next_move AS move, COUNT(*) AS count FROM matched GROUP BY next_move)) AS nextMoves`;

export function getKifuPrecedents(params: { sfen: string }): KifuPrecedents {
  if (!db) throw new Error("Kifu index is unavailable");
  const search = buildKifuSearchSql(params);
  // Share a snapshot and fetch display metadata only for the limited list.
  const { total, nextMoves, results, ...outcomes } = db
    .prepare(
      `WITH matched AS MATERIALIZED (
        SELECT f.id, f.start_date, f.indexed_at, f.outcome, kp.next_move, kp.ply
        ${search.from}${search.where} AND kp.is_variation = 0
      ),
      recent AS (
        SELECT * FROM matched f${KIFU_SEARCH_ORDER} LIMIT ?
      )
      SELECT COUNT(*) AS total, ${OUTCOME_COUNTS}, ${NEXT_MOVE_COUNTS},
        (SELECT json_group_array(json_object(
          'id', f.id, 'file_path', f.file_path, 'black_name', f.black_name, 'white_name', f.white_name,
          'start_date', f.start_date, 'event', f.event, 'outcome', f.outcome,
          'next_move', r.next_move, 'matched_ply', r.ply
        )${KIFU_SEARCH_ORDER}) FROM recent r JOIN kifu_files f ON f.id = r.id) AS results
      FROM matched`,
    )
    .get(...search.args, KIFU_PRECEDENT_LIMIT) as KifuStatisticsOutcomes & {
    total: number;
    nextMoves: string;
    results: string;
  };
  return {
    sfen: params.sfen,
    total,
    outcomes,
    nextMoves: JSON.parse(nextMoves),
    results: JSON.parse(results),
  };
}

export function getKifuSearchStatistics(params: KifuSearchParams): KifuSearchStatistics {
  if (!db) throw new Error("Kifu index is unavailable");
  const search = buildKifuSearchSql(params);
  const nextMoveCounts = search.isPositionSearch ? `, ${NEXT_MOVE_COUNTS}` : "";
  // A single statement shares a read snapshot. Reuse filtered rows across aggregates,
  // but let SQLite read the unfiltered table directly instead of copying it.
  const materialization = search.where ? "MATERIALIZED" : "NOT MATERIALIZED";
  const rows = db
    .prepare(
      `WITH matched AS ${materialization} (
        SELECT CASE WHEN f.strategy IS NOT NULL THEN f.strategy
          WHEN f.strategy_raw IS NOT NULL THEN 'raw-only' ELSE 'unclassified' END AS strategy,
          f.black_name, f.white_name, f.outcome${search.isPositionSearch ? ", kp.next_move" : ""}
        ${search.from}${search.where}
      ),
      strategy_counts AS (
        SELECT strategy, COUNT(*) AS count, ${OUTCOME_COUNTS}
        FROM matched GROUP BY strategy
      ),
      appearances AS (
        SELECT black_name AS raw_name, COUNT(*) AS black, 0 AS white FROM matched GROUP BY black_name
        UNION ALL
        SELECT white_name AS raw_name, 0 AS black, COUNT(*) AS white FROM matched GROUP BY white_name
      ),
      top_players AS (
        SELECT CASE WHEN TRIM(raw_name) = '' THEN NULL ELSE raw_name END AS name,
          SUM(black) AS black, SUM(white) AS white, SUM(black + white) AS total
        FROM appearances GROUP BY 1 ORDER BY total DESC, name COLLATE BINARY ASC LIMIT ?
      )
      SELECT
        (SELECT json_group_array(json_object('strategy', strategy, 'count', count)
          ORDER BY count DESC, strategy ASC) FROM strategy_counts) AS strategies,
        (SELECT json_object('blackWin', COALESCE(SUM(blackWin), 0),
                            'whiteWin', COALESCE(SUM(whiteWin), 0),
                            'draw', COALESCE(SUM(draw), 0),
                            'none', COALESCE(SUM(none), 0),
                            'unindexed', COALESCE(SUM(unindexed), 0)) FROM strategy_counts) AS outcomes,
        (SELECT json_group_array(json_object('name', name, 'black', black, 'white', white, 'total', total)
          ORDER BY total DESC, name COLLATE BINARY ASC) FROM top_players) AS players${nextMoveCounts}`,
    )
    .get(...search.args, KIFU_STATISTICS_PLAYER_LIMIT) as {
    strategies: string;
    outcomes: string;
    players: string;
    nextMoves?: string;
  };
  const strategies = JSON.parse(rows.strategies) as KifuSearchStatistics["strategies"];
  const players = JSON.parse(rows.players) as KifuSearchStatistics["players"];
  const total = strategies.reduce((sum, row) => sum + row.count, 0);
  // Each file contributes one appearance per side, including missing names.
  const otherPlayers = players.reduce(
    (remaining, row) => ({
      black: remaining.black - row.black,
      white: remaining.white - row.white,
      total: remaining.total - row.total,
    }),
    { black: total, white: total, total: total * 2 },
  );
  return {
    total,
    generatedAt: Date.now(),
    strategies,
    players,
    otherPlayers,
    outcomes: JSON.parse(rows.outcomes) as NonNullable<KifuSearchStatistics["outcomes"]>,
    ...(rows.nextMoves !== undefined
      ? { nextMoves: JSON.parse(rows.nextMoves) as NonNullable<KifuSearchStatistics["nextMoves"]> }
      : {}),
  };
}

export function getKifuSearchFilePaths(
  params: KifuSearchParams,
  options?: { strict?: boolean; limit?: number },
): string[] {
  if (!db) {
    if (options?.strict) throw new Error("Kifu index is unavailable");
    return [];
  }
  const searchSql = buildKifuSearchSql(params);
  // One extra row lets batch callers reject oversized selections without truncation.
  const query = `SELECT f.file_path${searchSql.from}${searchSql.where}${KIFU_SEARCH_ORDER}${options?.limit !== undefined ? " LIMIT ?" : ""}`;

  try {
    const rows = db
      .prepare(query)
      .all(...searchSql.args, ...(options?.limit !== undefined ? [options.limit + 1] : [])) as {
      file_path: string;
    }[];
    return rows.map((row) => row.file_path);
  } catch (e) {
    console.error("Failed to get kifu search file paths:", e);
    if (options?.strict) throw e;
    return [];
  }
}

export function getKifuCount(): number {
  if (!db) return 0;
  const result = getKifuCountStmt?.get() as { count: number } | undefined;
  return result?.count ?? 0;
}
