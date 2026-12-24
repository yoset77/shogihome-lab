import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { syncKifuDirectory, onKifuFileEvent, getSyncStatus } from "@/server/kifu_index/sync";
import {
  initDatabase,
  closeDatabase,
  getKifuCount,
  getKifuFileByPath,
} from "@/server/database/kifu_index";
import * as kifuIndexDB from "@/server/database/kifu_index";
import { clearKifuListCache } from "@/server/helpers/kifu";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { STRATEGY_INDEX_VERSION } from "@/server/kifu_index/strategy";

const engineGate = vi.hoisted(() => ({
  path: undefined as string | undefined,
  promise: undefined as Promise<void> | undefined,
}));

vi.mock("@/server/kifu_index/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/kifu_index/engine")>();
  return {
    ...actual,
    buildKifuPositions: vi.fn(actual.buildKifuPositions),
    parseKifuFile: vi.fn(async (...args: Parameters<typeof actual.parseKifuFile>) => {
      const [, relPath] = args;
      if (engineGate.path === relPath && engineGate.promise) {
        await engineGate.promise;
      }
      return actual.parseKifuFile(...args);
    }),
  };
});

import { buildKifuPositions, parseKifuFile } from "@/server/kifu_index/engine";
import { normalizeKifuSearchQuery } from "@/server/kifu_index/query";

