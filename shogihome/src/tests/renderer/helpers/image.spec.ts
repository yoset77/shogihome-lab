import { beforeEach, describe, expect, it, vi } from "vitest";
import { compressImageForVision } from "@/renderer/helpers/image";

describe("renderer/helpers/image", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalCreateImageBitmap = global.createImageBitmap;

  const mockCtx = {
    drawImage: vi.fn(),
    imageSmoothingEnabled: false,
    imageSmoothingQuality: "low",
  };

  const mockCanvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(),
    toBlob: vi.fn(),
  };

  const createMockCanvas = () => {
    mockCanvas.width = 0;
    mockCanvas.height = 0;
    mockCanvas.getContext.mockReturnValue(mockCtx);
    mockCanvas.toBlob.mockImplementation((callback) => {
      callback(new Blob(["jpeg"], { type: "image/jpeg" }));
    });
    return mockCanvas as unknown as HTMLCanvasElement;
  };

  const createMockBitmap = (width: number, height: number) => {
    return {
      width,
      height,
      close: vi.fn(),
    } as unknown as ImageBitmap;
  };

  const createMockImageClass = (naturalWidth: number, naturalHeight: number) =>
    class MockImage {
      naturalWidth = naturalWidth;
      naturalHeight = naturalHeight;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      constructor() {
        setTimeout(() => {
          this.onload?.();
        }, 0);
      }
    } as unknown as typeof Image;

  const createFailFirstCanvas = () => {
    let calls = 0;
    return {
      width: 0,
      height: 0,
      getContext: vi.fn(() => mockCtx),
      toBlob: vi.fn((callback: (blob: Blob | null) => void) => {
        calls++;
        callback(calls === 1 ? null : new Blob(["jpeg"], { type: "image/jpeg" }));
      }),
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCtx.drawImage.mockClear();
    mockCtx.imageSmoothingEnabled = false;
    mockCtx.imageSmoothingQuality = "low";
    mockCanvas.width = 0;
    mockCanvas.height = 0;
    URL.createObjectURL = vi.fn(() => "blob:mock-url");
    URL.revokeObjectURL = vi.fn();
    global.createImageBitmap = originalCreateImageBitmap;
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    global.createImageBitmap = originalCreateImageBitmap;
  });

  it("rejects unsupported image types", async () => {
    const blob = new Blob(["gif"], { type: "image/gif" });
    await expect(compressImageForVision(blob)).rejects.toThrow("Unsupported image type");
  });

  it("rejects WebP images", async () => {
    const blob = new Blob(["webp"], { type: "image/webp" });
    global.createImageBitmap = vi.fn() as unknown as typeof createImageBitmap;

    await expect(compressImageForVision(blob)).rejects.toThrow(
      "Unsupported image type: image/webp",
    );
    expect(global.createImageBitmap).not.toHaveBeenCalled();
  });

  it("re-encodes small images instead of returning the original blob", async () => {
    const originalCreateElement = document.createElement.bind(document);
    const blob = new Blob(["png"], { type: "image/png" });
    const bitmap = createMockBitmap(800, 600);
    global.createImageBitmap = vi.fn(async () => bitmap) as unknown as typeof createImageBitmap;
    const mockCreateElement = vi
      .spyOn(document, "createElement")
      .mockImplementation((tagName: string) => {
        if (tagName === "canvas") {
          return createMockCanvas();
        }
        return originalCreateElement(tagName);
      });

    const result = await compressImageForVision(blob);

    expect(result).not.toBe(blob);
    expect(result.type).toBe("image/jpeg");
    expect(bitmap.close).toHaveBeenCalled();
    expect(global.createImageBitmap).toHaveBeenCalledWith(blob, { imageOrientation: "from-image" });
    expect(mockCanvas.width).toBe(800);
    expect(mockCanvas.height).toBe(600);
    expect(mockCanvas.toBlob).toHaveBeenCalledWith(expect.any(Function), "image/jpeg", 0.9);

    mockCreateElement.mockRestore();
  });

  it.each([
    { type: "image/jpeg", width: 4032, height: 3024, targetWidth: 1280, targetHeight: 960 },
    { type: "image/png", width: 1600, height: 6827, targetWidth: 960, targetHeight: 4096 },
  ])(
    "decodes $type before resizing it to $targetWidth×$targetHeight",
    async ({ type, width, height, targetWidth, targetHeight }) => {
      const originalCreateElement = document.createElement.bind(document);
      const blob = new Blob(["image"], { type });
      const fullBitmap = createMockBitmap(width, height);
      const resizedBitmap = createMockBitmap(targetWidth, targetHeight);
      const createImageBitmapMock = vi
        .fn()
        .mockResolvedValueOnce(fullBitmap)
        .mockResolvedValueOnce(resizedBitmap);
      global.createImageBitmap = createImageBitmapMock;
      const mockCreateElement = vi
        .spyOn(document, "createElement")
        .mockImplementation((tagName: string) => {
          if (tagName === "canvas") {
            return createMockCanvas();
          }
          return originalCreateElement(tagName);
        });

      const result = await compressImageForVision(blob);

      expect(createImageBitmapMock).toHaveBeenCalledTimes(2);
      expect(createImageBitmapMock).toHaveBeenNthCalledWith(1, blob, {
        imageOrientation: "from-image",
      });
      expect(createImageBitmapMock).toHaveBeenNthCalledWith(2, fullBitmap, {
        resizeWidth: targetWidth,
        resizeHeight: targetHeight,
        resizeQuality: "medium",
      });
      expect(result.type).toBe("image/jpeg");
      expect(mockCanvas.width).toBe(targetWidth);
      expect(mockCanvas.height).toBe(targetHeight);
      expect(mockCtx.imageSmoothingEnabled).toBe(true);
      expect(mockCtx.imageSmoothingQuality).toBe("medium");
      expect(mockCtx.drawImage).toHaveBeenCalledWith(
        resizedBitmap,
        0,
        0,
        targetWidth,
        targetHeight,
      );
      expect(mockCanvas.toBlob).toHaveBeenCalledWith(expect.any(Function), "image/jpeg", 0.9);
      expect(fullBitmap.close).toHaveBeenCalledTimes(1);
      expect(vi.mocked(fullBitmap.close).mock.invocationCallOrder[0]).toBeLessThan(
        mockCanvas.toBlob.mock.invocationCallOrder[0],
      );
      expect(resizedBitmap.close).toHaveBeenCalledTimes(1);

      mockCreateElement.mockRestore();
    },
  );

  it("falls back to Image when encoding the decoded bitmap fails", async () => {
    const originalCreateElement = document.createElement.bind(document);
    const originalImage = global.Image;
    global.Image = createMockImageClass(800, 600);
    const blob = new Blob(["jpeg"], { type: "image/jpeg" });
    const bitmap = createMockBitmap(800, 600);
    const canvas = createFailFirstCanvas();

    global.createImageBitmap = vi.fn(async () => bitmap) as unknown as typeof createImageBitmap;

    const mockCreateElement = vi
      .spyOn(document, "createElement")
      .mockImplementation((tagName: string) => {
        if (tagName === "canvas") {
          return canvas as unknown as HTMLCanvasElement;
        }
        return originalCreateElement(tagName);
      });

    const result = await compressImageForVision(blob);

    expect(result.type).toBe("image/jpeg");
    expect(canvas.toBlob).toHaveBeenCalledTimes(2);
    expect(canvas.width).toBe(800);
    expect(canvas.height).toBe(600);
    expect(bitmap.close).toHaveBeenCalled();

    mockCreateElement.mockRestore();
    global.Image = originalImage;
  });

  it("falls back to Image when canvas-scaling the decoded bitmap fails to encode", async () => {
    const originalCreateElement = document.createElement.bind(document);
    const originalImage = global.Image;
    global.Image = createMockImageClass(1920, 1080);
    const blob = new Blob(["jpeg"], { type: "image/jpeg" });
    const fullBitmap = createMockBitmap(1920, 1080);
    const canvas = createFailFirstCanvas();

    global.createImageBitmap = vi.fn(
      async (source: ImageBitmapSource, options?: ImageBitmapOptions) => {
        if (source === blob) {
          expect(options).toEqual({ imageOrientation: "from-image" });
          return fullBitmap;
        }
        // Resize from bitmap fails, so encoding falls back to canvas scaling.
        throw new Error("resize not supported");
      },
    ) as unknown as typeof createImageBitmap;

    const mockCreateElement = vi
      .spyOn(document, "createElement")
      .mockImplementation((tagName: string) => {
        if (tagName === "canvas") {
          return canvas as unknown as HTMLCanvasElement;
        }
        return originalCreateElement(tagName);
      });

    const result = await compressImageForVision(blob);

    expect(result.type).toBe("image/jpeg");
    expect(canvas.toBlob).toHaveBeenCalledTimes(2);
    expect(canvas.width).toBe(1707);
    expect(canvas.height).toBe(960);
    expect(mockCtx.drawImage).toHaveBeenCalledWith(fullBitmap, 0, 0, 1707, 960);
    expect(fullBitmap.close).toHaveBeenCalled();

    mockCreateElement.mockRestore();
    global.Image = originalImage;
  });

  it("falls back to canvas scaling when createImageBitmap resize fails", async () => {
    const originalCreateElement = document.createElement.bind(document);
    const blob = new Blob(["jpeg"], { type: "image/jpeg" });
    const fullBitmap = createMockBitmap(1920, 1080);

    global.createImageBitmap = vi.fn(
      async (source: ImageBitmapSource, options?: ImageBitmapOptions) => {
        if (source === blob) {
          expect(options).toEqual({ imageOrientation: "from-image" });
          return fullBitmap;
        }
        // Resize call fails.
        throw new Error("resize not supported");
      },
    ) as unknown as typeof createImageBitmap;

    const mockCreateElement = vi
      .spyOn(document, "createElement")
      .mockImplementation((tagName: string) => {
        if (tagName === "canvas") {
          return createMockCanvas();
        }
        return originalCreateElement(tagName);
      });

    const result = await compressImageForVision(blob);

    expect(result.type).toBe("image/jpeg");
    expect(mockCanvas.width).toBe(1707);
    expect(mockCanvas.height).toBe(960);
    expect(mockCtx.drawImage).toHaveBeenCalledWith(fullBitmap, 0, 0, 1707, 960);
    expect(fullBitmap.close).toHaveBeenCalled();

    mockCreateElement.mockRestore();
  });

  it("falls back to Image when createImageBitmap is not available", async () => {
    const originalImage = global.Image;
    const originalCreateElement = document.createElement.bind(document);
    global.createImageBitmap = undefined as unknown as typeof createImageBitmap;

    global.Image = class MockImage {
      naturalWidth = 1920;
      naturalHeight = 1080;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      constructor() {
        setTimeout(() => {
          this.onload?.();
        }, 0);
      }
    } as unknown as typeof Image;

    const mockCreateElement = vi
      .spyOn(document, "createElement")
      .mockImplementation((tagName: string) => {
        if (tagName === "canvas") {
          return createMockCanvas();
        }
        return originalCreateElement(tagName);
      });

    const blob = new Blob(["png"], { type: "image/png" });
    const result = await compressImageForVision(blob);

    expect(result.type).toBe("image/jpeg");
    expect(mockCanvas.width).toBe(1707);
    expect(mockCanvas.height).toBe(960);
    expect(mockCtx.imageSmoothingQuality).toBe("medium");

    mockCreateElement.mockRestore();
    global.Image = originalImage;
  });

  it("falls back to Image when createImageBitmap rejects", async () => {
    const originalImage = global.Image;
    const originalCreateElement = document.createElement.bind(document);
    global.createImageBitmap = vi.fn(async () => {
      throw new Error("not supported");
    }) as unknown as typeof createImageBitmap;

    global.Image = class MockImage {
      naturalWidth = 1920;
      naturalHeight = 1080;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      constructor() {
        setTimeout(() => {
          this.onload?.();
        }, 0);
      }
    } as unknown as typeof Image;

    const mockCreateElement = vi
      .spyOn(document, "createElement")
      .mockImplementation((tagName: string) => {
        if (tagName === "canvas") {
          return createMockCanvas();
        }
        return originalCreateElement(tagName);
      });

    const blob = new Blob(["png"], { type: "image/png" });
    const result = await compressImageForVision(blob);

    expect(result.type).toBe("image/jpeg");
    expect(global.createImageBitmap).toHaveBeenCalled();

    mockCreateElement.mockRestore();
    global.Image = originalImage;
  });

  it("rejects when image load fails", async () => {
    const originalImage = global.Image;
    global.createImageBitmap = undefined as unknown as typeof createImageBitmap;

    global.Image = class MockImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      constructor() {
        setTimeout(() => {
          this.onerror?.();
        }, 0);
      }
    } as unknown as typeof Image;

    const blob = new Blob(["png"], { type: "image/png" });
    await expect(compressImageForVision(blob)).rejects.toThrow("Failed to load image");

    global.Image = originalImage;
  });
});
