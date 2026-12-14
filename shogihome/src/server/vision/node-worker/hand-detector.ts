import type { Point, RawImage, HandOwnerCounts } from "./types.js";
import { loadSession, createTensor } from "./session.js";
import {
  createYoloOutputView,
  getPerspectiveTransform,
  letterboxImage,
  nms,
  rectifiedRegionSize,
  toRgbNchw,
  warpPolygonRegion,
  imageMeanColor,
} from "./geometry.js";
import path from "node:path";

const HAND_PIECE_CHARS = ["P", "L", "N", "S", "G", "B", "R"];
const CLASS_TO_PIECE: Record<number, string> = {};
HAND_PIECE_CHARS.forEach((c, i) => (CLASS_TO_PIECE[i] = c));

const DEFAULT_MODEL = "hand_piece_detector.onnx";

interface HandRegion {
  owner: "black" | "white";
  placement: string;
  image: RawImage;
}

export const buildHandRegions = (
  image: RawImage,
  corners: [Point, Point, Point, Point],
  outputScale: number = 1,
): HandRegion[] => {
  const src: Point[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const transform = getPerspectiveTransform(src, corners);

  const gapCells = 0.15 / 9;
  const sideWidth = 4.0 / 9;
  const sideHeight = 4.0 / 9;
  const sideVerticalMargin = 1.5 / 9;

  const specs: Array<{ owner: "black" | "white"; placement: string; polygon: Point[] }> = [
    {
      owner: "black",
      placement: "right",
      polygon: [
        [1 + gapCells, 1 - sideHeight - sideVerticalMargin],
        [1 + sideWidth, 1 - sideHeight - sideVerticalMargin],
        [1 + sideWidth, 1 + sideVerticalMargin],
        [1 + gapCells, 1 + sideVerticalMargin],
      ],
    },
    {
      owner: "white",
      placement: "right",
      polygon: [
        [-sideWidth, -sideVerticalMargin],
        [-gapCells, -sideVerticalMargin],
        [-gapCells, sideHeight + sideVerticalMargin],
        [-sideWidth, sideHeight + sideVerticalMargin],
      ],
    },
  ];

  const borderValue = imageMeanColor(image);
  const regions: HandRegion[] = [];
  for (const spec of specs) {
    const polygon = spec.polygon.map((p) => projectPoint(p, transform));
    const [baseW, baseH] = rectifiedRegionSize(corners, spec.polygon);
    const w = Math.max(1, Math.round(baseW * outputScale));
    const h = Math.max(1, Math.round(baseH * outputScale));
    if (w < 10 || h < 10) continue;
    const warped = warpPolygonRegion(image, polygon, w, h, borderValue);
    regions.push({ owner: spec.owner, placement: spec.placement, image: warped });
  }
  return regions;
};

const projectPoint = (p: Point, h: number[]): Point => {
  const w = h[6] * p[0] + h[7] * p[1] + h[8];
  return [(h[0] * p[0] + h[1] * p[1] + h[2]) / w, (h[3] * p[0] + h[4] * p[1] + h[5]) / w];
};

export const detectHandPieces = async (
  regions: HandRegion[],
  modelDir: string,
): Promise<HandOwnerCounts> => {
  const modelPath = path.join(modelDir, DEFAULT_MODEL);
  const session = await loadSession(modelPath);
  const inputName = session.inputNames[0];
  const outputNames = session.outputNames;

  const blackCounts: Record<string, number> = {};
  const whiteCounts: Record<string, number> = {};

  const inputSize = 640;
  for (const region of regions) {
    const { image } = region;
    if (image.width < 10 || image.height < 10) continue;

    const { image: padded, gain, padLeft, padTop } = letterboxImage(image, inputSize, inputSize);
    const tensor = createTensor(inputName, toRgbNchw(padded), [1, 3, inputSize, inputSize]);
    const results = await session.run({ [inputName]: tensor });
    const output = results[outputNames[0]].data as Float32Array;

    const predictions = createYoloOutputView(output, results[outputNames[0]].dims, 11);
    const detections = filterDetections(predictions, 0.5, 0.5, [
      padLeft,
      padTop,
      padLeft + Math.round(image.width * gain),
      padTop + Math.round(image.height * gain),
    ]);

    const target = region.owner === "black" ? blackCounts : whiteCounts;
    for (const classId of detections) {
      let piece = CLASS_TO_PIECE[classId] ?? "";
      if (region.owner === "white") piece = piece.toLowerCase();
      if (piece) target[piece] = (target[piece] ?? 0) + 1;
    }
  }

  return { black: blackCounts, white: whiteCounts };
};

type HandYoloOutputView = ReturnType<typeof createYoloOutputView>;

const filterDetections = (
  predictions: HandYoloOutputView,
  confThreshold: number,
  iouThreshold: number,
  [left, top, right, bottom]: [number, number, number, number],
): number[] => {
  const boxes: Float32Array[] = [];
  const scores: number[] = [];
  const classIds: number[] = [];

  for (let anchor = 0; anchor < predictions.anchors; anchor++) {
    let bestClass = 0;
    let score = predictions.value(anchor, 4);
    for (let c = 1; c < HAND_PIECE_CHARS.length; c++) {
      const classScore = predictions.value(anchor, 4 + c);
      if (classScore > score) {
        score = classScore;
        bestClass = c;
      }
    }
    if (score <= confThreshold) continue;

    const cx = predictions.value(anchor, 0);
    const cy = predictions.value(anchor, 1);
    const w = predictions.value(anchor, 2);
    const h = predictions.value(anchor, 3);
    const x1 = cx - w / 2;
    const y1 = cy - h / 2;
    const x2 = cx + w / 2;
    const y2 = cy + h / 2;
    if (x2 <= left || y2 <= top || x1 >= right || y1 >= bottom) continue;

    boxes.push(new Float32Array([x1, y1, x2, y2]));
    scores.push(score);
    classIds.push(bestClass);
  }

  if (boxes.length === 0) return [];

  // Only counts are returned, so NMS can stay in model coordinates.
  const keep = nms(boxes, scores, iouThreshold);

  return keep.map((idx) => classIds[idx]);
};
