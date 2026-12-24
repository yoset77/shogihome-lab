import path from "node:path";
import { promises as fs } from "node:fs";
import { getUserDataPath } from "@/node/proc/path";
import {
  BackupEntryV2,
  HistoryClass,
  RecordFileHistory,
  RecordFileHistoryEntry,
  UserFileEntry,
  getEmptyHistory,
} from "@/common/file/history";
import { getAppLogger } from "@/node/log";
import AsyncLock from "async-lock";
import { writeFileAtomic } from "@/server/file/atomic";
import { getBlackPlayerName, getWhitePlayerName, importKIF, Record } from "tsshogi";
import { getRecordTitleFromMetadata } from "@/common/helpers/metadata";
import { normalizePath } from "@/common/helpers/path";
import { KIFU_DIR } from "@/server/config";
import { normalizePathCase } from "@/server/file/path";
import { getCanonicalRelativePath, resolveKifuPath } from "@/server/helpers/kifu";

const historyMaxLength = 20;

function getHistoryPath() {
  return path.join(getUserDataPath(), "record_file_history.json");
}

// 現在はこのディレクトリに書き出していないが、
// 古いバージョンで作られたファイルが残っている可能性があるので参照や削除の実装は残しておく
function getBackupDir() {
  return path.join(getUserDataPath(), "backup/kifu");
}

const lock = new AsyncLock();

export async function getHistoryWithoutLock(): Promise<RecordFileHistory> {
  try {
    const historyPath = getHistoryPath();
    return {
      ...getEmptyHistory(),
      ...JSON.parse(await fs.readFile(historyPath, "utf8")),
    };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return { entries: [] };
    }
    getAppLogger().warn(`failed to load history: ${e}`);
    return { entries: [] };
  }
}

async function saveHistories(history: RecordFileHistory): Promise<void> {
  await fs.mkdir(getUserDataPath(), { recursive: true });
  await writeFileAtomic(getHistoryPath(), JSON.stringify(history, undefined, 2), "utf8");
}

function issueEntryID(): string {
  return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER).toString(16);
}

function removeBackupFile(fileName: string): void {
  const filePath = path.join(getBackupDir(), fileName);
  fs.rm(filePath).catch((e) => {
    getAppLogger().error("failed to remove backup: [%s]: %s", filePath, e);
  });
}

function truncate(history: RecordFileHistory): void {
  while (history.entries.length > historyMaxLength) {
    const entry = history.entries.shift() as RecordFileHistoryEntry;
    if (entry.class === HistoryClass.BACKUP && entry.backupFileName) {
      removeBackupFile(entry.backupFileName);
    }
  }
}

const serverFilePath = (relPath: string): string =>
  `server://${path.posix.normalize(normalizePath(relPath))}`;

const comparableHistoryPath = (filePath: string): string =>
  filePath.startsWith("server://") ? normalizePathCase(filePath) : filePath;

const normalizeServerHistoryPath = (filePath: string): string => {
  if (!KIFU_DIR || !filePath.startsWith("server://")) return filePath;
  const fullPath = resolveKifuPath(KIFU_DIR, filePath.substring(9));
  if (!fullPath) return filePath;
  const canonicalPath = getCanonicalRelativePath(KIFU_DIR, fullPath);
  return canonicalPath ? `server://${canonicalPath}` : filePath;
};

export function renameHistoryFile(oldPath: string, newPath: string): Promise<void> {
  const oldUri = serverFilePath(oldPath);
  const newUri = serverFilePath(newPath);
  const oldKey = comparableHistoryPath(oldUri);
  const newKey = comparableHistoryPath(newUri);
  return lock.acquire("history", async () => {
    const history = await getHistoryWithoutLock();
    let changed = false;
    const renamedEntries: UserFileEntry[] = [];
    for (const entry of history.entries) {
      if (entry.class !== HistoryClass.USER) continue;
      const entryKey = comparableHistoryPath(entry.userFilePath);
      if (entryKey === oldKey) {
        entry.userFilePath = newUri;
        changed = true;
        renamedEntries.push(entry);
      } else if (entryKey === newKey) {
        renamedEntries.push(entry);
      }
    }
    if (renamedEntries.length > 1) {
      const keep = renamedEntries[renamedEntries.length - 1];
      history.entries = history.entries.filter(
        (entry) => !renamedEntries.includes(entry as UserFileEntry) || entry === keep,
      );
    }
    if (changed) await saveHistories(history);
  });
}

export function removeHistoryFile(relPath: string): Promise<void> {
  const key = comparableHistoryPath(serverFilePath(relPath));
  return lock.acquire("history", async () => {
    const history = await getHistoryWithoutLock();
    const entries = history.entries.filter(
      (entry) =>
        entry.class !== HistoryClass.USER || comparableHistoryPath(entry.userFilePath) !== key,
    );
    if (entries.length === history.entries.length) return;
    history.entries = entries;
    await saveHistories(history);
  });
}

export function getHistory(): Promise<RecordFileHistory> {
  return lock.acquire("history", async () => {
    const history = await getHistoryWithoutLock();
    for (const entry of history.entries) {
      if (entry.class === HistoryClass.USER && typeof entry.userFilePath === "string") {
        entry.userFilePath = normalizeServerHistoryPath(entry.userFilePath);
      }
    }
    return history;
  });
}

export function addHistory(path: string): Promise<void> {
  const key = comparableHistoryPath(path);
  return lock.acquire("history", async () => {
    const history = await getHistoryWithoutLock();
    history.entries = history.entries.filter(
      (e) => e.class !== HistoryClass.USER || comparableHistoryPath(e.userFilePath) !== key,
    );
    history.entries.push({
      id: issueEntryID(),
      time: new Date().toISOString(),
      class: HistoryClass.USER,
      userFilePath: path,
    });
    truncate(history);
    await saveHistories(history);
  });
}

export function clearHistory(): Promise<void> {
  return lock.acquire("history", async () => {
    const history = await getHistoryWithoutLock();
    for (const entry of history.entries) {
      if (entry.class === HistoryClass.BACKUP && entry.backupFileName) {
        removeBackupFile(entry.backupFileName);
      }
    }
    await saveHistories(getEmptyHistory());
  });
}

export function saveBackup(kif: string): Promise<void> {
  const entry = {
    class: HistoryClass.BACKUP_V2,
    kif,
  } as BackupEntryV2;

  const record = importKIF(kif);
  if (record instanceof Record) {
    entry.title = getRecordTitleFromMetadata(record.metadata);
    entry.blackPlayerName = getBlackPlayerName(record.metadata);
    entry.whitePlayerName = getWhitePlayerName(record.metadata);
    entry.ply = record.length;
  }

  return lock.acquire("history", async () => {
    const history = await getHistoryWithoutLock();
    history.entries.push({
      id: issueEntryID(),
      time: new Date().toISOString(),
      ...entry,
    });
    truncate(history);
    await saveHistories(history);
  });
}

export async function loadBackup(fileName: string): Promise<string> {
  const filePath = path.join(getBackupDir(), fileName);
  return await fs.readFile(filePath, "utf8");
}
