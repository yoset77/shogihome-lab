import { mount, flushPromises } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import CameraCapture from "@/renderer/view/dialog/CameraCapture.vue";

const getCameraStreamMock = vi.hoisted(() => vi.fn());
const stopCameraStreamMock = vi.hoisted(() => vi.fn());
const captureVideoFrameMock = vi.hoisted(() => vi.fn());

vi.mock("@/renderer/helpers/camera", () => ({
  getCameraStream: getCameraStreamMock,
  stopCameraStream: stopCameraStreamMock,
  captureVideoFrame: captureVideoFrameMock,
}));

describe("CameraCapture", () => {
  it("stops a stream that resolves after the component is unmounted", async () => {
    let resolveStream: (stream: MediaStream) => void = () => undefined;
    const streamPromise = new Promise<MediaStream>((resolve) => {
      resolveStream = resolve;
    });
    const stream = { getTracks: vi.fn(() => []) } as unknown as MediaStream;
    getCameraStreamMock.mockReturnValueOnce(streamPromise);

    const wrapper = mount(CameraCapture, {
      global: {
        stubs: {
          Icon: true,
        },
      },
    });

    wrapper.unmount();
    resolveStream(stream);
    await flushPromises();

    expect(stopCameraStreamMock).toHaveBeenCalledWith(stream);
  });

  it("ignores repeated shutter clicks while a capture is in progress", async () => {
    let resolveStream: (stream: MediaStream) => void = () => undefined;
    const streamPromise = new Promise<MediaStream>((resolve) => {
      resolveStream = resolve;
    });
    const stream = { getTracks: vi.fn(() => []) } as unknown as MediaStream;
    getCameraStreamMock.mockReturnValueOnce(streamPromise);

    let resolveCapture: (blob: Blob) => void = () => undefined;
    captureVideoFrameMock.mockReturnValueOnce(
      new Promise<Blob>((resolve) => {
        resolveCapture = resolve;
      }),
    );

    const wrapper = mount(CameraCapture, {
      global: {
        stubs: {
          Icon: true,
        },
      },
    });
    const video = wrapper.find("video").element as HTMLVideoElement;
    Object.defineProperty(video, "srcObject", { configurable: true, set: vi.fn() });

    resolveStream(stream);
    await flushPromises();
    video.onloadedmetadata?.call(video, new Event("loadedmetadata"));
    await wrapper.vm.$nextTick();

    const shutter = wrapper.find(".shutter-button");
    void shutter.trigger("click");
    void shutter.trigger("click");

    expect(captureVideoFrameMock).toHaveBeenCalledTimes(1);

    const blob = new Blob(["photo"], { type: "image/jpeg" });
    resolveCapture(blob);
    await flushPromises();

    expect(captureVideoFrameMock).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted("capture")).toEqual([[blob]]);

    wrapper.unmount();
  });
});
