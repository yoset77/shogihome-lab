import type { BoardDetection, RawImage, VisionResponse } from "./types.js";
import { loadImage } from "./image-io.js";
import { detectBoard } from "./board-detector.js";
import { removePerspective, splitCells } from "./board-splitter.js";
import { recognizeBoard } from "./recognizer.js";
import { buildHandRegions, detectHandPieces } from "./hand-detector.js";
import { assemblePosition, rankPositionCandidates } from "./postprocess.js";

const BOARD_ROTATION_CONFIDENCE_THRESHOLD = 0.9;
const BOARD_ROTATION_MIN_SCORE_GAIN = 0.2;

export interface ScanOptions {
  imagePath: string;
  sideToMove: "black" | "white";
  maxCandidates: number;
  modelDir: string;
}

export const scanImage = async (options: ScanOptions): Promise<VisionResponse> => {
  const { imagePath, sideToMove, maxCandidates, modelDir } = options;

  const image = await loadImage(imagePath);

  const detection = await detectBoard(image, modelDir);
  const { corners, candidates } = await recognizeBoardOrientation(
    image,
    detection.corners,
    modelDir,
  );
  const handRegions = buildHandRegions(image, corners);
  const ownerCounts = await detectHandPieces(handRegions, modelDir);
  const handCounts: Record<string, number> = {};
  for (const [piece, count] of Object.entries(ownerCounts.black)) {
    handCounts[piece] = count;
  }
  for (const [piece, count] of Object.entries(ownerCounts.white)) {
    handCounts[piece] = count;
  }

  const response = assemblePosition(
    candidates,
    sideToMove,
    detection.warnings,
    Object.keys(handCounts).length > 0 ? handCounts : null,
  );

  response.candidates = response.candidates.slice(0, maxCandidates);

  return response;
};

const recognizeBoardOrientation = async (
  image: RawImage,
  corners: BoardDetection["corners"],
  modelDir: string,
) => {
  const rankAt = async (orientedCorners: BoardDetection["corners"]) => {
    const cells = splitCells(removePerspective(image, orientedCorners));
    const candidates = rankPositionCandidates(await recognizeBoard(cells, modelDir));
    return { corners: orientedCorners, candidates };
  };

  let best = await rankAt(corners);
  const originalCandidate = best.candidates[0];
  if (originalCandidate.confidence >= BOARD_ROTATION_CONFIDENCE_THRESHOLD) return best;
  const minScoreForLowConfidenceRotation = originalCandidate.score + BOARD_ROTATION_MIN_SCORE_GAIN;

  // Shift the source corners so rectification rotates the board without another detection.
  const [topLeft, topRight, bottomRight, bottomLeft] = corners;
  const rotations: BoardDetection["corners"][] = [
    [bottomLeft, topLeft, topRight, bottomRight],
    [topRight, bottomRight, bottomLeft, topLeft],
  ];
  for (const rotatedCorners of rotations) {
    const rotated = await rankAt(rotatedCorners);
    const candidate = rotated.candidates[0];
    if (
      (candidate.confidence >= BOARD_ROTATION_CONFIDENCE_THRESHOLD ||
        candidate.score >= minScoreForLowConfidenceRotation) &&
      candidate.score > best.candidates[0].score
    ) {
      best = rotated;
    }
  }
  return best;
};
