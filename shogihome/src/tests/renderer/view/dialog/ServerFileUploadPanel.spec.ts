import { flushPromises, shallowMount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SERVER_UPLOAD_ACCEPT } from "@/common/file/upload";
import { t } from "@/common/i18n";
import ServerFileUploadPanel from "@/renderer/view/dialog/ServerFileUploadPanel.vue";
import { createUploadItem } from "@/renderer/store/serverFileUpload";

const mocks = vi.hoisted(() => ({
  addError: vi.fn(),
  showConfirmation: vi.fn(),
  uploadFiles: vi.fn(),
}));

vi.mock("@/renderer/store/error", () => ({
  useErrorStore: () => ({ add: mocks.addError }),
}));
vi.mock("@/renderer/store/confirm", () => ({
  useConfirmationStore: () => ({ show: mocks.showConfirmation }),
}));
vi.mock("@/renderer/store/serverFileUpload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/store/serverFileUpload")>()),
  uploadServerFiles: mocks.uploadFiles,
}));

const mountPanel = (directory = "") =>
  shallowMount(ServerFileUploadPanel, {
    props: { directory },
    global: {
      stubs: {
        Icon: true,
      },
    },
  });

async function selectFiles(wrapper: ReturnType<typeof mountPanel>, files: File[]) {
  const input = wrapper.find<HTMLInputElement>('input[type="file"]');
  Object.defineProperty(input.element, "files", { configurable: true, value: files });
  await input.trigger("change");
}

describe("ServerFileUploadPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the destination folder and accepts multiple supported files", () => {
    const wrapper = mountPanel("archive/2026");
    const input = wrapper.find<HTMLInputElement>('input[type="file"]');
    expect(input.attributes("multiple")).toBeDefined();
    expect(input.attributes("accept")).toBe(SERVER_UPLOAD_ACCEPT);
    expect(wrapper.get(".destination-path").text()).toBe("server://archive/2026");
    expect(wrapper.find(".server-selection-list").exists()).toBe(false);
  });

  it("lists selected files, edits save names, and removes items individually", async () => {
    const wrapper = mountPanel();
    const files = [new File(["a"], "a.kif"), new File(["b"], "b.db")];
    await selectFiles(wrapper, files);

    expect(wrapper.find(".file-list").text()).toContain("a.kif");
    expect(wrapper.find(".file-list").text()).toContain("b.db");
    await wrapper.findAll(".file .remove")[1].trigger("click");
    expect(wrapper.find(".file-list").text()).toContain("a.kif");
    expect(wrapper.find(".file-list").text()).not.toContain("b.db");

    const original = new File(["data"], "original.KIF");
    await selectFiles(wrapper, [original]);
    await wrapper.findAll(".save-name input").at(-1)!.setValue("renamed");
    expect(wrapper.findAll(".extension").at(-1)!.text()).toBe(".KIF");
    expect(wrapper.find(".file-list").text()).toContain("original.KIF");
  });

  it("uploads selected files to the given directory and reports completion", async () => {
    mocks.uploadFiles.mockResolvedValueOnce({
      uploaded: [{ path: "archive/a.kif" }],
      conflicts: [],
      errors: [],
    });
    const wrapper = mountPanel("archive");
    const file = new File(["data"], "a.kif");
    await selectFiles(wrapper, [file]);
    await wrapper.find("button.upload").trigger("click");
    await flushPromises();

    expect(mocks.uploadFiles).toHaveBeenCalledWith([createUploadItem(file)], "archive");
    expect(wrapper.emitted("completed")).toEqual([[{ uploaded: 1, errors: [] }]]);
  });

  it("retries only conflicting files after confirmation", async () => {
    const wrapper = mountPanel("archive");
    const files = [new File(["new"], "new.kif"), new File(["old"], "old.db")];
    await selectFiles(wrapper, files);
    mocks.uploadFiles.mockResolvedValueOnce({
      uploaded: [{ path: "archive/new.kif" }],
      conflicts: [createUploadItem(files[1])],
      errors: [],
    });
    mocks.uploadFiles.mockResolvedValueOnce({
      uploaded: [{ path: "archive/old.db" }],
      conflicts: [],
      errors: [],
    });

    await wrapper.find("button.upload").trigger("click");
    await flushPromises();

    expect(mocks.uploadFiles).toHaveBeenNthCalledWith(1, files.map(createUploadItem), "archive");
    const confirmation = mocks.showConfirmation.mock.calls[0][0];
    expect(confirmation.message).toContain("archive/old.db");
    await confirmation.onOk();
    await flushPromises();
    expect(mocks.uploadFiles).toHaveBeenNthCalledWith(
      2,
      [createUploadItem(files[1])],
      "archive",
      true,
    );
    expect(wrapper.emitted("completed")).toEqual([[{ uploaded: 2, errors: [] }]]);
  });

  it("reports uploaded files when overwrite confirmation is cancelled", async () => {
    const wrapper = mountPanel("archive");
    const files = [new File(["new"], "new.kif"), new File(["old"], "old.db")];
    await selectFiles(wrapper, files);
    mocks.uploadFiles.mockResolvedValueOnce({
      uploaded: [{ path: "archive/new.kif" }],
      conflicts: [createUploadItem(files[1])],
      errors: [],
    });

    await wrapper.find("button.upload").trigger("click");
    await flushPromises();
    mocks.showConfirmation.mock.calls[0][0].onCancel();
    await flushPromises();

    expect(wrapper.emitted("completed")).toEqual([[{ uploaded: 1, errors: [] }]]);
  });

  it("keeps the selected files and edited name when validation fails", async () => {
    const wrapper = mountPanel("archive");
    const file = new File(["data"], "original.kif");
    await selectFiles(wrapper, [file]);
    await wrapper.get(".save-name input").setValue("../invalid");
    const error = new Error("invalid name");
    mocks.uploadFiles.mockRejectedValueOnce(error);

    await wrapper.find("button.upload").trigger("click");
    await flushPromises();

    expect(mocks.addError).toHaveBeenCalledWith(error);
    expect(wrapper.emitted("completed")).toBeUndefined();
    expect(wrapper.get<HTMLInputElement>(".save-name input").element.value).toBe("../invalid");
    expect(wrapper.find(".file-list").text()).toContain("original.kif");
  });

  it("returns to the file list when going back", async () => {
    const wrapper = mountPanel("archive");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === t.back)!
      .trigger("click");
    expect(wrapper.emitted("back")).toHaveLength(1);
  });
});
