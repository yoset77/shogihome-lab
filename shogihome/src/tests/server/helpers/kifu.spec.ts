import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  clearKifuListCache,
  getBookList,
  getCanonicalRelativePath,
  getKifuDirectoryList,
  getKifuList,
  getPositionList,
  getServerFileKind,
  resolveKifuDirectory,
  resolveKifuPath,
  setupKifuWatcher,
} from "@/server/helpers/kifu";
import { isReservedServerEntryName } from "@/common/file/upload";
import fs from "fs";
import path from "path";
import os from "os";

// Leave CI slack for the three-second poll and the one-second stability check.
const WATCH_EVENT_TIMEOUT = 8000;
const WATCH_TEST_TIMEOUT = 45000;

function ignoredEventWaitMs(usePolling: boolean): number {
  return usePolling ? 4500 : 1500;
}

describe("server/helpers/kifu", () => {
  let tempDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-test-"));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-outside-"));
    clearKifuListCache();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it("getKifuList recursive and filtered", async () => {
    // Create dummy files
    fs.mkdirSync(path.join(tempDir, "subdir"));
    fs.mkdirSync(path.join(tempDir, "日本語ディレクトリ"));
    fs.writeFileSync(path.join(tempDir, "test1.kif"), "test");
    fs.writeFileSync(path.join(tempDir, "test2.txt"), "test");
    fs.writeFileSync(path.join(tempDir, "subdir", "test3.csa"), "test");
    fs.writeFileSync(path.join(tempDir, "日本語ディレクトリ", "棋譜.jkf"), "test");

    const list = await getKifuList(tempDir);
    expect(list).toHaveLength(3);
    expect(list).toContain("test1.kif");
    expect(list).toContain("subdir/test3.csa");
    expect(list).toContain("日本語ディレクトリ/棋譜.jkf");
    expect(list).not.toContain("test2.txt");
  });

  it("getKifuList returns forward-slash normalized paths even on any platforms", async () => {
    const subDir = path.join(tempDir, "sub");
    fs.mkdirSync(subDir);
    fs.writeFileSync(path.join(subDir, "test.kif"), "test");

    const list = await getKifuList(tempDir);
    expect(list.length).toBe(1);
    // On Windows, path.relative might return "sub\\test.kif",
    // but getKifuList should normalize it to "sub/test.kif".
    expect(list[0]).toBe("sub/test.kif");
    expect(list[0]).not.toContain("\\");
  });

  it("does not watch files through a symlinked directory", async () => {
    fs.writeFileSync(path.join(outsideDir, "game.kif"), "old");
    fs.symlinkSync(outsideDir, path.join(tempDir, "linked"), "dir");
    const events: string[] = [];
    const watcher = setupKifuWatcher(tempDir, false, (_, relPath) => events.push(relPath));
    expect(watcher).not.toBeNull();
    try {
      await new Promise<void>((resolve) => watcher!.once("ready", resolve));
      fs.writeFileSync(path.join(outsideDir, "game.kif"), "new");
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(events).not.toContain("linked/game.kif");
    } finally {
      await watcher?.close();
    }
  });

  it.each([false, true])(
    "ignores reserved writer directories without suppressing ordinary events (polling: %s)",
    async (usePolling) => {
      fs.writeFileSync(path.join(tempDir, "existing.kif"), "old");
      const events: [string, string][] = [];
      const allEvents: [string, string][] = [];
      const watcher = setupKifuWatcher(tempDir, usePolling, (event, relPath) =>
        events.push([event, relPath]),
      );
      expect(watcher).not.toBeNull();
      watcher!.on("all", (event, filePath) =>
        allEvents.push([event, path.relative(tempDir, filePath)]),
      );
      try {
        await new Promise<void>((resolve) => watcher!.once("ready", resolve));
        const cached = await getKifuList(tempDir);
        const reservedNames = ["game.kif.lock", "book.db.LOCK", "alias.lock. "];
        for (const name of reservedNames) {
          fs.mkdirSync(path.join(tempDir, name));
          fs.writeFileSync(path.join(tempDir, name, "internal.kif"), "internal");
        }
        fs.mkdirSync(path.join(tempDir, ".atomic-test"));
        await new Promise((resolve) => setTimeout(resolve, ignoredEventWaitMs(usePolling)));
        for (const name of [...reservedNames, ".atomic-test"]) {
          fs.rmSync(path.join(tempDir, name), { recursive: true });
        }
        await new Promise((resolve) => setTimeout(resolve, ignoredEventWaitMs(usePolling)));

        expect(events).toEqual([]);
        expect(allEvents).toEqual([]);
        expect(await getKifuList(tempDir)).toBe(cached);

        const directory = path.join(tempDir, "games");
        const target = path.join(directory, "game.kif");
        fs.mkdirSync(directory);
        fs.writeFileSync(target, "new");
        await vi.waitFor(() => expect(events).toContainEqual(["add", "games/game.kif"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
        expect(allEvents).toContainEqual(["addDir", "games"]);
        expect(await getKifuList(tempDir)).toContain("games/game.kif");
        fs.writeFileSync(target, "updated");
        await vi.waitFor(() => expect(events).toContainEqual(["change", "games/game.kif"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
        fs.rmSync(target);
        await vi.waitFor(() => expect(events).toContainEqual(["unlink", "games/game.kif"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
        fs.rmdirSync(directory);
        await vi.waitFor(() => expect(events).toContainEqual(["unlinkDir", "games"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
        expect(
          allEvents.some(([, relPath]) => relPath.split(path.sep).some(isReservedServerEntryName)),
        ).toBe(false);
      } finally {
        await watcher?.close();
      }
    },
    WATCH_TEST_TIMEOUT,
  );

  it.each([false, true])(
    "watches changes through a symlinked root (polling: %s)",
    async (usePolling) => {
      const linkedRoot = path.join(outsideDir, "linked-root");
      fs.symlinkSync(tempDir, linkedRoot, "dir");
      fs.mkdirSync(path.join(tempDir, "games"));
      expect(await getKifuList(linkedRoot)).toEqual([]);
      const events: [string, string][] = [];
      const watcher = setupKifuWatcher(linkedRoot, usePolling, (event, relPath) =>
        events.push([event, relPath]),
      );
      expect(watcher).not.toBeNull();
      try {
        await new Promise<void>((resolve) => watcher!.once("ready", resolve));
        expect(Object.keys(watcher!.getWatched())).toContain(
          fs.realpathSync(path.join(tempDir, "games")),
        );
        if (usePolling) {
          expect(watcher!.options.pollingInterval).toBe(3000);
          expect(watcher!.options.pollingBinaryInterval).toBe(3000);
        }
        const target = path.join(tempDir, "games", "game.kif");
        fs.writeFileSync(target, "old");
        await vi.waitFor(() => expect(events).toContainEqual(["add", "games/game.kif"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
        expect(await getKifuList(linkedRoot)).toEqual(["games/game.kif"]);

        fs.writeFileSync(target, "updated");
        await vi.waitFor(() => expect(events).toContainEqual(["change", "games/game.kif"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
        fs.rmSync(target);
        await vi.waitFor(() => expect(events).toContainEqual(["unlink", "games/game.kif"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
        expect(await getKifuList(linkedRoot)).toEqual([]);
        fs.rmdirSync(path.join(tempDir, "games"));
        await vi.waitFor(() => expect(events).toContainEqual(["unlinkDir", "games"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
      } finally {
        await watcher?.close();
      }
    },
    WATCH_TEST_TIMEOUT,
  );

  it.each([false, true])(
    "watches a root whose real path contains hidden segments (polling: %s)",
    async (usePolling) => {
      const hiddenRealRoot = path.join(outsideDir, ".hidden-real", "kifu");
      fs.mkdirSync(hiddenRealRoot, { recursive: true });
      const linkedRoot = path.join(outsideDir, "kifu-link");
      fs.symlinkSync(hiddenRealRoot, linkedRoot, "dir");
      const events: [string, string][] = [];
      const watcher = setupKifuWatcher(linkedRoot, usePolling, (event, relPath) =>
        events.push([event, relPath]),
      );
      expect(watcher).not.toBeNull();
      try {
        await new Promise<void>((resolve) => watcher!.once("ready", resolve));
        expect(watcher!.getWatched()).not.toEqual({});

        // Hidden directories under the root remain excluded.
        fs.mkdirSync(path.join(hiddenRealRoot, ".secrets"), { recursive: true });
        fs.writeFileSync(path.join(hiddenRealRoot, ".secrets", "inner.kif"), "inner");
        await new Promise((resolve) => setTimeout(resolve, ignoredEventWaitMs(usePolling)));
        expect(events).toEqual([]);

        const target = path.join(hiddenRealRoot, "game.kif");
        fs.writeFileSync(target, "old");
        await vi.waitFor(() => expect(events).toContainEqual(["add", "game.kif"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
        fs.writeFileSync(target, "updated");
        await vi.waitFor(() => expect(events).toContainEqual(["change", "game.kif"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
        fs.rmSync(target);
        await vi.waitFor(() => expect(events).toContainEqual(["unlink", "game.kif"]), {
          timeout: WATCH_EVENT_TIMEOUT,
        });
      } finally {
        await watcher?.close();
      }
    },
    WATCH_TEST_TIMEOUT,
  );

  it.each([false, true])(
    "does not watch hidden directories starting with two dots (polling: %s)",
    async (usePolling) => {
      const hiddenDirectory = path.join(tempDir, "..hidden");
      const ordinaryDirectory = path.join(tempDir, "games");
      fs.mkdirSync(hiddenDirectory);
      fs.mkdirSync(ordinaryDirectory);
      fs.writeFileSync(path.join(hiddenDirectory, "inner.kif"), "hidden");
      fs.writeFileSync(path.join(ordinaryDirectory, "game.kif"), "ordinary");
      const watcher = setupKifuWatcher(tempDir, usePolling);
      expect(watcher).not.toBeNull();
      try {
        await new Promise<void>((resolve) => watcher!.once("ready", resolve));
        const watchedDirectories = Object.keys(watcher!.getWatched()).map((dir) =>
          path.resolve(dir),
        );
        expect(watchedDirectories).not.toContain(fs.realpathSync(hiddenDirectory));
        expect(watchedDirectories).toContain(fs.realpathSync(ordinaryDirectory));
      } finally {
        await watcher?.close();
      }
    },
  );

  it("getKifuList respects depth limit", async () => {
    // Create very deep directory
    let currentDir = tempDir;
    for (let i = 1; i <= 12; i++) {
      currentDir = path.join(currentDir, `level${i}`);
      fs.mkdirSync(currentDir);
      fs.writeFileSync(path.join(currentDir, `test${i}.kif`), "test");
    }

    const list = await getKifuList(tempDir);
    // baseDir (0) -> level1 (1) -> ... -> level10 (10) -> level11 (11)
    // walk(dir, depth) returns if depth > MAX_DEPTH (10).
    // So walk(level10, 10) proceeds to readdir and find test10.kif.
    // It also calls walk(level11, 11) for the subdirectory, which returns immediately.
    // Thus files in level1 to level10 should be found.
    expect(list).toHaveLength(10);
    for (let i = 1; i <= 10; i++) {
      const expectedPath = Array.from({ length: i }, (_, k) => `level${k + 1}`).join("/");
      expect(list).toContain(expectedPath + `/test${i}.kif`);
    }
    expect(list).not.toContain(
      "level1/level2/level3/level4/level5/level6/level7/level8/level9/level10/level11/test11.kif",
    );
  });

  it("resolveKifuPath security and Japanese characters", () => {
    const relPath = path.join("subdir", "棋譜.kif");
    const result = resolveKifuPath(tempDir, relPath);
    expect(result).toBe(path.resolve(tempDir, relPath));

    // Path traversal attempt
    const maliciousPath = "../../etc/passwd";
    const result2 = resolveKifuPath(tempDir, maliciousPath);
    expect(result2).toBeNull();

    // Unsupported extension
    const maliciousPath3 = "test.txt";
    const result3 = resolveKifuPath(tempDir, maliciousPath3);
    expect(result3).toBeNull();

    // Supported Book DB extension
    const bookPath = "book.db";
    expect(resolveKifuPath(tempDir, bookPath)).toBe(path.resolve(tempDir, bookPath));
    expect(resolveKifuPath(tempDir, "book.sbk")).toBe(path.resolve(tempDir, "book.sbk"));

    // Valid Directory path
    const subdirPath = "subdir";
    fs.mkdirSync(path.join(tempDir, subdirPath));
    expect(resolveKifuPath(tempDir, subdirPath)).toBe(path.resolve(tempDir, subdirPath));

    // Valid Non-existent File path (for creation)
    const newFilePath = path.join("subdir", "newfile.kifu");
    expect(resolveKifuPath(tempDir, newFilePath)).toBe(path.resolve(tempDir, newFilePath));

    // Invalid Directory path (not exists)
    const missingDirPath = "missing_dir";
    expect(resolveKifuPath(tempDir, missingDirPath)).toBeNull();

    // Null/Empty path
    expect(resolveKifuPath(tempDir, "")).toBeNull();
  });

  it("resolveKifuPath rejects adjacent directory traversal", () => {
    // 同じプレフィックスを持つ隣接ディレクトリへの攻撃（startsWith バグの再現）
    const baseDir = tempDir; // 例: /tmp/shogihome-test-abc
    const adjacent = `../${path.basename(tempDir)}-evil/secret.kif`;
    expect(resolveKifuPath(baseDir, adjacent)).toBeNull();
  });

  it("resolveKifuPath rejects array-like path", () => {
    // typeof チェックの検証
    // @ts-expect-error: intentionally passing non-string
    expect(resolveKifuPath(tempDir, ["a", "b"])).toBeNull();
  });

  it("resolveKifuPath respects depth limit", () => {
    // 11 levels deep (10 levels of directories + 1 file) is allowed
    const validParts = Array.from({ length: 10 }, (_, i) => `${i}`);
    const validPath = path.join(...validParts, "file.kifu");
    expect(resolveKifuPath(tempDir, validPath)).not.toBeNull();

    // 12 levels deep is denied
    const invalidParts = Array.from({ length: 11 }, (_, i) => `${i}`);
    const invalidPath = path.join(...invalidParts, "file.kifu");
    expect(resolveKifuPath(tempDir, invalidPath)).toBeNull();
  });

  it("resolveKifuPath rejects symlinked directories that escape the base directory", () => {
    const escapeLink = path.join(tempDir, "escape");
    if (process.platform === "win32") {
      fs.symlinkSync(outsideDir, escapeLink, "junction");
    } else {
      fs.symlinkSync(outsideDir, escapeLink, "dir");
    }

    expect(resolveKifuPath(tempDir, path.join("escape", "secret.kif"))).toBeNull();
    expect(resolveKifuPath(tempDir, path.join("escape", "new-book.db"))).toBeNull();
  });

  it("returns canonical relative paths only for files inside the base directory", () => {
    const file = path.join(tempDir, "Games", "record.kif");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "record");
    const outside = path.join(outsideDir, "record.kif");
    fs.writeFileSync(outside, "record");

    expect(getCanonicalRelativePath(tempDir, file)).toBe("Games/record.kif");
    expect(getCanonicalRelativePath(tempDir, path.join(tempDir, "missing.kif"))).toBeNull();
    expect(getCanonicalRelativePath(tempDir, outside)).toBeNull();
  });

  it("classifies supported server file extensions", () => {
    expect(getServerFileKind("game.KIF")).toBe("kifu");
    expect(getServerFileKind("book.sbk")).toBe("book");
    expect(getServerFileKind("positions.sfen")).toBe("sfen");
    expect(getServerFileKind("notes.txt")).toBeNull();
  });

  it("resolves existing directories including the root", () => {
    fs.mkdirSync(path.join(tempDir, "games", "2026"), { recursive: true });

    expect(resolveKifuDirectory(tempDir, "")).toBe(path.resolve(tempDir));
    expect(resolveKifuDirectory(tempDir, "games/2026")).toBe(path.resolve(tempDir, "games/2026"));
    expect(resolveKifuDirectory(tempDir, "games/missing")).toBeNull();
    expect(resolveKifuDirectory(tempDir, "../outside")).toBeNull();
  });

  it("allows the configured root itself to be a symlink", () => {
    const linkedRoot = path.join(outsideDir, "linked-root");
    fs.symlinkSync(tempDir, linkedRoot, "dir");

    expect(resolveKifuDirectory(linkedRoot, "")).toBe(path.resolve(linkedRoot));
  });

  it("lists empty directories and excludes hidden directories and symlinks", async () => {
    fs.mkdirSync(path.join(tempDir, "empty"));
    fs.mkdirSync(path.join(tempDir, "books"));
    fs.writeFileSync(path.join(tempDir, "books", "book.db"), "book");
    fs.mkdirSync(path.join(tempDir, ".hidden"));
    fs.symlinkSync(path.join(tempDir, "empty"), path.join(tempDir, "linked"), "dir");

    expect(await getKifuDirectoryList(tempDir, "")).toEqual([
      { name: "books", path: "books" },
      { name: "empty", path: "empty" },
    ]);
  });

  it("excludes lock directories from directory and file listings", async () => {
    fs.mkdirSync(path.join(tempDir, "games"));
    for (const name of ["book.db.lock", "BOOK.DB.LOCK"]) {
      const nested = path.join(tempDir, name, "nested");
      fs.mkdirSync(nested, { recursive: true });
      for (const file of ["game.kif", "book.db", "positions.sfen"]) {
        fs.writeFileSync(path.join(nested, file), "data");
      }
    }

    expect(await getKifuDirectoryList(tempDir, "")).toEqual([{ name: "games", path: "games" }]);
    expect(await getKifuList(tempDir)).toEqual([]);
    expect(await getBookList(tempDir)).toEqual([]);
    expect(await getPositionList(tempDir)).toEqual([]);
  });

  it.each(["book.db.lock", "BOOK.DB.LOCK", "book.db.lock.", "book.db.lock "])(
    "rejects paths into reserved lock directory %j",
    async (name) => {
      fs.mkdirSync(path.join(tempDir, name, "nested"), { recursive: true });

      expect(resolveKifuDirectory(tempDir, name)).toBeNull();
      expect(resolveKifuDirectory(tempDir, `${name}/nested`)).toBeNull();
      expect(await getKifuDirectoryList(tempDir, name)).toBeNull();
      expect(resolveKifuPath(tempDir, name)).toBeNull();
      expect(resolveKifuPath(tempDir, `${name}/nested/game.kif`)).toBeNull();
      expect(resolveKifuPath(tempDir, `${name}\\nested\\game.kif`)).toBeNull();
    },
  );

  it("rejects a symlink alias into a lock directory for existing and new files", () => {
    const lockDirectory = path.join(tempDir, "book.db.lock");
    fs.mkdirSync(lockDirectory);
    fs.writeFileSync(path.join(lockDirectory, "existing.kif"), "data");
    fs.symlinkSync(lockDirectory, path.join(tempDir, "alias"), "dir");

    expect(resolveKifuPath(tempDir, "alias/existing.kif")).toBeNull();
    expect(resolveKifuPath(tempDir, "alias/new.kif")).toBeNull();
  });

  it("caching logic", async () => {
    fs.writeFileSync(path.join(tempDir, "test1.kif"), "test");
    const list1 = await getKifuList(tempDir);
    expect(list1).toHaveLength(1);

    // Add another file without clearing cache
    fs.writeFileSync(path.join(tempDir, "test2.kif"), "test");
    const list2 = await getKifuList(tempDir);
    expect(list2).toHaveLength(1); // Should still be 1 due to cache
    expect(list2).toBe(list1); // Should be the exact same array instance

    // Clear cache
    clearKifuListCache();
    const list3 = await getKifuList(tempDir);
    expect(list3).toHaveLength(2); // Now it should find both
    expect(list3).not.toBe(list1);
  });
});
