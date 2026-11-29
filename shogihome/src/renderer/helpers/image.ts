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

const TARGET_SHORT_SIDE = 960;
const JPEG_QUALITY = 0.9;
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
    const width = bitmap.width;
    const height = bitmap.height;
    const shortSide = Math.min(width, height);

    if (shortSide <= TARGET_SHORT_SIDE) {
      try {
        return await encodeJpegFromBitmap(bitmap, JPEG_QUALITY);
      } finally {
        bitmap.close();
      }
    }

    const scale = TARGET_SHORT_SIDE / shortSide;
    const newWidth = Math.round(width * scale);
    const newHeight = Math.round(height * scale);

    let resizedBitmap: ImageBitmap | undefined;
    try {
      // Resize during decode to avoid keeping a full-resolution bitmap.
      resizedBitmap = await createImageBitmap(bitmap, {
        resizeWidth: newWidth,
        resizeHeight: newHeight,
        resizeQuality: "medium",
      });
    } catch {
      try {
        return await encodeJpegFromBitmapWithSize(bitmap, newWidth, newHeight);
      } finally {
        bitmap.close();
      }
    }

    try {
      bitmap.close();
      return await encodeJpegFromBitmap(resizedBitmap, JPEG_QUALITY);
    } finally {
      resizedBitmap.close();
    }
  } catch {
    return loadImageFallback(blob);
  }
}

function encodeJpegFromBitmap(bitmap: ImageBitmap, quality: number): Promise<Blob> {
  return encodeJpegFromBitmapWithSize(bitmap, bitmap.width, bitmap.height, quality);
}

function encodeJpegFromBitmapWithSize(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  quality: number = JPEG_QUALITY,
): Promise<Blob> {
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
      quality,
    );
  });
}

function loadImageFallback(blob: Blob): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);

    img.onload = () => {
      URL.revokeObjectURL(url);

      const targetShortSide = TARGET_SHORT_SIDE;
      const width = img.naturalWidth;
      const height = img.naturalHeight;
      const shortSide = Math.min(width, height);

      let newWidth = width;
      let newHeight = height;
      if (shortSide > targetShortSide) {
        const scale = targetShortSide / shortSide;
        newWidth = Math.round(width * scale);
        newHeight = Math.round(height * scale);
      }

      const canvas = document.createElement("canvas");
      canvas.width = newWidth;
      canvas.height = newHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("Failed to get 2d context"));
        return;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "medium";
      ctx.drawImage(img, 0, 0, newWidth, newHeight);

      canvas.toBlob(
        (result) => {
          if (result) {
            resolve(result);
          } else {
            reject(new Error("Canvas toBlob returned null"));
          }
        },
        "image/jpeg",
        JPEG_QUALITY,
      );
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Failed to load image"));
    };

    img.src = url;
  });
}
