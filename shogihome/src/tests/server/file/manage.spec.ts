import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ServerDirectoryDeleteResult,
  ServerFileDeleteResult,
  ServerFileRenameResult,
  ServerManagedFileList,
} from "@/common/file/manage";
import type { ServerFileKind } from "@/common/file/upload";
import { t } from "@/common/i18n";
import { requestApp } from "@/tests/server/honoRequest";

const { tempKifuDir, tempBaseDir, port } = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-test-manage-"));
  const dir = path.join(base, "kifu");
  fs.mkdirSync(dir);
  const port = 8900 + Math.floor(Math.random() * 100);
  process.env.PORT = String(port);
  process.env.KIFU_DIR = dir;
  process.env.SHOGIHOME_BASE_PATH = base;
  return { tempKifuDir: dir, tempBaseDir: base, port };
});

import { app } from "@/server/main";
import {
  deleteManagedFile,
  getFileVersion,
  getServerInternalFilePaths,
  isServerInternalFilePath,
  listManagedFiles,
  renameManagedFile,
} from "@/server/file/manage";
import { writeStreamAtomic } from "@/server/file/atomic_stream";
import { acquireFileLocks } from "@/server/file/lock";
import lockfile from "proper-lockfile";
import {
  allocateBookSessionId,
  closeBookSession,
  openBook,
  resetBook,
  saveBook,
} from "@/server/book";
import { tryAcquireBookPathMutation } from "@/server/book/path_claims";
import { addHistory, clearHistory, getHistory } from "@/server/file/history";

const host = `localhost:${port}`;
const fixtureBook = path.resolve("src/tests/testdata/book/yaneuraou.db");
const openedSessions = new Set<number>();

async function listFiles(dir = ""): Promise<ServerManagedFileList> {
  const response = await requestApp(app, "GET", `/api/kifu/files?dir=${encodeURIComponent(dir)}`, {
    host,
  });
  expect(response.status).toBe(200);
  return response.body as unknown as ServerManagedFileList;
}

async function renameViaApi(relPath: string, name: string, version: string) {
  return await requestApp(app, "POST", "/api/kifu/rename", {
    host,
    json: { path: relPath, name, version },
  });
}

async function deleteViaApi(relPath: string, version: string) {
  return await requestApp(
    app,
    "DELETE",
    `/api/kifu/delete?path=${encodeURIComponent(relPath)}&version=${encodeURIComponent(version)}`,
    { host },
  );
}

async function deleteDirectoryViaApi(relPath: string) {
  return await requestApp(
    app,
    "DELETE",
    `/api/kifu/directories?path=${encodeURIComponent(relPath)}`,
    { host },
  );
}

async function versionOf(relPath: string): Promise<string> {
  const listed = await listFiles(
    path.posix.dirname(relPath) === "." ? "" : path.posix.dirname(relPath),
  );
  const entry = listed.files.find((file) => file.path === relPath);
  if (!entry) throw new Error(`File is not listed: ${relPath}`);
  return entry.version;
}

