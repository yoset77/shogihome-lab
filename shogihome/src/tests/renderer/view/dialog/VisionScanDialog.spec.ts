import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import VisionScanDialog from "@/renderer/view/dialog/VisionScanDialog.vue";

const mocks = vi.hoisted(() => {
  const destroyModalDialog = vi.fn();
  const showVisionPositionEditDialog = vi.fn();
  return {
    compressImageForVision: vi.fn(),
    scanPositionImage: vi.fn(),
    retain: vi.fn(),
    release: vi.fn(),
    addError: vi.fn(),
    destroyModalDialog,
    showVisionPositionEditDialog,
    store: {
      record: { position: { color: 0 } },
      destroyModalDialog,
      showVisionPositionEditDialog,
    },
  };
});

vi.mock("@/renderer/store", () => ({
  useStore: () => mocks.store,
}));

vi.mock("@/renderer/store/settings", () => ({
  useAppSettings: () => ({ enableVisionCameraAutoOpen: false }),
}));

vi.mock("@/renderer/store/busy", () => ({
  useBusyState: () => ({ retain: mocks.retain, release: mocks.release }),
}));

vi.mock("@/renderer/store/error", () => ({
  useErrorStore: () => ({ add: mocks.addError }),
}));

vi.mock("@/renderer/vision/api", () => ({
  scanPositionImage: mocks.scanPositionImage,
}));

vi.mock("@/renderer/helpers/image", () => ({
  compressImageForVision: mocks.compressImageForVision,
}));

let capturedBlob = new Blob(["photo"], { type: "image/jpeg" });

const mountDialog = () =>
  mount(VisionScanDialog, {
    attachTo: document.body,
    global: {
      stubs: {
        DialogFrame: { template: "<div><slot /></div>" },
        CameraCapture: {
          emits: ["capture", "cancel"],
          template:
            '<button type="button" class="fake-camera-capture" @click="$emit(\'capture\', capturedBlob)">capture</button>',
          data() {
            return { capturedBlob };
          },
        },
        Icon: true,
        HorizontalSelector: true,
      },
    },
  });

const selectFile = async (
  wrapper: ReturnType<typeof mountDialog>,
  file: Blob,
  awaitCompletion = true,
) => {
  const input = wrapper.find('input[type="file"]');
  Object.defineProperty(input.element, "files", { value: [file], configurable: true });
  const triggered = input.trigger("change");
  if (awaitCompletion) {
    await triggered;
  }
  await wrapper.vm.$nextTick();
};

describe("VisionScanDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedBlob = new Blob(["photo"], { type: "image/jpeg" });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-url");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("uses a camera capture without compressing it again", async () => {
    const wrapper = mountDialog();

    await wrapper.findAll(".file-button")[1].trigger("click");
    await wrapper.find(".fake-camera-capture").trigger("click");

    expect(mocks.compressImageForVision).not.toHaveBeenCalled();
    expect(URL.createObjectURL).toHaveBeenCalledWith(capturedBlob);
    expect(wrapper.find(".preview-area img").attributes("src")).toBe("blob:mock-url");
    expect(wrapper.find(".main-buttons button").attributes("disabled")).toBeUndefined();

    wrapper.unmount();
  });

  it("blocks other image actions during file compression without making the app busy", async () => {
    let resolveCompression: (blob: Blob) => void = () => undefined;
    mocks.compressImageForVision.mockReturnValueOnce(
      new Promise<Blob>((resolve) => {
        resolveCompression = resolve;
      }),
    );
    const wrapper = mountDialog();
    const file = new Blob(["image"], { type: "image/jpeg" });
    const compressed = new Blob(["compressed"], { type: "image/jpeg" });
    await wrapper.findAll(".file-button")[1].trigger("click");
    await wrapper.find(".fake-camera-capture").trigger("click");
    const [scanButton, cancelButton] = wrapper.findAll(".main-buttons button");
    expect(scanButton.attributes("disabled")).toBeUndefined();

    await selectFile(wrapper, file, false);

    expect(mocks.compressImageForVision).toHaveBeenCalledTimes(1);
    expect(mocks.compressImageForVision).toHaveBeenCalledWith(file);
    expect(mocks.retain).not.toHaveBeenCalled();
    for (const button of wrapper.findAll(".file-button")) {
      expect(button.attributes("disabled")).toBeDefined();
    }
    expect(scanButton.attributes("disabled")).toBeDefined();
    expect(cancelButton.attributes("disabled")).toBeUndefined();

    await selectFile(wrapper, new Blob(["second"], { type: "image/jpeg" }), false);
    expect(mocks.compressImageForVision).toHaveBeenCalledTimes(1);

    resolveCompression(compressed);
    await flushPromises();

    expect(mocks.release).not.toHaveBeenCalled();
    expect(URL.createObjectURL).toHaveBeenCalledWith(compressed);
    for (const button of wrapper.findAll(".file-button")) {
      expect(button.attributes("disabled")).toBeUndefined();
    }
    expect(scanButton.attributes("disabled")).toBeUndefined();

    wrapper.unmount();
  });

  it.each(["cancel", "unmount"])(
    "discards a compression result that resolves after %s",
    async (exit) => {
      let resolveCompression: (blob: Blob) => void = () => undefined;
      mocks.compressImageForVision.mockReturnValueOnce(
        new Promise<Blob>((resolve) => {
          resolveCompression = resolve;
        }),
      );
      const wrapper = mountDialog();
      const compressed = new Blob(["compressed"], { type: "image/jpeg" });

      await selectFile(wrapper, new Blob(["image"], { type: "image/jpeg" }), false);
      if (exit === "cancel") {
        await wrapper.findAll(".main-buttons button")[1].trigger("click");
        expect(mocks.destroyModalDialog).toHaveBeenCalledTimes(1);
      } else {
        wrapper.unmount();
      }

      resolveCompression(compressed);
      await flushPromises();

      expect(URL.createObjectURL).not.toHaveBeenCalledWith(compressed);
      expect(mocks.addError).not.toHaveBeenCalled();
      if (exit === "cancel") {
        wrapper.unmount();
      }
    },
  );
});