describe("server/kifu_index/sync", () => {
  let tempDir: string;
  let dbDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-test-sync-"));
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-test-db-"));
    initDatabase(dbDir);
    clearKifuListCache();
  });

  afterEach(() => {
    closeDatabase();
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(dbDir, { recursive: true, force: true });
    engineGate.path = undefined;
    engineGate.promise = undefined;
  });

  it("should sync directory correctly", async () => {
    // Create some kifu files
    fs.writeFileSync(
      path.join(tempDir, "test1.kif"),
      "先手：先手\n後手：後手\n手数----指手----\n1 ７六歩(77)\n",
    );
    fs.writeFileSync(
      path.join(tempDir, "test2.kif"),
      "先手：太郎\n後手：次郎\n手数----指手----\n1 ２六歩(27)\n",
    );

    await syncKifuDirectory(tempDir);

    expect(getKifuCount()).toBe(2);
    const status = getSyncStatus();
    expect(status.total).toBe(2);
    expect(status.indexed).toBe(2);
    expect(status.isIndexing).toBe(false);

    expect(getKifuFileByPath("test1.kif")).not.toBeUndefined();
    expect(getKifuFileByPath("test2.kif")).not.toBeUndefined();
  });

  function writeBulkFiles(count: number) {
    for (let i = 0; i < count; i++) {
      fs.writeFileSync(
        path.join(tempDir, `bulk_${String(i).padStart(2, "0")}.kif`),
        `先手：Bulk${i}\n手数----指手----\n1 ７六歩(77)\n`,
      );
    }
  }

  it("clears the previous sync error when a later sync succeeds", async () => {
    writeBulkFiles(2);
    const single = vi.spyOn(kifuIndexDB, "upsertKifuFile").mockImplementationOnce(() => {
      throw new Error("transient");
    });
    try {
      await syncKifuDirectory(tempDir);
    } finally {
      single.mockRestore();
    }
    expect(getSyncStatus().lastError).toBeDefined();
    await syncKifuDirectory(tempDir);
    expect(getSyncStatus().lastError).toBeUndefined();
    expect(getKifuCount()).toBe(2);
  });

  it("should handle updates and deletions via events", async () => {
    const kifPath = "event_test.kif";
    const fullPath = path.join(tempDir, kifPath);
    fs.writeFileSync(fullPath, "先手：A\n後手：B\n手数----指手----\n1 ７六歩(77)\n");

    // Add event
    onKifuFileEvent("add", tempDir, kifPath);
    await new Promise((resolve) => setTimeout(resolve, 600)); // Wait for debounce
    expect(getKifuCount()).toBe(1);
    expect(getKifuFileByPath(kifPath)?.black_name).toBe("A");
    expect(getKifuFileByPath(kifPath)?.outcome).toBe("none");

    // Change event
    fs.writeFileSync(fullPath, "先手：C\n後手：D\n手数----指手----\n1 ７六歩(77)\n2 投了\n");
    onKifuFileEvent("change", tempDir, kifPath);
    await new Promise((resolve) => setTimeout(resolve, 600)); // Wait for debounce
    expect(getKifuCount()).toBe(1);
    expect(getKifuFileByPath(kifPath)?.black_name).toBe("C");
    expect(getKifuFileByPath(kifPath)?.outcome).toBe("blackWin");

    // Unlink event
    onKifuFileEvent("unlink", tempDir, kifPath);
    await new Promise((resolve) => setTimeout(resolve, 600)); // Wait for debounce
    expect(getKifuCount()).toBe(0);
  });

  it("reflects rename and deletion events without keeping stale paths", async () => {
    const oldPath = "managed-old.kif";
    const newPath = "managed-new.kif";
    const content = "先手：Managed\n後手：Event\n手数----指手----\n1 ７六歩(77)\n";
    fs.writeFileSync(path.join(tempDir, oldPath), content);
    await syncKifuDirectory(tempDir);
    expect(getKifuFileByPath(oldPath)).toBeDefined();

    fs.renameSync(path.join(tempDir, oldPath), path.join(tempDir, newPath));
    onKifuFileEvent("unlink", tempDir, oldPath);
    onKifuFileEvent("add", tempDir, newPath);
    await vi.waitFor(
      () => {
        expect(getKifuFileByPath(oldPath)).toBeUndefined();
        expect(getKifuFileByPath(newPath)).toBeDefined();
      },
      { timeout: 3000 },
    );

    fs.unlinkSync(path.join(tempDir, newPath));
    onKifuFileEvent("unlink", tempDir, newPath);
    await vi.waitFor(() => expect(getKifuFileByPath(newPath)).toBeUndefined(), {
      timeout: 3000,
    });
    expect(getKifuCount()).toBe(0);
  });

  it.each(["add", "change"] as const)(
    "keeps a recreated file indexed after a directory removal and %s in the same batch",
    async (event) => {
      const directory = path.join(tempDir, "games");
      const relPath = "games/game.kif";
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(tempDir, relPath), "先手：Old\n手数----指手----\n1 ７六歩(77)\n");
      await syncKifuDirectory(tempDir);
      fs.rmSync(directory, { recursive: true });
      onKifuFileEvent("unlink", tempDir, relPath);
      onKifuFileEvent("unlinkDir", tempDir, "games");
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(tempDir, relPath), "先手：New\n手数----指手----\n1 ７六歩(77)\n");
      onKifuFileEvent(event, tempDir, relPath);

      await vi.waitFor(() => expect(getKifuFileByPath(relPath)?.black_name).toBe("New"), {
        timeout: 3000,
      });
      expect(getKifuCount()).toBe(1);
    },
  );

  it("re-indexes a file re-added to a removed directory in a later batch", async () => {
    const directory = path.join(tempDir, "games");
    const removedPath = "games/game.kif";
    fs.mkdirSync(directory);
    fs.writeFileSync(
      path.join(tempDir, removedPath),
      "先手：Old\n手数----指手----\n1 ７六歩(77)\n",
    );
    fs.writeFileSync(path.join(tempDir, "kept.kif"), "先手：Old\n手数----指手----\n1 ７六歩(77)\n");
    await syncKifuDirectory(tempDir);
    const callsBeforeBatch = vi.mocked(parseKifuFile).mock.calls.length;

    // Hold the first batch on a slow parse so it outlives the next batch's debounce.
    let release!: () => void;
    const gated = new Promise<void>((resolve) => (release = resolve));
    engineGate.path = "kept.kif";
    engineGate.promise = gated;

    try {
      // Batch A: directory removal plus a slow change outside the removed directory.
      fs.rmSync(directory, { recursive: true });
      onKifuFileEvent("unlinkDir", tempDir, "games");
      onKifuFileEvent("change", tempDir, "kept.kif");
      // Batch A started when its slow parse call appears.
      await vi.waitFor(() => expect(parseKifuFile).toHaveBeenCalledTimes(callsBeforeBatch + 1), {
        timeout: 3000,
      });

      // Re-add the removed file while batch A is still processing.
      fs.mkdirSync(directory);
      fs.writeFileSync(
        path.join(tempDir, removedPath),
        "先手：New\n手数----指手----\n1 ７六歩(77)\n",
      );
      onKifuFileEvent("add", tempDir, removedPath);
      await new Promise((resolve) => setTimeout(resolve, 600));

      // The next batch must not run concurrently with the unfinished one.
      expect(parseKifuFile).toHaveBeenCalledTimes(callsBeforeBatch + 1);

      release();
      await vi.waitFor(() => expect(getKifuFileByPath(removedPath)?.black_name).toBe("New"), {
        timeout: 3000,
      });
      expect(getKifuFileByPath("kept.kif")?.black_name).toBe("Old");
      expect(getKifuCount()).toBe(2);
      // Let the echoing batch tail (list refresh) settle before the teardown
      // removes the temporary directory.
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      release();
    }
  });

  it("does not scan all indexed paths for ordinary file removals", async () => {
    for (const name of ["first.kif", "second.kif", "kept.kif"]) {
      fs.writeFileSync(path.join(tempDir, name), "手数----指手----\n1 ７六歩(77)\n");
    }
    await syncKifuDirectory(tempDir);
    const allPaths = vi.spyOn(kifuIndexDB, "getAllKifuFilePaths");
    try {
      for (const name of ["first.kif", "second.kif"]) {
        fs.rmSync(path.join(tempDir, name));
        onKifuFileEvent("unlink", tempDir, name);
      }
      await vi.waitFor(() => expect(getKifuCount()).toBe(1), { timeout: 3000 });
      expect(getKifuFileByPath("kept.kif")).toBeDefined();
      expect(allPaths).not.toHaveBeenCalled();
    } finally {
      allPaths.mockRestore();
    }
  });

  it("scans indexed paths once for overlapping directory removals and preserves adjacent paths", async () => {
    const removed = ["games/first.kif", "games/nested/second.kif", "other/third.kif"];
    const kept = "games-old/kept.kif";
    for (const name of [...removed, kept]) {
      fs.mkdirSync(path.dirname(path.join(tempDir, name)), { recursive: true });
      fs.writeFileSync(path.join(tempDir, name), "手数----指手----\n1 ７六歩(77)\n");
    }
    await syncKifuDirectory(tempDir);
    const allPaths = vi.spyOn(kifuIndexDB, "getAllKifuFilePaths");
    try {
      for (const directory of ["games", "other"]) {
        fs.rmSync(path.join(tempDir, directory), { recursive: true });
      }
      onKifuFileEvent("unlink", tempDir, removed[0]);
      for (const directory of ["games/nested", "games", "other"]) {
        onKifuFileEvent("unlinkDir", tempDir, directory);
      }
      await vi.waitFor(() => expect(getKifuCount()).toBe(1), { timeout: 3000 });
      expect(getKifuFileByPath(kept)).toBeDefined();
      for (const name of removed) expect(getKifuFileByPath(name)).toBeUndefined();
      expect(allPaths).toHaveBeenCalledOnce();
    } finally {
      allPaths.mockRestore();
    }
  });

  it("yields to the event loop before finishing a large directory removal", async () => {
    fs.mkdirSync(path.join(tempDir, "games"));
    for (let i = 0; i < 25; i++) {
      fs.writeFileSync(path.join(tempDir, "games", `${i}.kif`), "手数----指手----\n1 ７六歩(77)\n");
    }
    await syncKifuDirectory(tempDir);
    const originalDelete = kifuIndexDB.deleteKifuFile;
    let scheduled = false;
    let remainingWhenYielded: number | undefined;
    const remove = vi.spyOn(kifuIndexDB, "deleteKifuFile").mockImplementation((filePath) => {
      originalDelete(filePath);
      if (!scheduled) {
        scheduled = true;
        setImmediate(() => {
          remainingWhenYielded = getKifuCount();
        });
      }
    });
    try {
      fs.rmSync(path.join(tempDir, "games"), { recursive: true });
      onKifuFileEvent("unlinkDir", tempDir, "games");
      await vi.waitFor(() => expect(getKifuCount()).toBe(0), { timeout: 3000 });
      expect(remainingWhenYielded).toBeGreaterThan(0);
      expect(remainingWhenYielded).toBeLessThan(25);
    } finally {
      remove.mockRestore();
    }
  });

  it("should only index changed files during full sync", async () => {
    const kifPath = "sync_test.kif";
    const fullPath = path.join(tempDir, kifPath);
    fs.writeFileSync(fullPath, "先手：A\n後手：B\n手数----指手----\n1 ７六歩(77)\n");

    await syncKifuDirectory(tempDir);
    expect(getKifuCount()).toBe(1);
    const indexedAt1 = getKifuFileByPath(kifPath)!.indexed_at;

    // Run sync again without changes
    await syncKifuDirectory(tempDir);
    const indexedAt2 = getKifuFileByPath(kifPath)!.indexed_at;
    expect(indexedAt2).toBe(indexedAt1); // Should NOT have been re-indexed

    // Update file
    // Need to wait a bit to ensure mtime changes (filesystem resolution)
    await new Promise((resolve) => setTimeout(resolve, 100));
    fs.writeFileSync(fullPath, "先手：C\n後手：D\n手数----指手----\n1 ７六歩(77)\n");

    await syncKifuDirectory(tempDir);
    const indexedAt3 = getKifuFileByPath(kifPath)!.indexed_at;
    expect(indexedAt3).toBeGreaterThan(indexedAt1); // Should have been re-indexed
    expect(getKifuFileByPath(kifPath)?.black_name).toBe("C");
  });

  it("backfills strategy fields when the pipeline version changes without rebuilding positions", async () => {
    const kifPath = "strategy-backfill.kif";
    fs.writeFileSync(
      path.join(tempDir, kifPath),
      "戦型：角換わり\n手数----指手----\n1 ７六歩(77)\n",
    );
    await syncKifuDirectory(tempDir);
    const before = getKifuFileByPath(kifPath);
    const testDb = new DatabaseSync(path.join(dbDir, "kifu_index.db"));
    try {
      testDb
        .prepare(
          `UPDATE kifu_files
           SET strategy = NULL,
               strategy_source = NULL,
               strategy_classifier_version = NULL,
               strategy_index_version = ?
           WHERE file_path = ?`,
        )
        .run(STRATEGY_INDEX_VERSION - 1, kifPath);
    } finally {
      testDb.close();
    }

    vi.mocked(buildKifuPositions).mockClear();
    await syncKifuDirectory(tempDir);
    expect(buildKifuPositions).not.toHaveBeenCalled();
    const after = getKifuFileByPath(kifPath);
    expect(after?.strategy).toBe("角換わり");
    expect(after?.strategy_index_version).toBe(STRATEGY_INDEX_VERSION);
    expect(after?.indexed_at).toBeGreaterThanOrEqual(before!.indexed_at);
  });

  it("backfills missing outcomes without rebuilding positions or changing the sort timestamp", async () => {
    for (const [name, ending] of [
      ["decisive.kifu", "2 投了\n"],
      ["unfinished.kifu", ""],
    ]) {
      fs.writeFileSync(
        path.join(tempDir, name),
        `戦型：矢倉\n手数----指手----\n1 ７六歩(77)\n${ending}`,
      );
    }
    await syncKifuDirectory(tempDir);
    const indexedAt = getKifuFileByPath("decisive.kifu")!.indexed_at;
    const testDb = new DatabaseSync(path.join(dbDir, "kifu_index.db"));
    try {
      testDb.exec("UPDATE kifu_files SET strategy = '角換わり', outcome = NULL");
    } finally {
      testDb.close();
    }

    vi.mocked(buildKifuPositions).mockClear();
    await syncKifuDirectory(tempDir);
    expect(buildKifuPositions).not.toHaveBeenCalled();
    expect(getKifuFileByPath("decisive.kifu")).toMatchObject({
      strategy: "角換わり",
      indexed_at: indexedAt,
      outcome: "blackWin",
    });
    expect(getKifuFileByPath("unfinished.kifu")?.outcome).toBe("none");

    vi.mocked(parseKifuFile).mockClear();
    await syncKifuDirectory(tempDir);
    expect(parseKifuFile).not.toHaveBeenCalled();
  });

  it("rebuilds positions if a file changes between the scan and strategy backfill", async () => {
    const name = "changed.kifu";
    const fullPath = path.join(tempDir, name);
    fs.writeFileSync(fullPath, "戦型：角換わり\n手数----指手----\n1 ７六歩(77)\n");
    await syncKifuDirectory(tempDir);
    const testDb = new DatabaseSync(path.join(dbDir, "kifu_index.db"));
    try {
      testDb.exec("UPDATE kifu_files SET strategy_index_version = 0");
    } finally {
      testDb.close();
    }
    const original = await vi.importActual<typeof import("@/server/kifu_index/engine")>(
      "@/server/kifu_index/engine",
    );
    vi.mocked(parseKifuFile).mockImplementationOnce((dir, relPath, existing) => {
      fs.writeFileSync(fullPath, "先手：New\n戦型：矢倉\n手数----指手----\n1 ２六歩(27)\n");
      return original.parseKifuFile(dir, relPath, existing);
    });
    await syncKifuDirectory(tempDir);
    expect(getKifuFileByPath(name)?.black_name).toBe("New");
    const search = (sfen: string) => kifuIndexDB.searchKifu(normalizeKifuSearchQuery({ sfen }));
    expect(search("startpos")[0]?.next_move).toBe("☗２六歩");
    expect(search("startpos moves 7g7f")).toHaveLength(0);
    expect(search("startpos moves 2g2f")).toHaveLength(1);
  });

  it("should sync many files without blocking (non-blocking loop check)", async () => {
    for (let i = 0; i < 110; i++) {
      fs.writeFileSync(path.join(tempDir, `test_${i}.kif`), `手数----指手----\n1 ７六歩(77)\n`);
    }

    await syncKifuDirectory(tempDir);

    expect(getKifuCount()).toBe(110);
    const status = getSyncStatus();
    expect(status.total).toBe(110);
    expect(status.indexed).toBe(110);
  });
});
