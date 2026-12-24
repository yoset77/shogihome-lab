import { beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "@/common/i18n";
import type { ServerManagedFileList } from "@/common/file/manage";

const apiMock = vi.hoisted(() => ({
  listServerManagedFiles: vi.fn(),
  renameServerManagedFile: vi.fn(),
  deleteServerManagedFile: vi.fn(),
  deleteServerManagedDirectory: vi.fn(),
  createServerDirectory: vi.fn(),
}));
const storeMock = vi.hoisted(() => ({
  applyServerKifuRename: vi.fn(),
  applyServerKifuDeletion: vi.fn(),
}));
const kifuMock = vi.hoisted(() => ({ clearSearchResults: vi.fn() }));
const busyMock = vi.hoisted(() => ({ retain: vi.fn(), release: vi.fn() }));
const errorMock = vi.hoisted(() => ({ add: vi.fn() }));
const toastMock = vi.hoisted(() => ({ success: vi.fn() }));

vi.mock("@/renderer/ipc/api", () => ({ default: apiMock }));
vi.mock("@/renderer/store", () => ({ useStore: () => storeMock }));
vi.mock("@/renderer/store/serverKifu", () => ({ useServerKifuStore: () => kifuMock }));
vi.mock("@/renderer/store/busy", () => ({ useBusyState: () => busyMock }));
vi.mock("@/renderer/store/error", () => ({ useErrorStore: () => errorMock }));
vi.mock("@/renderer/store/toast", () => ({ useToastStore: () => toastMock }));

import {
  deleteManagedServerDirectory,
  deleteManagedServerFile,
  listManagedServerFiles,
  renameManagedServerFile,
  ServerFileManageStore,
  validateManagedRenameName,
} from "@/renderer/store/serverFileManage";

const rootList: ServerManagedFileList = {
  path: "",
  directories: [{ name: "books", path: "books" }],
  files: [{ name: "game.kif", path: "game.kif", kind: "kifu", version: "v1" }],
};

describe("store/serverFileManage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists files in the selected directory", async () => {
    apiMock.listServerManagedFiles.mockResolvedValue({
      path: "games",
      directories: [],
      files: [],
    });
    await expect(listManagedServerFiles("games")).resolves.toEqual({
      path: "games",
      directories: [],
      files: [],
    });
    expect(apiMock.listServerManagedFiles).toHaveBeenCalledWith("games");
  });

  it.each([
    ["game.kif", "renamed.kif", undefined],
    ["book.db", "renamed.sbk", t.serverInvalidDestination],
    ["book.db", "book.db", t.serverFileRenameUnchanged],
    ["book.db", "BOOK.DB", t.serverFileRenameUnchanged],
    ["book.db", ".hidden.db", t.invalidServerEntryName(".hidden.db")],
    ["book.db", "bad/name.db", t.invalidServerEntryName("bad/name.db")],
    ["book.db", "book.db.lock", t.invalidServerEntryName("book.db.lock")],
    ["positions.sfen", "positions2.sfen", undefined],
  ])("validates rename %s -> %s", (currentName, newName, expected) => {
    expect(validateManagedRenameName(currentName, newName)).toBe(expected);
  });

  it("updates the current record and clears search results after kifu rename", async () => {
    const request = { path: "games/old.kif", name: "new.kif", version: "v1" };
    const result = {
      path: "games/new.kif",
      name: "new.kif",
      kind: "kifu" as const,
    };
    apiMock.renameServerManagedFile.mockResolvedValue(result);

    await expect(renameManagedServerFile(request)).resolves.toEqual(result);
    expect(apiMock.renameServerManagedFile).toHaveBeenCalledWith(request);
    expect(storeMock.applyServerKifuRename).toHaveBeenCalledWith("games/old.kif", "games/new.kif");
    expect(kifuMock.clearSearchResults).toHaveBeenCalledOnce();
  });

  it("updates the current record and clears search results after kifu deletion", async () => {
    const result = { path: "games/old.kif", kind: "kifu" as const };
    apiMock.deleteServerManagedFile.mockResolvedValue(result);

    await expect(deleteManagedServerFile("games/old.kif", "v1")).resolves.toEqual(result);
    expect(storeMock.applyServerKifuDeletion).toHaveBeenCalledWith("games/old.kif");
    expect(kifuMock.clearSearchResults).toHaveBeenCalledOnce();
  });

  it("keeps the current record and search results for non-kifu changes", async () => {
    apiMock.renameServerManagedFile.mockResolvedValue({
      path: "renamed.db",
      name: "renamed.db",
      kind: "book",
    });
    apiMock.deleteServerManagedFile.mockResolvedValue({ path: "positions.sfen", kind: "sfen" });

    await renameManagedServerFile({ path: "book.db", name: "renamed.db", version: "v1" });
    await deleteManagedServerFile("positions.sfen", "v1");

    expect(storeMock.applyServerKifuRename).not.toHaveBeenCalled();
    expect(storeMock.applyServerKifuDeletion).not.toHaveBeenCalled();
    expect(kifuMock.clearSearchResults).not.toHaveBeenCalled();
  });

  it("deletes an empty directory through the server API", async () => {
    const result = { path: "games/archive" };
    apiMock.deleteServerManagedDirectory.mockResolvedValue(result);

    await expect(deleteManagedServerDirectory("games/archive")).resolves.toEqual(result);
    expect(apiMock.deleteServerManagedDirectory).toHaveBeenCalledWith("games/archive");
    expect(storeMock.applyServerKifuDeletion).not.toHaveBeenCalled();
    expect(kifuMock.clearSearchResults).not.toHaveBeenCalled();
  });

  it("does not update renderer state when the server operation fails", async () => {
    apiMock.renameServerManagedFile.mockRejectedValue(new Error("conflict"));
    apiMock.deleteServerManagedFile.mockRejectedValue(new Error("in use"));

    await expect(
      renameManagedServerFile({ path: "a.kif", name: "b.kif", version: "v1" }),
    ).rejects.toThrow("conflict");
    await expect(deleteManagedServerFile("a.kif", "v1")).rejects.toThrow("in use");
    expect(storeMock.applyServerKifuRename).not.toHaveBeenCalled();
    expect(storeMock.applyServerKifuDeletion).not.toHaveBeenCalled();
    expect(kifuMock.clearSearchResults).not.toHaveBeenCalled();
  });

  it("loads directories and clears an active rename when navigating elsewhere", async () => {
    apiMock.listServerManagedFiles.mockResolvedValueOnce(rootList).mockResolvedValueOnce({
      path: "books",
      directories: [],
      files: [],
    });
    const manager = new ServerFileManageStore();

    await expect(manager.navigate("")).resolves.toBe(true);
    expect(manager.files).toEqual(rootList.files);
    manager.startRename("game.kif");
    expect(manager.renameBaseName).toBe("game");

    await expect(manager.navigate("books")).resolves.toBe(true);
    expect(manager.path).toBe("books");
    expect(manager.renameTarget).toBeUndefined();
    expect(manager.renameBaseName).toBe("");
    expect(busyMock.retain).toHaveBeenCalledTimes(2);
    expect(busyMock.release).toHaveBeenCalledTimes(2);
  });

  it("refreshes a stale rename target on reload without discarding the input", async () => {
    apiMock.listServerManagedFiles
      .mockResolvedValueOnce(rootList)
      .mockResolvedValueOnce({
        ...rootList,
        files: [{ ...rootList.files[0], version: "v2" }],
      })
      .mockResolvedValueOnce({
        path: "",
        directories: [],
        files: [{ name: "renamed.kif", path: "renamed.kif", kind: "kifu", version: "v3" }],
      });
    const manager = new ServerFileManageStore();
    await manager.navigate("");
    manager.startRename("game.kif");
    manager.renameBaseName = "renamed";

    await manager.reload();
    expect(manager.renameTarget?.version).toBe("v2");
    expect(manager.renameBaseName).toBe("renamed");
    expect(manager.renameError).toBe(t.serverFileChangedConfirm);

    apiMock.renameServerManagedFile.mockResolvedValue({
      path: "renamed.kif",
      name: "renamed.kif",
      kind: "kifu",
    });
    await manager.submitRename();
    expect(apiMock.renameServerManagedFile).toHaveBeenCalledWith({
      path: "game.kif",
      name: "renamed.kif",
      version: "v2",
    });
    expect(manager.renameTarget).toBeUndefined();
    expect(manager.files.map((entry) => entry.name)).toEqual(["renamed.kif"]);
    expect(toastMock.success).toHaveBeenCalledWith(t.serverFileRenamed("renamed.kif"));
  });

  it("closes the rename panel when a reload no longer contains the target", async () => {
    apiMock.listServerManagedFiles
      .mockResolvedValueOnce(rootList)
      .mockResolvedValueOnce({ path: "", directories: [], files: [] });
    const manager = new ServerFileManageStore();
    await manager.navigate("");
    manager.startRename("game.kif");

    await manager.reload();
    expect(manager.renameTarget).toBeUndefined();
    expect(manager.renameError).toBe("");
  });

  it("keeps the rename input and list when the server rejects the rename", async () => {
    apiMock.listServerManagedFiles.mockResolvedValue(rootList);
    apiMock.renameServerManagedFile.mockRejectedValue(new Error("file changed"));
    const manager = new ServerFileManageStore();
    await manager.navigate("");
    manager.startRename("game.kif");
    manager.renameBaseName = "renamed";

    await manager.submitRename();

    expect(manager.renameTarget?.path).toBe("game.kif");
    expect(manager.renameBaseName).toBe("renamed");
    expect(manager.renameError).toBe("file changed");
    expect(apiMock.listServerManagedFiles).toHaveBeenCalledOnce();
  });

  it("does not start a second folder load while one is pending", async () => {
    let resolveLoad!: (value: ServerManagedFileList) => void;
    apiMock.listServerManagedFiles.mockImplementationOnce(
      () =>
        new Promise<ServerManagedFileList>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const manager = new ServerFileManageStore();

    const first = manager.navigate("");
    await expect(manager.navigate("books")).resolves.toBe(false);
    expect(apiMock.listServerManagedFiles).toHaveBeenCalledOnce();

    resolveLoad(rootList);
    await expect(first).resolves.toBe(true);
    expect(manager.path).toBe("");
  });

  it("deletes an empty directory, shows a toast, and reloads the list", async () => {
    apiMock.listServerManagedFiles
      .mockResolvedValueOnce(rootList)
      .mockResolvedValueOnce({ ...rootList, directories: [] });
    apiMock.deleteServerManagedDirectory.mockResolvedValue({ path: "books" });
    const manager = new ServerFileManageStore();
    await manager.navigate("");

    await manager.deleteDirectory(rootList.directories[0]);

    expect(apiMock.deleteServerManagedDirectory).toHaveBeenCalledWith("books");
    expect(toastMock.success).toHaveBeenCalledWith(t.serverDirectoryDeleted("books"));
    expect(manager.directories).toEqual([]);
  });

  it("keeps the directory row when the server rejects deletion", async () => {
    apiMock.listServerManagedFiles.mockResolvedValue(rootList);
    apiMock.deleteServerManagedDirectory.mockRejectedValue(new Error("directory is not empty"));
    const manager = new ServerFileManageStore();
    await manager.navigate("");

    await manager.deleteDirectory(rootList.directories[0]);

    expect(errorMock.add).toHaveBeenCalledWith(new Error("directory is not empty"));
    expect(manager.directories).toEqual(rootList.directories);
    expect(apiMock.listServerManagedFiles).toHaveBeenCalledOnce();
  });

  it("creates a directory in the current folder and reloads the list", async () => {
    apiMock.listServerManagedFiles.mockResolvedValueOnce(rootList).mockResolvedValueOnce({
      ...rootList,
      directories: [...rootList.directories, { name: "new", path: "new" }],
    });
    apiMock.createServerDirectory.mockResolvedValue({ name: "new", path: "new" });
    const manager = new ServerFileManageStore();
    await manager.navigate("");

    await expect(manager.createDirectory("new")).resolves.toBe(true);

    expect(apiMock.createServerDirectory).toHaveBeenCalledWith("", "new");
    expect(manager.directories.map((entry) => entry.name)).toEqual(["books", "new"]);
  });
});