function putFile(relPath: string, content = `content of ${relPath}`): void {
  const fullPath = path.join(tempKifuDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}

function copyBook(fileName: string): string {
  const destination = path.join(tempKifuDir, fileName);
  fs.copyFileSync(fixtureBook, destination);
  return destination;
}

async function assertBookInUse(relPath: string): Promise<void> {
  const version = await versionOf(relPath);
  const deleted = await deleteViaApi(relPath, version);
  expect(deleted.status).toBe(409);
  expect(deleted.textBody).toBe(t.serverBookInUse);
  const renamed = await renameViaApi(relPath, "renamed-book.db", version);
  expect(renamed.status).toBe(409);
  expect(renamed.textBody).toBe(t.serverBookInUse);
  expect(fs.existsSync(path.join(tempKifuDir, relPath))).toBe(true);
}

function isPathProtected(relPath: string): boolean {
  const acquisition = tryAcquireBookPathMutation([path.join(tempKifuDir, relPath)]);
  if (acquisition.ok) {
    acquisition.release();
    return false;
  }
  return true;
}

describe("server/file/manage", () => {
  beforeEach(async () => {
    for (const entry of fs.readdirSync(tempKifuDir)) {
      fs.rmSync(path.join(tempKifuDir, entry), { recursive: true, force: true });
    }
    await clearHistory();
  });

  afterEach(() => {
    for (const session of openedSessions) closeBookSession(session);
    openedSessions.clear();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    fs.rmSync(tempBaseDir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "omits entries that fail the managed file name validator",
    async () => {
      putFile("valid.kif");
      putFile("round:1.kif");
      fs.mkdirSync(path.join(tempKifuDir, "bad:folder"));

      const listed = await listFiles();
      expect(listed.files.map((file) => file.name)).toEqual(["valid.kif"]);
      expect(listed.directories).toEqual([]);
    },
  );

  it("lists directories and supported files with current versions", async () => {
    fs.mkdirSync(path.join(tempKifuDir, "games"));
    fs.mkdirSync(path.join(tempKifuDir, ".hidden"));
    putFile("game.KIF", "kifu");
    putFile("book.db", "book");
    putFile("positions.sfen", "sfen");
    putFile("notes.txt", "unsupported");
    putFile(".hidden.kif", "hidden");
    fs.mkdirSync(path.join(tempKifuDir, "book.db.lock"));
    putFile("book.db.lock/internal.kif", "internal");
    fs.symlinkSync(path.join(tempKifuDir, "games"), path.join(tempKifuDir, "linked"), "junction");

    const listed = await listFiles();
    expect(listed.path).toBe("");
    expect(listed.directories).toEqual([{ name: "games", path: "games" }]);
    expect(listed.files.map(({ name, path: relPath, kind }) => ({ name, relPath, kind }))).toEqual([
      { name: "book.db", relPath: "book.db", kind: "book" },
      { name: "game.KIF", relPath: "game.KIF", kind: "kifu" },
      { name: "positions.sfen", relPath: "positions.sfen", kind: "sfen" },
    ]);
    for (const file of listed.files) expect(file.version).toBeTruthy();

    expect(await listFiles("games")).toEqual({ path: "games", directories: [], files: [] });
  });

  it("hides aliases and rejects deleting a file through an alias", async () => {
    putFile("games/game.kif", "kifu");
    const version = await versionOf("games/game.kif");
    const games = path.join(tempKifuDir, "games");
    const link = path.join(tempKifuDir, "alias.kif");
    let alias = "alias.kif";
    try {
      fs.symlinkSync(path.join(games, "game.kif"), link);
    } catch (error) {
      // Windows without symlink privileges can still link the parent directory.
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") {
        throw error;
      }
      fs.symlinkSync(games, link, "junction");
      alias = "alias.kif/game.kif";
    }
    expect(fs.readFileSync(path.join(tempKifuDir, alias), "utf8")).toBe("kifu");
    const listed = await listFiles();
    expect(listed.files).toEqual([]);
    expect(listed.directories).toEqual([{ name: "games", path: "games" }]);
    expect((await deleteViaApi(alias, version)).status).toBe(403);
    expect(await versionOf("games/game.kif")).toBe(version);
  });

  it("rejects direct listings through directories excluded by the name validator", async () => {
    putFile(".hidden/game.kif");
    putFile("games/.hidden/nested/game.kif");
    putFile("games/archive/game.kif");

    for (const dir of [".hidden", "games/.hidden/nested", "games\\.hidden\\nested"]) {
      const url = `/api/kifu/files?dir=${encodeURIComponent(dir)}`;
      const result = await requestApp(app, "GET", url, { host });
      expect(result.status).toBe(404);
    }
    expect((await listFiles("games/archive")).files).toMatchObject([{ name: "game.kif" }]);
  });

  it.each([
    ["game.kif", "renamed.kif", "kifu"],
    ["book.db", "renamed.db", "book"],
    ["positions.sfen", "renamed.sfen", "sfen"],
  ] as const)(
    "renames %s to %s without changing its content",
    async (sourcePath, destinationName, kind: ServerFileKind) => {
      putFile(sourcePath, "same bytes");
      const version = await versionOf(sourcePath);
      const response = await renameViaApi(sourcePath, destinationName, version);
      expect(response.status).toBe(200);
      const result = response.body as unknown as ServerFileRenameResult;
      const destinationPath = destinationName;
      expect(result).toEqual({ path: destinationPath, name: destinationName, kind });
      expect(fs.existsSync(path.join(tempKifuDir, sourcePath))).toBe(false);
      expect(fs.readFileSync(path.join(tempKifuDir, destinationPath), "utf8")).toBe("same bytes");
      expect((await listFiles()).files.map((file) => file.path)).toEqual([destinationPath]);
    },
  );

  it.each([
    ["game.kif", "kifu"],
    ["book.sbk", "book"],
    ["positions.sfen", "sfen"],
  ] as const)("deletes %s and returns its kind", async (relPath, kind: ServerFileKind) => {
    putFile(relPath);
    const version = await versionOf(relPath);
    const response = await deleteViaApi(relPath, version);
    expect(response.status).toBe(200);
    expect(response.body as unknown as ServerFileDeleteResult).toEqual({ path: relPath, kind });
    expect(fs.existsSync(path.join(tempKifuDir, relPath))).toBe(false);
    expect((await listFiles()).files).toEqual([]);
  });

  it("deletes only empty directories and returns their normalized paths", async () => {
    fs.mkdirSync(path.join(tempKifuDir, "games", "archive"), { recursive: true });

    const nested = await deleteDirectoryViaApi("games\\archive");
    expect(nested.status).toBe(200);
    expect(nested.body as unknown as ServerDirectoryDeleteResult).toEqual({
      path: "games/archive",
    });
    expect(fs.existsSync(path.join(tempKifuDir, "games", "archive"))).toBe(false);

    const parent = await deleteDirectoryViaApi("games");
    expect(parent.status).toBe(200);
    expect(parent.body as unknown as ServerDirectoryDeleteResult).toEqual({ path: "games" });
    expect((await listFiles()).directories).toEqual([]);
  });

  it("rejects non-empty folders even when their contents are not listed", async () => {
    putFile("visible/game.kif");
    putFile("hidden-only/.secret");
    putFile("unsupported-only/note.txt");

    for (const dir of ["visible", "hidden-only", "unsupported-only"]) {
      const response = await deleteDirectoryViaApi(dir);
      expect(response.status).toBe(409);
      expect(response.textBody).toBe(t.serverDirectoryNotEmpty);
      expect(fs.existsSync(path.join(tempKifuDir, dir))).toBe(true);
    }
    expect(fs.readFileSync(path.join(tempKifuDir, "visible", "game.kif"), "utf8")).toBe(
      "content of visible/game.kif",
    );
  });

  it("rejects invalid, missing, file, and symlink directory targets", async () => {
    fs.mkdirSync(path.join(tempKifuDir, "empty"));
    putFile("game.kif");
    fs.mkdirSync(path.join(tempKifuDir, "target"));
    fs.symlinkSync(path.join(tempKifuDir, "target"), path.join(tempKifuDir, "alias"), "junction");

    for (const dir of ["../outside", "empty/.", "empty/", "bad:name", ".hidden", "folder.lock"]) {
      expect((await deleteDirectoryViaApi(dir)).status).toBe(403);
    }
    expect((await deleteDirectoryViaApi(".")).status).toBe(403);
    expect((await deleteDirectoryViaApi("/")).status).toBe(403);

    const missing = await deleteDirectoryViaApi("missing");
    expect(missing.status).toBe(404);
    expect(missing.textBody).toBe(t.directoryNotFound("missing"));

    expect((await deleteDirectoryViaApi("game.kif")).status).toBe(404);
    expect((await deleteDirectoryViaApi("alias")).status).toBe(404);
    expect((await requestApp(app, "DELETE", "/api/kifu/directories", { host })).status).toBe(400);
    expect(fs.existsSync(path.join(tempKifuDir, "empty"))).toBe(true);
    expect(fs.existsSync(path.join(tempKifuDir, "game.kif"))).toBe(true);
    expect(fs.existsSync(path.join(tempKifuDir, "target"))).toBe(true);
    expect(fs.lstatSync(path.join(tempKifuDir, "alias")).isSymbolicLink()).toBe(true);
  });

  it("requires an allowed Origin for empty directory deletion", async () => {
    fs.mkdirSync(path.join(tempKifuDir, "empty"));

    const response = await requestApp(app, "DELETE", "/api/kifu/directories?path=empty", {
      host,
      omitOrigin: true,
    });
    expect(response.status).toBe(403);
    expect(fs.existsSync(path.join(tempKifuDir, "empty"))).toBe(true);
  });

  it("rejects invalid names, extension changes, and unchanged names", async () => {
    putFile("game.kif");
    const version = await versionOf("game.kif");
    for (const [name, status] of [
      ["renamed.kifu", 400],
      ["renamed.db", 400],
      ["game.kif", 400],
      ["GAME.KIF", 400],
      [".hidden.kif", 400],
      ["bad/name.kif", 400],
      ["game.kif.lock", 403],
    ] as const) {
      const response = await renameViaApi("game.kif", name, version);
      expect(response.status).toBe(status);
    }
    expect(fs.existsSync(path.join(tempKifuDir, "game.kif"))).toBe(true);
    expect(fs.readdirSync(tempKifuDir)).toEqual(["game.kif"]);
  });

  it("rejects missing, stale, conflicting, and unsupported sources", async () => {
    putFile("game.kif");
    putFile("existing.kif", "existing");
    const version = await versionOf("game.kif");

    expect((await renameViaApi("missing.kif", "new.kif", version)).status).toBe(404);
    expect((await renameViaApi("game.kif", "existing.kif", `${version}-stale`)).status).toBe(409);
    expect((await renameViaApi("game.kif", "existing.kif", version)).status).toBe(409);
    expect(fs.readFileSync(path.join(tempKifuDir, "existing.kif"), "utf8")).toBe("existing");

    putFile("notes.txt");
    expect((await renameViaApi("notes.txt", "renamed.kif", "any-version")).status).toBe(403);
    expect((await renameViaApi("../outside.kif", "renamed.kif", version)).status).toBe(403);
    fs.mkdirSync(path.join(tempKifuDir, "folder.kif"));
    expect((await renameViaApi("folder.kif", "renamed.kif", "any-version")).status).toBe(403);

    expect(
      (
        await requestApp(app, "POST", "/api/kifu/rename", {
          host,
          json: { path: "game.kif", name: "new.kif" },
        })
      ).status,
    ).toBe(400);
    expect(
      (await requestApp(app, "DELETE", "/api/kifu/delete?path=game.kif", { host })).status,
    ).toBe(400);
  });

  it("requires an allowed Origin for rename and delete", async () => {
    putFile("game.kif");
    const version = await versionOf("game.kif");
    const renamed = await requestApp(app, "POST", "/api/kifu/rename", {
      host,
      omitOrigin: true,
      json: { path: "game.kif", name: "renamed.kif", version },
    });
    expect(renamed.status).toBe(403);
    const deleted = await requestApp(
      app,
      "DELETE",
      `/api/kifu/delete?path=game.kif&version=${version}`,
      { host, omitOrigin: true },
    );
    expect(deleted.status).toBe(403);
    expect(fs.existsSync(path.join(tempKifuDir, "game.kif"))).toBe(true);
  });

  it("never overwrites a destination created after validation", async () => {
    putFile("game.kif", "source");
    const version = await versionOf("game.kif");
    const originalLink = fs.promises.link.bind(fs.promises);
    const linkSpy = vi.spyOn(fs.promises, "link").mockImplementationOnce(async (from, to) => {
      fs.writeFileSync(String(to), "racing writer");
      await originalLink(from, to);
    });
    try {
      await expect(
        renameManagedFile(tempKifuDir, "game.kif", "renamed.kif", version),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      linkSpy.mockRestore();
    }
    expect(fs.readFileSync(path.join(tempKifuDir, "game.kif"), "utf8")).toBe("source");
    expect(fs.readFileSync(path.join(tempKifuDir, "renamed.kif"), "utf8")).toBe("racing writer");
  });

  it("does not delete or rename while an atomic writer holds the file lock", async () => {
    putFile("locked.kif", "old");
    const version = await versionOf("locked.kif");
    const target = path.join(tempKifuDir, "locked.kif");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const upload = writeStreamAtomic(target, async (stream) => {
      started.resolve();
      await release.promise;
      stream.end("uploaded");
      await finished(stream);
    });
    try {
      await started.promise;
      expect((await deleteViaApi("locked.kif", version)).status).toBe(409);
      expect((await renameViaApi("locked.kif", "renamed.kif", version)).status).toBe(409);
      expect(fs.readFileSync(target, "utf8")).toBe("old");
      expect(fs.existsSync(path.join(tempKifuDir, "renamed.kif"))).toBe(false);
    } finally {
      release.resolve();
      await upload;
    }
    expect(fs.readFileSync(target, "utf8")).toBe("uploaded");
    expect(fs.existsSync(`${target}.lock`)).toBe(false);
  });

  it("rolls back the hard link when removing the source fails, and avoids deleting a replacement", async () => {
    putFile("game.kif", "source");
    const version = await versionOf("game.kif");
    const unlinkSpy = vi
      .spyOn(fs.promises, "unlink")
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EPERM" }));
    try {
      await expect(
        renameManagedFile(tempKifuDir, "game.kif", "renamed.kif", version),
      ).rejects.toThrow();
    } finally {
      unlinkSpy.mockRestore();
    }
    expect(fs.readFileSync(path.join(tempKifuDir, "game.kif"), "utf8")).toBe("source");
    expect(fs.existsSync(path.join(tempKifuDir, "renamed.kif"))).toBe(false);
  });

  it("releases already acquired locks when a later lock cannot be acquired", async () => {
    putFile("first.kif");
    putFile("second.kif");
    const firstPath = path.join(tempKifuDir, "first.kif");
    const secondPath = path.join(tempKifuDir, "second.kif");
    const unlockSecond = await lockfile.lock(secondPath, { stale: 10000, realpath: false });
    try {
      await expect(acquireFileLocks([secondPath, firstPath])).rejects.toMatchObject({
        code: "ELOCKED",
      });
    } finally {
      await unlockSecond();
    }
    const unlockFirst = await lockfile.lock(firstPath, { stale: 10000, realpath: false });
    await unlockFirst();
  });

  it("reports an incomplete rename when both links cannot be rolled back", async () => {
    putFile("game.kif", "source");
    const version = await versionOf("game.kif");
    const unlinkSpy = vi
      .spyOn(fs.promises, "unlink")
      .mockRejectedValue(Object.assign(new Error("busy"), { code: "EPERM" }));
    try {
      await expect(
        renameManagedFile(tempKifuDir, "game.kif", "renamed.kif", version),
      ).rejects.toMatchObject({ status: 500, message: t.serverFileRenameIncomplete });
    } finally {
      unlinkSpy.mockRestore();
    }
    expect(fs.existsSync(path.join(tempKifuDir, "game.kif"))).toBe(true);
    expect(fs.existsSync(path.join(tempKifuDir, "renamed.kif"))).toBe(true);
  });

  it("does not fall back to an overwriting rename when hard links are unsupported", async () => {
    putFile("game.kif", "source");
    const version = await versionOf("game.kif");
    const linkSpy = vi
      .spyOn(fs.promises, "link")
      .mockRejectedValueOnce(Object.assign(new Error("not supported"), { code: "ENOTSUP" }));
    try {
      await expect(
        renameManagedFile(tempKifuDir, "game.kif", "renamed.kif", version),
      ).rejects.toMatchObject({ status: 501, message: t.serverFileRenameUnsupported });
    } finally {
      linkSpy.mockRestore();
    }
    expect(fs.readFileSync(path.join(tempKifuDir, "game.kif"), "utf8")).toBe("source");
    expect(fs.existsSync(path.join(tempKifuDir, "renamed.kif"))).toBe(false);
  });

  it("excludes server-owned databases even through a symlinked root alias", async () => {
    const internal = getServerInternalFilePaths(tempKifuDir);
    putFile("analysis.db", "server analysis");
    putFile("kifu_index.db", "server index");
    putFile("game.kif", "kifu");
    const alias = path.join(os.tmpdir(), `shogihome-manage-alias-${Date.now()}`);
    fs.symlinkSync(tempKifuDir, alias, "junction");
    try {
      expect(isServerInternalFilePath(path.join(alias, "analysis.db"), internal)).toBe(true);
      const listed = await listManagedFiles(tempKifuDir, "", internal);
      expect(listed.files.map((file) => file.path)).toEqual(["game.kif"]);
      const version = await versionOf("analysis.db").catch(() => "missing-from-list");
      for (const name of ["analysis.db", "kifu_index.db"]) {
        await expect(deleteManagedFile(tempKifuDir, name, version, internal)).rejects.toMatchObject(
          { status: 403 },
        );
        await expect(
          renameManagedFile(tempKifuDir, name, "renamed.db", version, internal),
        ).rejects.toMatchObject({ status: 403 });
      }
      expect(fs.readFileSync(path.join(tempKifuDir, "analysis.db"), "utf8")).toBe(
        "server analysis",
      );
      expect(fs.readFileSync(path.join(tempKifuDir, "kifu_index.db"), "utf8")).toBe("server index");
    } finally {
      fs.unlinkSync(alias);
    }
  });

  it("protects in-memory books opened through the API until they are closed", async () => {
    copyBook("book.db");
    const sessionId = "manage-book-in-memory";
    try {
      const opened = await requestApp(app, "POST", "/api/book/open?path=book.db", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
        json: {},
      });
      expect(opened.status).toBe(200);
      await assertBookInUse("book.db");

      const closed = await requestApp(app, "POST", "/api/book/close", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
      });
      expect(closed.status).toBe(200);
      const version = await versionOf("book.db");
      expect((await deleteViaApi("book.db", version)).status).toBe(200);
    } finally {
      await requestApp(app, "POST", "/api/book/close", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
      });
    }
  });

  it("protects the real path of a book opened through an internal directory alias", async () => {
    const books = path.join(tempKifuDir, "books");
    fs.mkdirSync(books);
    copyBook("books/book.db");
    fs.symlinkSync(books, path.join(tempKifuDir, "alias"), "junction");
    const headers = { "X-Book-Session-Id": "manage-book-directory-alias" };
    try {
      const opened = await requestApp(app, "POST", "/api/book/open?path=alias/book.db", {
        host,
        headers,
        json: {},
      });
      expect(opened.status).toBe(200);
      await assertBookInUse("books/book.db");
    } finally {
      await requestApp(app, "POST", "/api/book/close", { host, headers });
    }
    const version = await versionOf("books/book.db");
    expect((await deleteViaApi("books/book.db", version)).status).toBe(200);
  });

  it("protects a new save target through a root alias and releases it after the alias is gone", async () => {
    const source = copyBook("source.db");
    const alias = path.join(tempBaseDir, "root-alias");
    fs.symlinkSync(tempKifuDir, alias, "junction");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    await openBook(session, source);
    await saveBook(session, path.join(alias, "new.db"), { overwrite: false });
    fs.unlinkSync(alias);

    expect(isPathProtected("source.db")).toBe(false);
    await assertBookInUse("new.db");
    closeBookSession(session);
    openedSessions.delete(session);
    expect(isPathProtected("new.db")).toBe(false);
  });

  it("keeps the previous target if resolving the new save path fails", async () => {
    const source = copyBook("original.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    await openBook(session, source);
    const failure = Object.assign(new Error("Cannot resolve path"), { code: "EACCES" });
    vi.spyOn(fs.realpathSync, "native").mockImplementationOnce(() => {
      throw failure;
    });
    const target = path.join(tempKifuDir, "new.db");
    await expect(saveBook(session, target)).rejects.toBe(failure);
    expect(fs.existsSync(target)).toBe(false);
    await assertBookInUse("original.db");
  });

  it("recognizes an on-the-fly source through an alias when overwriting its real path", async () => {
    const books = path.join(tempKifuDir, "books");
    fs.mkdirSync(books);
    const source = copyBook("books/source.db");
    fs.symlinkSync(books, path.join(tempKifuDir, "alias"), "junction");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    await openBook(session, path.join(tempKifuDir, "alias", "source.db"), {
      onTheFlyThresholdMB: 0,
    });
    await saveBook(session, path.join(books, "copy.db"), { overwrite: false });
    await assertBookInUse("books/source.db");
    await assertBookInUse("books/copy.db");
    await expect(saveBook(session, source, { overwrite: false })).rejects.toMatchObject({
      status: 409,
    });
    await saveBook(session, source);
    expect(isPathProtected("books/copy.db")).toBe(false);
    await assertBookInUse("books/source.db");
  });

  it.runIf(process.platform === "win32")("protects differently cased book paths", async () => {
    copyBook("Book.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    await openBook(session, path.join(tempKifuDir, "BOOK.DB"));
    await assertBookInUse("Book.db");
  });

  it.runIf(process.platform === "linux")("keeps case-sensitive book paths distinct", async () => {
    const source = copyBook("Book.db");
    copyBook("book.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    await openBook(session, source);
    expect(isPathProtected("book.db")).toBe(false);
    await assertBookInUse("Book.db");
  });

  it("protects on-the-fly book sources and alternate save destinations", async () => {
    const source = copyBook("source.db");
    const destination = path.join(tempKifuDir, "alias.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    expect(await openBook(session, source, { onTheFlyThresholdMB: 0.000001 })).toBe("on-the-fly");
    await saveBook(session, destination, { overwrite: false });

    await assertBookInUse("source.db");
    const aliasVersion = await versionOf("alias.db");
    expect((await deleteViaApi("alias.db", aliasVersion)).status).toBe(409);
    expect((await renameViaApi("alias.db", "other.db", aliasVersion)).status).toBe(409);

    closeBookSession(session);
    openedSessions.delete(session);
    const sourceVersion = await versionOf("source.db");
    expect((await deleteViaApi("source.db", sourceVersion)).status).toBe(200);
    const destinationVersion = await versionOf("alias.db");
    expect((await deleteViaApi("alias.db", destinationVersion)).status).toBe(200);
  });

  it("waits for a pending deletion before opening the same book", async () => {
    const bookPath = copyBook("serialized.db");
    const version = await versionOf("serialized.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    const unlock = await lockfile.lock(bookPath, { stale: 10000, realpath: false });
    let released = false;
    try {
      const deleting = deleteManagedFile(tempKifuDir, "serialized.db", version);
      const opening = openBook(session, bookPath, { onTheFlyThresholdMB: 0.000001 });
      await unlock();
      released = true;
      await expect(deleting).resolves.toEqual({ path: "serialized.db", kind: "book" });
      await expect(opening).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (!released) await unlock();
    }
    expect(fs.existsSync(bookPath)).toBe(false);
  });

  it("allows concurrent on-the-fly opens and releases protection after the last close", async () => {
    const bookPath = copyBook("shared.db");
    const first = allocateBookSessionId();
    const second = allocateBookSessionId();
    openedSessions.add(first);
    openedSessions.add(second);
    const modes = await Promise.all([
      openBook(first, bookPath, { onTheFlyThresholdMB: 0.000001 }),
      openBook(second, bookPath, { onTheFlyThresholdMB: 0.000001 }),
    ]);
    expect(modes).toEqual(["on-the-fly", "on-the-fly"]);

    await assertBookInUse("shared.db");
    closeBookSession(first);
    openedSessions.delete(first);
    await assertBookInUse("shared.db");

    closeBookSession(second);
    openedSessions.delete(second);
    const version = await versionOf("shared.db");
    expect((await deleteViaApi("shared.db", version)).status).toBe(200);
  });

  it("keeps protecting the save target when resetting an existing book", async () => {
    copyBook("reset.db");
    const sessionId = "manage-book-reset";
    try {
      const opened = await requestApp(app, "POST", "/api/book/open?path=reset.db", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
        json: {},
      });
      expect(opened.status).toBe(200);
      const cleared = await requestApp(
        app,
        "POST",
        "/api/book/clear?format=yane2016&preserveTarget=true",
        {
          host,
          headers: { "X-Book-Session-Id": sessionId },
        },
      );
      expect(cleared.status).toBe(200);
      await assertBookInUse("reset.db");

      await requestApp(app, "POST", "/api/book/close", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
      });
      const version = await versionOf("reset.db");
      expect((await deleteViaApi("reset.db", version)).status).toBe(200);
    } finally {
      await requestApp(app, "POST", "/api/book/close", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
      });
    }
  });

  it("releases the session target when clearing without preserving it", async () => {
    copyBook("discard.db");
    const sessionId = "manage-book-discard";
    try {
      const opened = await requestApp(app, "POST", "/api/book/open?path=discard.db", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
        json: {},
      });
      expect(opened.status).toBe(200);

      const cleared = await requestApp(app, "POST", "/api/book/clear?format=yane2016", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
      });
      expect(cleared.status).toBe(200);
      const version = await versionOf("discard.db");
      expect((await deleteViaApi("discard.db", version)).status).toBe(200);
    } finally {
      await requestApp(app, "POST", "/api/book/close", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
      });
    }
  });

  it("releases obsolete save destinations for in-memory books", async () => {
    copyBook("memory-source.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    try {
      expect(await openBook(session, path.join(tempKifuDir, "memory-source.db"))).toBe("in-memory");
      await saveBook(session, path.join(tempKifuDir, "memory-alias.db"));
      expect(isPathProtected("memory-source.db")).toBe(false);
      expect(isPathProtected("memory-alias.db")).toBe(true);

      await saveBook(session, path.join(tempKifuDir, "memory-final.db"));
      expect(isPathProtected("memory-alias.db")).toBe(false);
      expect(isPathProtected("memory-final.db")).toBe(true);
    } finally {
      closeBookSession(session);
      openedSessions.delete(session);
    }
    expect(isPathProtected("memory-final.db")).toBe(false);
  });

  it("retains only the on-the-fly read source and current save destination", async () => {
    copyBook("fly-source.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    try {
      expect(
        await openBook(session, path.join(tempKifuDir, "fly-source.db"), {
          onTheFlyThresholdMB: 0.000001,
        }),
      ).toBe("on-the-fly");
      await saveBook(session, path.join(tempKifuDir, "fly-alias.db"));
      expect(isPathProtected("fly-source.db")).toBe(true);
      expect(isPathProtected("fly-alias.db")).toBe(true);

      await saveBook(session, path.join(tempKifuDir, "fly-final.db"));
      expect(isPathProtected("fly-source.db")).toBe(true);
      expect(isPathProtected("fly-alias.db")).toBe(false);
      expect(isPathProtected("fly-final.db")).toBe(true);
    } finally {
      closeBookSession(session);
      openedSessions.delete(session);
    }
    expect(isPathProtected("fly-source.db")).toBe(false);
    expect(isPathProtected("fly-final.db")).toBe(false);
  });

  it("protects only the overwritten alias after overwriting an aliased on-the-fly book", async () => {
    const source = copyBook("fly-overwrite-source.db");
    const alias = path.join(tempKifuDir, "fly-overwrite-alias.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    try {
      expect(await openBook(session, source, { onTheFlyThresholdMB: 0.000001 })).toBe("on-the-fly");
      await saveBook(session, alias);
      await saveBook(session, alias);

      expect(isPathProtected("fly-overwrite-source.db")).toBe(false);
      expect(isPathProtected("fly-overwrite-alias.db")).toBe(true);
    } finally {
      closeBookSession(session);
      openedSessions.delete(session);
    }
    expect(isPathProtected("fly-overwrite-alias.db")).toBe(false);
  });

  it("releases the alias and protects the source when overwriting the source after saving an alias", async () => {
    const source = copyBook("fly-return-source.db");
    const alias = path.join(tempKifuDir, "fly-return-alias.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    try {
      expect(await openBook(session, source, { onTheFlyThresholdMB: 0.000001 })).toBe("on-the-fly");
      await saveBook(session, alias);
      const failure = new Error("rename failed");
      const rename = vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(failure);
      try {
        await expect(saveBook(session, source)).rejects.toBe(failure);
      } finally {
        rename.mockRestore();
      }
      expect(isPathProtected("fly-return-source.db")).toBe(true);
      expect(isPathProtected("fly-return-alias.db")).toBe(true);

      await saveBook(session, source);

      expect(isPathProtected("fly-return-source.db")).toBe(true);
      expect(isPathProtected("fly-return-alias.db")).toBe(false);
    } finally {
      closeBookSession(session);
      openedSessions.delete(session);
    }
    expect(isPathProtected("fly-return-source.db")).toBe(false);
  });

  it("releases the obsolete read source when resetting an aliased on-the-fly book", async () => {
    const source = copyBook("fly-reset-source.db");
    const alias = path.join(tempKifuDir, "fly-reset-alias.db");
    const session = allocateBookSessionId();
    openedSessions.add(session);
    try {
      expect(await openBook(session, source, { onTheFlyThresholdMB: 0.000001 })).toBe("on-the-fly");
      await saveBook(session, alias);
      expect(isPathProtected("fly-reset-source.db")).toBe(true);
      expect(isPathProtected("fly-reset-alias.db")).toBe(true);

      resetBook(session, "yane2016");
      expect(isPathProtected("fly-reset-source.db")).toBe(false);
      expect(isPathProtected("fly-reset-alias.db")).toBe(true);
    } finally {
      closeBookSession(session);
      openedSessions.delete(session);
    }
    expect(isPathProtected("fly-reset-alias.db")).toBe(false);
  });

  it("updates the record file history after kifu renames and deletions", async () => {
    putFile("history.kif");
    await addHistory("server://history.kif");
    const version = await versionOf("history.kif");
    expect((await renameViaApi("history.kif", "renamed-history.kif", version)).status).toBe(200);
    expect((await getHistory()).entries).toMatchObject([
      { class: "user", userFilePath: "server://renamed-history.kif" },
    ]);

    const renamedVersion = await versionOf("renamed-history.kif");
    expect((await deleteViaApi("renamed-history.kif", renamedVersion)).status).toBe(200);
    expect((await getHistory()).entries).toEqual([]);
  });

  it("normalizes existing server kifu paths when reading history", async () => {
    fs.mkdirSync(path.join(tempKifuDir, "Games"));
    putFile("Games/record.kif");
    await addHistory("server://Games//record.kif");

    const response = await requestApp(app, "GET", "/api/history", { host });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      entries: [{ class: "user", userFilePath: "server://Games/record.kif" }],
    });
  });

  it.runIf(process.platform === "win32")(
    "returns the stored directory casing when saving through a differently cased path",
    async () => {
      fs.mkdirSync(path.join(tempKifuDir, "Games"));
      const response = await requestApp(app, "POST", "/api/kifu/save?path=games/record.kif", {
        host,
        body: "record",
      });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ path: "Games/record.kif" });
      expect(fs.readFileSync(path.join(tempKifuDir, "Games", "record.kif"), "utf8")).toBe("record");
    },
  );

  it.runIf(process.platform === "win32")(
    "updates history when a kifu is managed with its canonical casing",
    async () => {
      fs.mkdirSync(path.join(tempKifuDir, "Games"));
      putFile("Games/record.kif");
      await addHistory("server://games/record.kif");
      expect((await getHistory()).entries).toMatchObject([
        { class: "user", userFilePath: "server://Games/record.kif" },
      ]);
      const version = await versionOf("Games/record.kif");
      expect((await renameViaApi("Games/record.kif", "renamed.kif", version)).status).toBe(200);
      expect((await getHistory()).entries).toMatchObject([
        { class: "user", userFilePath: "server://Games/renamed.kif" },
      ]);

      const renamedVersion = await versionOf("Games/renamed.kif");
      expect((await deleteViaApi("Games/renamed.kif", renamedVersion)).status).toBe(200);
      expect((await getHistory()).entries).toEqual([]);
    },
  );

  it("keeps the existing book protected when opening a replacement fails", async () => {
    copyBook("kept.db");
    const sessionId = "manage-book-failed-open";
    try {
      const opened = await requestApp(app, "POST", "/api/book/open?path=kept.db", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
        json: {},
      });
      expect(opened.status).toBe(200);
      const failed = await requestApp(app, "POST", "/api/book/open?path=missing.db", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
        json: {},
      });
      expect(failed.status).toBe(404);
      const version = await versionOf("kept.db");
      expect((await deleteViaApi("kept.db", version)).status).toBe(409);
    } finally {
      await requestApp(app, "POST", "/api/book/close", {
        host,
        headers: { "X-Book-Session-Id": sessionId },
      });
    }
  });

  it("exposes file versions from stat metadata", () => {
    putFile("version.kif");
    const stat = fs.lstatSync(path.join(tempKifuDir, "version.kif"));
    expect(getFileVersion(stat)).toBe(
      `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
    );
  });
});
