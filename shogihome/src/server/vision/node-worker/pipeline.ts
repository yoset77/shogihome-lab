import type { BoardDetection, RawImage, VisionResponse } from "./types.js";
import { loadImage } from "./image-io.js";
import { detectBoard } from "./board-detector.js";
import { removePerspective, splitCells } from "./board-splitter.js";
import { recognizeBoard } from "./recognizer.js";
import { buildHandRegions, detectHandPieces } from "./hand-detector.js";
import { scaleCorners } from "./geometry.js";
import { assemblePositionWithInventory, rankPositionCandidates } from "./postprocess.js";

const BOARD_ROTATION_CONFIDENCE_THRESHOLD = 0.9;
const BOARD_ROTATION_MIN_SCORE_GAIN = 0.2;
// The detector polygon sits slightly inside the true board outline, so both
// crops expand the detected corners about their centroid. The hand crop is
// expanded independently from the detected corners (never from the board
// crop); only the chosen orientation is shared between the two.
const BOARD_CORNER_EXPANSION = 1.025;
const HAND_CORNER_EXPANSION = 1.01;
// Hand regions are warped at 2x before the detector's 640 letterbox. When the
// assembled position exceeds a piece-kind limit, detection is retried at 1x
// and accepted only when it yields exactly the standard piece inventory.
const HAND_OUTPUT_SCALE = 2;
const HAND_RETRY_OUTPUT_SCALE = 1;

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
  const { candidates, orientedCorners } = await recognizeBoardOrientation(
    image,
    detection.corners,
    modelDir,
  );
  const handCorners = scaleCorners(orientedCorners, HAND_CORNER_EXPANSION);

  const assembleAtScale = async (outputScale: number) => {
    const handRegions = buildHandRegions(image, handCorners, outputScale);
    const { black, white } = await detectHandPieces(handRegions, modelDir);
    return assemblePositionWithInventory(candidates, sideToMove, detection.warnings, {
      ...black,
      ...white,
    });
  };

  let position = await assembleAtScale(HAND_OUTPUT_SCALE);
  if (position.inventory === "overflow") {
    const retry = await assembleAtScale(HAND_RETRY_OUTPUT_SCALE);
    if (retry.inventory === "exact") {
      position = retry;
    }
  }

  const { response } = position;
  response.candidates = response.candidates.slice(0, maxCandidates);

  return response;
};

const recognizeBoardOrientation = async (
  image: RawImage,
  corners: BoardDetection["corners"],
  modelDir: string,
) => {
  const rankAt = async (orientedCorners: BoardDetection["corners"]) => {
    const boardCorners = scaleCorners(orientedCorners, BOARD_CORNER_EXPANSION);
    const cells = splitCells(removePerspective(image, boardCorners));
    const candidates = rankPositionCandidates(await recognizeBoard(cells, modelDir));
    return { orientedCorners, candidates };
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
