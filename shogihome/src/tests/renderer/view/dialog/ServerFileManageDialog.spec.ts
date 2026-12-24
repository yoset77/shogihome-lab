import { flushPromises, shallowMount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "@/common/i18n";
import { useServerFileManageStore } from "@/renderer/store/serverFileManage";
import ServerFileManageDialog from "@/renderer/view/dialog/ServerFileManageDialog.vue";

const mocks = vi.hoisted(() => ({
  close: vi.fn(),
  retain: vi.fn(),
  release: vi.fn(),
  addError: vi.fn(),
  showConfirmation: vi.fn(),
  showToast: vi.fn(),
  applyRename: vi.fn(),
  applyDeletion: vi.fn(),
  clearSearchResults: vi.fn(),
  list: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
  deleteDirectory: vi.fn(),
  createDirectory: vi.fn(),
  listBooks: vi.fn(),
  uploadFile: vi.fn(),
}));

vi.mock("@/renderer/store", () => ({
  useStore: () => ({
    closeModalDialog: mocks.close,
    applyServerKifuRename: mocks.applyRename,
    applyServerKifuDeletion: mocks.applyDeletion,
  }),
}));
vi.mock("@/renderer/store/busy", () => ({
  useBusyState: () => ({ retain: mocks.retain, release: mocks.release }),
}));
vi.mock("@/renderer/store/error", () => ({
  useErrorStore: () => ({ add: mocks.addError }),
}));
vi.mock("@/renderer/store/confirm", () => ({
  useConfirmationStore: () => ({ show: mocks.showConfirmation }),
}));
vi.mock("@/renderer/store/toast", () => ({
  useToastStore: () => ({ success: mocks.showToast }),
}));
vi.mock("@/renderer/store/serverKifu", () => ({
  useServerKifuStore: () => ({ clearSearchResults: mocks.clearSearchResults }),
}));
vi.mock("@/renderer/ipc/api", () => ({
  default: {
    listServerManagedFiles: mocks.list,
    renameServerManagedFile: mocks.rename,
    deleteServerManagedFile: mocks.delete,
    deleteServerManagedDirectory: mocks.deleteDirectory,
    createServerDirectory: mocks.createDirectory,
    listServerBook: mocks.listBooks,
    uploadServerFile: mocks.uploadFile,
  },
}));

const rootList = {
  path: "",
  directories: [{ name: "books", path: "books" }],
  files: [
    { name: "game.kif", path: "game.kif", kind: "kifu" as const, version: "v1" },
    { name: "book.db", path: "book.db", kind: "book" as const, version: "v2" },
  ],
};

const mountDialog = () =>
  shallowMount(ServerFileManageDialog, {
    global: {
      stubs: {
        DialogFrame: { template: "<div><slot /></div>" },
        Icon: true,
        ServerDirectoryBrowser: false,
        ServerFileUploadPanel: false,
      },
    },
  });

function fileItem(wrapper: ReturnType<typeof mountDialog>, name: string) {
  return wrapper
    .findAll(".server-selection-item")
    .find((item) => item.find(".entry-header").text().includes(name))!;
}

async function openRename(wrapper: ReturnType<typeof mountDialog>, name: string) {
  const button = fileItem(wrapper, name)
    .findAll("button")
    .find((item) => item.text() === t.renameServerFile)!;
  await button.trigger("click");
}

function toolbarButton(wrapper: ReturnType<typeof mountDialog>, label: string) {
  return wrapper.findAll(".toolbar button").find((button) => button.text() === label)!;
}

describe("ServerFileManageDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const manager = useServerFileManageStore();
    manager.path = "";
    manager.directories = [];
    manager.files = [];
    manager.renameTarget = undefined;
    manager.renameBaseName = "";
    manager.renameExtension = "";
    manager.renameError = "";
    manager.processing = false;
    mocks.list.mockReset().mockResolvedValue(rootList);
    mocks.listBooks.mockResolvedValue([]);
  });

  it("lists directories and supported files with kind labels and file actions", async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const directory = fileItem(wrapper, "books");
    const directoryActions = directory.findAll("button");
    expect(directoryActions).toHaveLength(1);
    expect(directoryActions[0].attributes("aria-label")).toBe(t.deleteEmptyServerDirectory);
    expect(directoryActions[0].attributes("title")).toBe(t.deleteEmptyServerDirectory);
    expect(directoryActions[0].findComponent({ name: "Icon" }).exists()).toBe(true);
    expect(fileItem(wrapper, t.rootDirectory).findAll("button")).toHaveLength(0);
    const kifu = fileItem(wrapper, "game.kif");
    expect(kifu.text()).toContain(t.serverFileKindKifu);
    const actions = kifu.findAll("button");
    expect(actions).toHaveLength(2);
    expect(actions[0].text()).toBe(t.renameServerFile);
    expect(actions[1].attributes("aria-label")).toBe(t.delete);
    expect(actions[1].attributes("title")).toBe(t.delete);
    expect(actions[1].findComponent({ name: "Icon" }).exists()).toBe(true);
    const book = fileItem(wrapper, "book.db");
    expect(book.text()).toContain(t.serverFileKindBook);
    expect(mocks.retain).toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalled();
  });

  it("loads a subdirectory when a directory row is selected", async () => {
    mocks.list.mockResolvedValueOnce(rootList).mockResolvedValueOnce({
      path: "books",
      directories: [],
      files: [
        { name: "positions.sfen", path: "books/positions.sfen", kind: "sfen", version: "v3" },
      ],
    });
    const wrapper = mountDialog();
    await flushPromises();

    await fileItem(wrapper, "books").get(".entry-header").trigger("click");
    await flushPromises();
    expect(mocks.list).toHaveBeenLastCalledWith("books");
    expect(wrapper.text()).toContain("positions.sfen");
    expect(wrapper.text()).toContain(t.serverFileKindSfen);
  });

  it("validates the rename locally and keeps the input on errors", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await openRename(wrapper, "game.kif");

    const input = wrapper.get<HTMLInputElement>(".rename-form input");
    expect(input.element.value).toBe("game");
    expect(wrapper.get(".extension").text()).toBe(".kif");

    await input.setValue("bad/name");
    await wrapper.get(".rename-form").trigger("submit");
    expect(mocks.rename).not.toHaveBeenCalled();
    expect(wrapper.get(".error-message").text()).toBe(t.invalidServerEntryName("bad/name.kif"));
    expect(input.element.value).toBe("bad/name");
  });

  it("keeps the rename input when the server rejects it, then reloads after success", async () => {
    mocks.rename.mockRejectedValueOnce(new Error("name already exists"));
    const wrapper = mountDialog();
    await flushPromises();
    await openRename(wrapper, "game.kif");

    const input = wrapper.get<HTMLInputElement>(".rename-form input");
    await input.setValue("taken");
    await wrapper.get(".rename-form").trigger("submit");
    await flushPromises();
    expect(mocks.rename).toHaveBeenCalledWith({
      path: "game.kif",
      name: "taken.kif",
      version: "v1",
    });
    expect(wrapper.get(".error-message").text()).toBe("name already exists");
    expect(input.element.value).toBe("taken");
    expect(wrapper.find(".rename-panel").exists()).toBe(true);
    expect(mocks.list).toHaveBeenCalledTimes(1);

    mocks.rename.mockResolvedValueOnce({
      path: "renamed.kif",
      name: "renamed.kif",
      kind: "kifu",
    });
    mocks.list.mockResolvedValueOnce({
      path: "",
      directories: [],
      files: [{ name: "renamed.kif", path: "renamed.kif", kind: "kifu", version: "v4" }],
    });
    await input.setValue("renamed");
    await wrapper.get(".rename-form").trigger("submit");
    await flushPromises();
    expect(mocks.rename).toHaveBeenLastCalledWith({
      path: "game.kif",
      name: "renamed.kif",
      version: "v1",
    });
    expect(wrapper.find(".rename-panel").exists()).toBe(false);
    expect(mocks.showToast).toHaveBeenCalledWith(t.serverFileRenamed("renamed.kif"));
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain("renamed.kif");
  });

  it("refreshes a stale rename target version on reload and retries with it", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await openRename(wrapper, "game.kif");
    const input = wrapper.get<HTMLInputElement>(".rename-form input");
    await input.setValue("renamed");

    mocks.list.mockResolvedValueOnce({
      ...rootList,
      files: [{ ...rootList.files[0], version: "v2" }, rootList.files[1]],
    });
    await toolbarButton(wrapper, t.reload).trigger("click");
    await flushPromises();
    expect(wrapper.get(".error-message").text()).toBe(t.serverFileChangedConfirm);
    expect(input.element.value).toBe("renamed");

    mocks.rename.mockResolvedValueOnce({
      path: "renamed.kif",
      name: "renamed.kif",
      kind: "kifu",
    });
    mocks.list.mockResolvedValueOnce({
      path: "",
      directories: [],
      files: [{ name: "renamed.kif", path: "renamed.kif", kind: "kifu", version: "v3" }],
    });
    await wrapper.get(".rename-form").trigger("submit");
    await flushPromises();
    expect(mocks.rename).toHaveBeenCalledWith({
      path: "game.kif",
      name: "renamed.kif",
      version: "v2",
    });
  });

  it("closes the rename panel when navigating to another folder", async () => {
    mocks.list.mockResolvedValueOnce(rootList).mockResolvedValueOnce({
      path: "books",
      directories: [],
      files: [],
    });
    const wrapper = mountDialog();
    await flushPromises();
    await openRename(wrapper, "game.kif");
    expect(wrapper.find(".rename-panel").exists()).toBe(true);

    await fileItem(wrapper, "books").get(".entry-header").trigger("click");
    await flushPromises();
    expect(wrapper.find(".rename-panel").exists()).toBe(false);
  });

  it("confirms deletion with the full server path and preserves the row on failure", async () => {
    mocks.delete.mockRejectedValueOnce(new Error("book is in use"));
    const wrapper = mountDialog();
    await flushPromises();

    const deleteButton = fileItem(wrapper, "book.db")
      .findAll("button")
      .find((item) => item.attributes("aria-label") === t.delete)!;
    await deleteButton.trigger("click");
    expect(mocks.showConfirmation).toHaveBeenCalledOnce();
    const confirmation = mocks.showConfirmation.mock.calls[0][0];
    expect(confirmation.message).toBe(t.deleteServerFileConfirm("server://book.db"));

    confirmation.onOk();
    await flushPromises();
    expect(mocks.delete).toHaveBeenCalledWith("book.db", "v2");
    expect(mocks.addError).toHaveBeenCalledWith(new Error("book is in use"));
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(fileItem(wrapper, "book.db")).toBeDefined();
  });

  it("reloads the list and shows a toast after deletion succeeds", async () => {
    mocks.delete.mockResolvedValueOnce({ path: "game.kif", kind: "kifu" });
    mocks.list.mockResolvedValueOnce(rootList).mockResolvedValueOnce({
      path: "",
      directories: [{ name: "books", path: "books" }],
      files: [{ name: "book.db", path: "book.db", kind: "book", version: "v2" }],
    });
    const wrapper = mountDialog();
    await flushPromises();

    const deleteButton = fileItem(wrapper, "game.kif")
      .findAll("button")
      .find((item) => item.attributes("aria-label") === t.delete)!;
    await deleteButton.trigger("click");
    mocks.showConfirmation.mock.calls[0][0].onOk();
    await flushPromises();
    expect(mocks.delete).toHaveBeenCalledWith("game.kif", "v1");
    expect(mocks.showToast).toHaveBeenCalledWith(t.serverFileDeleted("game.kif"));
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).not.toContain("game.kif");
  });

  it("confirms empty-folder deletion with the warning and preserves the row on failure", async () => {
    mocks.deleteDirectory.mockRejectedValueOnce(new Error("folder is not empty"));
    const wrapper = mountDialog();
    await flushPromises();

    const deleteButton = fileItem(wrapper, "books")
      .findAll("button")
      .find((item) => item.attributes("aria-label") === t.deleteEmptyServerDirectory)!;
    await deleteButton.trigger("click");
    expect(mocks.showConfirmation).toHaveBeenCalledOnce();
    const confirmation = mocks.showConfirmation.mock.calls[0][0];
    expect(confirmation.message).toBe(t.deleteServerDirectoryConfirm("server://books"));

    confirmation.onOk();
    await flushPromises();
    expect(mocks.deleteDirectory).toHaveBeenCalledWith("books");
    expect(mocks.addError).toHaveBeenCalledWith(new Error("folder is not empty"));
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(fileItem(wrapper, "books")).toBeDefined();
    expect(mocks.applyDeletion).not.toHaveBeenCalled();
    expect(mocks.clearSearchResults).not.toHaveBeenCalled();
  });

  it("reloads the list and shows a toast after empty-folder deletion succeeds", async () => {
    mocks.deleteDirectory.mockResolvedValueOnce({ path: "books" });
    mocks.list.mockResolvedValueOnce(rootList).mockResolvedValueOnce({
      ...rootList,
      directories: [],
    });
    const wrapper = mountDialog();
    await flushPromises();

    const deleteButton = fileItem(wrapper, "books")
      .findAll("button")
      .find((item) => item.attributes("aria-label") === t.deleteEmptyServerDirectory)!;
    await deleteButton.trigger("click");
    mocks.showConfirmation.mock.calls[0][0].onOk();
    await flushPromises();
    expect(mocks.deleteDirectory).toHaveBeenCalledWith("books");
    expect(mocks.showToast).toHaveBeenCalledWith(t.serverDirectoryDeleted("books"));
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).not.toContain("books");
  });

  it("creates a new folder in the current directory", async () => {
    mocks.list.mockResolvedValueOnce(rootList).mockResolvedValueOnce({
      ...rootList,
      directories: [...rootList.directories, { name: "new", path: "new" }],
    });
    mocks.createDirectory.mockResolvedValue({ name: "new", path: "new" });
    const wrapper = mountDialog();
    await flushPromises();

    await toolbarButton(wrapper, t.createNewFolder).trigger("click");
    await wrapper.get(".new-directory input").setValue("new");
    await wrapper.get("form.new-directory").trigger("submit");
    await flushPromises();

    expect(mocks.createDirectory).toHaveBeenCalledWith("", "new");
    expect(wrapper.find(".new-directory").exists()).toBe(false);
    expect(wrapper.text()).toContain("new");
  });

  it("uploads into the displayed folder and returns to its refreshed list", async () => {
    mocks.list.mockResolvedValueOnce(rootList).mockResolvedValueOnce({
      ...rootList,
      files: [
        ...rootList.files,
        { name: "uploaded.kif", path: "uploaded.kif", kind: "kifu", version: "v3" },
      ],
    });
    mocks.uploadFile.mockResolvedValue({
      path: "uploaded.kif",
      kind: "kifu",
      size: 4,
      overwritten: false,
    });
    const wrapper = mountDialog();
    await flushPromises();

    await toolbarButton(wrapper, t.upload).trigger("click");
    expect(wrapper.text()).toContain(`server://`);
    const file = new File(["data"], "uploaded.kif");
    const input = wrapper.get<HTMLInputElement>('input[type="file"]');
    Object.defineProperty(input.element, "files", { configurable: true, value: [file] });
    await input.trigger("change");
    await wrapper.get("button.upload").trigger("click");
    await flushPromises();

    expect(mocks.uploadFile).toHaveBeenCalledWith("uploaded.kif", file, false);
    expect(mocks.showToast).toHaveBeenCalledWith(t.nFilesUploaded(1));
    expect(wrapper.find(".file-picker").exists()).toBe(false);
    expect(wrapper.text()).toContain("uploaded.kif");
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });
});
