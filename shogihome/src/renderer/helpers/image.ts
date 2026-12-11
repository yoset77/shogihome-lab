/**
 * Compress an image blob for vision scanning.
 * Resizes the image so the shorter side is at most 960px,
 * then outputs a JPEG at 90% quality.
 *
 * EXIF Orientation metadata is applied before compression so the output
 * JPEG has the correct pixel orientation. We use createImageBitmap with
 * { imageOrientation: "from-image" } when available, and fall back to a
 * plain Image element for older browsers.
 *
 * The image is always re-encoded so metadata such as EXIF/GPS is not uploaded.
 */

export const VISION_TARGET_SHORT_SIDE = 960;
export const VISION_JPEG_QUALITY = 0.9;
const SUPPORTED_TYPES = new Set(["image/jpeg", "image/png"]);

function isSupportedImageType(type: string): boolean {
  return SUPPORTED_TYPES.has(type);
}

export async function compressImageForVision(blob: Blob): Promise<Blob> {
  if (!isSupportedImageType(blob.type)) {
    throw new Error(`Unsupported image type: ${blob.type}`);
  }

  if (typeof createImageBitmap !== "function") {
    return loadImageFallback(blob);
  }

  try {
    const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
    return await encodeDecodedBitmap(bitmap);
  } catch {
    return loadImageFallback(blob);
  }
}

type ImageSize = {
  width: number;
  height: number;
};

export function fitWithinShortSide(width: number, height: number): ImageSize {
  const shortSide = Math.min(width, height);
  if (shortSide <= VISION_TARGET_SHORT_SIDE) {
    return { width, height };
  }
  const scale = VISION_TARGET_SHORT_SIDE / shortSide;
  return {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
}

async function encodeDecodedBitmap(bitmap: ImageBitmap): Promise<Blob> {
  let source = bitmap;
  try {
    const { width, height } = fitWithinShortSide(bitmap.width, bitmap.height);
    if (width !== bitmap.width || height !== bitmap.height) {
      try {
        source = await createImageBitmap(bitmap, {
          resizeWidth: width,
          resizeHeight: height,
          resizeQuality: "medium",
        });
      } catch {
        // The canvas can scale the original bitmap instead.
      }
      if (source !== bitmap) {
        bitmap.close();
      }
    }
    return await encodeJpegFromBitmap(source, width, height);
  } finally {
    source.close();
  }
}

function encodeJpegFromBitmap(bitmap: ImageBitmap, width: number, height: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      reject(new Error("Failed to get 2d context"));
      return;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "medium";
    ctx.drawImage(bitmap, 0, 0, width, height);

    canvas.toBlob(
      (result) => {
        if (result) {
          resolve(result);
        } else {
          reject(new Error("Canvas toBlob returned null"));
        }
      },
      "image/jpeg",
      VISION_JPEG_QUALITY,
    );
  });
}

function loadImageFallback(blob: Blob): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);

    img.onload = () => {
      URL.revokeObjectURL(url);

      const { width, height } = fitWithinShortSide(img.naturalWidth, img.naturalHeight);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("Failed to get 2d context"));
        return;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "medium";
      ctx.drawImage(img, 0, 0, width, height);

      canvas.toBlob(
        (result) => {
          if (result) {
            resolve(result);
          } else {
            reject(new Error("Canvas toBlob returned null"));
          }
        },
        "image/jpeg",
        VISION_JPEG_QUALITY,
      );
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Failed to load image"));
    };

    img.src = url;
  });
}
