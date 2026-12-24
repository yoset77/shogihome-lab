import path from "node:path";
import fs from "node:fs";
import {
  addHistory,
  clearHistory,
  getHistory,
  loadBackup,
  removeHistoryFile,
  renameHistoryFile,
  saveBackup,
} from "@/server/file/history";
import { getUserDataPath } from "@/node/proc/path";
import {
  BackupEntryV2,
  HistoryClass,
  RecordFileHistory,
  UserFileEntry,
} from "@/common/file/history";
import { getTempPathForTesting } from "@/tests/helpers/temp";

const kifuConfig = vi.hoisted(() => ({ directory: "" }));
vi.mock("@/node/proc/path.js");
vi.mock("@/server/config", () => ({
  get KIFU_DIR() {
    return kifuConfig.directory;
  },
}));

const mockUserDataPath = path.join(getTempPathForTesting(), "userData");
const mockKifuPath = path.join(getTempPathForTesting(), "kifuData");
const historyPath = path.join(mockUserDataPath, "record_file_history.json");
const backupDir = path.join(mockUserDataPath, "backup/kifu");

vi.mocked(getUserDataPath).mockReturnValue(mockUserDataPath);

describe("history", () => {
  beforeEach(() => {
    fs.mkdirSync(mockUserDataPath, { recursive: true });
    fs.mkdirSync(mockKifuPath, { recursive: true });
    kifuConfig.directory = mockKifuPath;
  });

  afterEach(() => {
    fs.rmSync(mockUserDataPath, { recursive: true, force: true });
    fs.rmSync(mockKifuPath, { recursive: true, force: true });
    kifuConfig.directory = "";
  });

  it("v2", async () => {
    let history = await getHistory();
    expect(history.entries).toHaveLength(0);

    // 4 件を追加する。
    await saveBackup("test-kif-data1");
    addHistory("/path/to/file1.kif");
    await saveBackup("test-kif-data2");
    addHistory("/path/to/file2.kif");

    history = await getHistory();
    expect(history.entries).toHaveLength(4);
    expect(history.entries[0].class).toBe("backupV2");
    expect(history.entries[1].class).toBe("user");
    expect(history.entries[2].class).toBe("backupV2");
    expect(history.entries[3].class).toBe("user");
    const backup1 = (history.entries[0] as BackupEntryV2).kif;
    const user1 = (history.entries[1] as UserFileEntry).userFilePath;
    const backup2 = (history.entries[2] as BackupEntryV2).kif;
    const user2 = (history.entries[3] as UserFileEntry).userFilePath;
    expect(backup1).toBe("test-kif-data1");
    expect(user1).toBe("/path/to/file1.kif");
    expect(backup2).toBe("test-kif-data2");
    expect(user2).toBe("/path/to/file2.kif");

    // すでに存在するので履歴は増加しない。
    addHistory("/path/to/file1.kif");

    history = await getHistory();
    expect(history.entries).toHaveLength(4);
    expect((history.entries[2] as UserFileEntry).userFilePath).toBe("/path/to/file2.kif");
    expect((history.entries[3] as UserFileEntry).userFilePath).toBe("/path/to/file1.kif"); // 末尾に移動する。

    // 20 件ちょうどまで追加する。
    for (let i = 3; i <= 18; i++) {
      addHistory(`/path/to/file${i}.kif`);
    }

    history = await getHistory();
    expect(history.entries).toHaveLength(20);
    expect((history.entries[0] as BackupEntryV2).kif).toMatch(backup1);

    // 20 件を超えたので最初の 1 件が削除される。
    addHistory("/path/to/file19.kif");

    history = await getHistory();
    expect(history.entries).toHaveLength(20);
    expect((history.entries[0] as BackupEntryV2).kif).toMatch(backup2);

    // 履歴をクリアする。
    await clearHistory();

    history = await getHistory();
    expect(history.entries).toHaveLength(0);
  });

  it("renames and removes managed server file paths without touching local files", async () => {
    await addHistory("/path/to/local.kif");
    await addHistory("server://games/old.kif");
    await addHistory("server://games/new.kif");

    await renameHistoryFile("games/old.kif", "games/new.kif");
    expect((await getHistory()).entries).toMatchObject([
      { class: "user", userFilePath: "/path/to/local.kif" },
      { class: "user", userFilePath: "server://games/new.kif" },
    ]);

    await removeHistoryFile("games/new.kif");
    expect((await getHistory()).entries).toMatchObject([
      { class: "user", userFilePath: "/path/to/local.kif" },
    ]);
  });

  it("normalizes existing server kifu paths when reading history without rewriting the stored path", async () => {
    fs.mkdirSync(path.join(mockKifuPath, "Games"));
    fs.writeFileSync(path.join(mockKifuPath, "Games", "record.kif"), "record");
    await addHistory("server://Games//record.kif");
    await addHistory("server://Games/missing.kif");
    await addHistory("/local/Games/record.kif");

    expect((await getHistory()).entries).toMatchObject([
      { class: "user", userFilePath: "server://Games/record.kif" },
      { class: "user", userFilePath: "server://Games/missing.kif" },
      { class: "user", userFilePath: "/local/Games/record.kif" },
    ]);
    const stored = JSON.parse(fs.readFileSync(historyPath, "utf8")) as RecordFileHistory;
    expect((stored.entries[0] as UserFileEntry).userFilePath).toBe("server://Games//record.kif");
  });

  it.runIf(process.platform === "win32")(
    "normalizes legacy server kifu casing when reading history",
    async () => {
      fs.mkdirSync(path.join(mockKifuPath, "Games"));
      fs.writeFileSync(path.join(mockKifuPath, "Games", "record.kif"), "record");
      await addHistory("server://games/record.kif");

      expect((await getHistory()).entries).toMatchObject([
        { class: "user", userFilePath: "server://Games/record.kif" },
      ]);
    },
  );

  it.runIf(process.platform === "win32")(
    "matches server file paths case-insensitively on Windows",
    async () => {
      await addHistory("server://games/old.kif");
      await addHistory("server://Games/OLD.kif");
      expect((await getHistory()).entries).toHaveLength(1);

      await renameHistoryFile("Games/old.kif", "Games/new.kif");
      expect((await getHistory()).entries).toMatchObject([
        { class: "user", userFilePath: "server://Games/new.kif" },
      ]);

      await removeHistoryFile("GAMES/NEW.KIF");
      expect((await getHistory()).entries).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps differently cased server paths distinct on case-sensitive platforms",
    async () => {
      await addHistory("server://Games/a.kif");
      await addHistory("server://games/a.kif");
      expect((await getHistory()).entries).toHaveLength(2);

      await renameHistoryFile("Games/a.kif", "Games/b.kif");
      expect((await getHistory()).entries).toMatchObject([
        { class: "user", userFilePath: "server://Games/b.kif" },
        { class: "user", userFilePath: "server://games/a.kif" },
      ]);

      await removeHistoryFile("games/a.kif");
      expect((await getHistory()).entries).toMatchObject([
        { class: "user", userFilePath: "server://Games/b.kif" },
      ]);
    },
  );

  it("normalizes backslash separators when renaming and removing managed server files", async () => {
    await addHistory("server://games/old.kif");

    await renameHistoryFile("games\\old.kif", "games\\new.kif");
    expect((await getHistory()).entries).toMatchObject([
      { class: "user", userFilePath: "server://games/new.kif" },
    ]);

    await removeHistoryFile("games\\new.kif");
    expect((await getHistory()).entries).toEqual([]);
  });

  it("compatibility", async () => {
    // 旧バージョンのバックアップファイルが存在する場合に
    // 読み込みと削除が機能するかを確認する。
    const original: RecordFileHistory = { entries: [] };
    fs.mkdirSync(backupDir, { recursive: true });
    for (let i = 1; i <= 10; i++) {
      original.entries.push({
        id: `user-${i}`,
        time: "2024-01-01T00:00:00.000Z",
        class: HistoryClass.USER,
        userFilePath: `/path/to/file${i}.kif`,
      });
      original.entries.push({
        id: "backup-" + i,
        time: "2024-01-01T00:00:00.000Z",
        class: HistoryClass.BACKUP,
        backupFileName: `backup${i}.kifu`,
      });
      fs.writeFileSync(path.join(backupDir, `backup${i}.kifu`), `test-kif-data${i}`, "utf8");
    }
    fs.writeFileSync(historyPath, JSON.stringify(original), "utf8");

    expect((await getHistory()).entries).toHaveLength(20);

    // remove user-1
    await saveBackup("test-kif-data11");
    await expect(loadBackup("backup1.kifu")).resolves.toBe("test-kif-data1");

    // remove backup-1
    await saveBackup("test-kif-data12");
    await expect(loadBackup("backup1.kifu")).rejects.toThrow();

    // remove user-2
    await saveBackup("test-kif-data13");
    await expect(loadBackup("backup2.kifu")).resolves.toBe("test-kif-data2");

    // remove backup-2
    await saveBackup("test-kif-data14");
    await expect(loadBackup("backup2.kifu")).rejects.toThrow();
  });
});
