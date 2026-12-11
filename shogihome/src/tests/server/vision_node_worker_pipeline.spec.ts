import { beforeEach, describe, expect, it, vi } from "vitest";
import { detectBoard } from "@/server/vision/node-worker/board-detector";
import { buildHandRegions, detectHandPieces } from "@/server/vision/node-worker/hand-detector";
import { loadImage } from "@/server/vision/node-worker/image-io";
import { scanImage } from "@/server/vision/node-worker/pipeline";
import { recognizeBoard } from "@/server/vision/node-worker/recognizer";
import type { BoardDetection, RecognizedCell } from "@/server/vision/node-worker/types";

vi.mock("@/server/vision/node-worker/board-detector.js", () => ({ detectBoard: vi.fn() }));
vi.mock("@/server/vision/node-worker/hand-detector.js", () => ({
  buildHandRegions: vi.fn(),
  detectHandPieces: vi.fn(),
}));
vi.mock("@/server/vision/node-worker/image-io.js", () => ({ loadImage: vi.fn() }));
vi.mock("@/server/vision/node-worker/recognizer.js", () => ({ recognizeBoard: vi.fn() }));

const size = 64;
const data = new Uint8Array(size * size * 4);
for (let y = 0; y < size; y++) {
  for (let x = 0; x < size; x++) {
    const index = (y * size + x) * 4;
    data[index] = x;
    data[index + 1] = y;
    data[index + 3] = 255;
  }
}
const image = { width: size, height: size, data };
const corners: BoardDetection["corners"] = [
  [10, 10],
  [50, 10],
  [50, 50],
  [10, 50],
];
const options = {
  imagePath: "board.png",
  modelDir: ".",
  sideToMove: "white",
  maxCandidates: 1,
} as const;

const recognizedBoard = (piece: string, confidence: number): RecognizedCell[][] =>
  Array.from({ length: 9 }, (_, row) =>
    Array.from({ length: 9 }, (_, col) => ({
      piece: row === 0 && col === 0 ? piece : null,
      confidence,
      candidates: [],
    })),
  );

describe("Node vision worker board orientation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadImage).mockResolvedValue(image);
    vi.mocked(detectBoard).mockResolvedValue({ corners, confidence: 0.99, warnings: [] });
    vi.mocked(buildHandRegions).mockReturnValue([]);
    vi.mocked(detectHandPieces).mockResolvedValue({ black: { S: 1 }, white: { p: 1 } });
  });

  it("keeps high-confidence scans in the original orientation", async () => {
    vi.mocked(recognizeBoard).mockResolvedValueOnce(recognizedBoard("B", 0.95));

    const result = await scanImage(options);

    expect(result.sfen).toBe("B8/9/9/9/9/9/9/9/9 w Sp 1");
    expect(recognizeBoard).toHaveBeenCalledTimes(1);
    expect(buildHandRegions).toHaveBeenCalledWith(image, corners);
  });

  it("uses the detected hand pieces to rank the board before limiting the response", async () => {
    const recognized = recognizedBoard("R", 0.95);
    recognized[0][0].candidates = [{ piece: "B", confidence: 0.8 }];
    vi.mocked(recognizeBoard).mockResolvedValueOnce(recognized);
    vi.mocked(detectHandPieces).mockResolvedValueOnce({ black: { R: 1 }, white: { r: 1 } });

    const result = await scanImage(options);

    expect(result.sfen).toBe("B8/9/9/9/9/9/9/9/9 w Rr 1");
    expect(result.candidates.map(({ sfen }) => sfen)).toEqual([result.sfen]);
  });

  it("tries both quarter turns and recognizes hands using the winning orientation", async () => {
    vi.mocked(recognizeBoard)
      .mockResolvedValueOnce(recognizedBoard("B", 0.75))
      .mockResolvedValueOnce(recognizedBoard("R", 0.96))
      .mockResolvedValueOnce(recognizedBoard("G", 0.98));

    const result = await scanImage(options);

    const topLeftPixels = vi.mocked(recognizeBoard).mock.calls.map(([cells]) => {
      return [...cells[0][0].data.slice(0, 2)];
    });
    expect(topLeftPixels).toEqual([corners[0], corners[3], corners[1]]);
    expect(detectBoard).toHaveBeenCalledTimes(1);
    expect(buildHandRegions).toHaveBeenCalledTimes(1);
    expect(buildHandRegions).toHaveBeenCalledWith(image, [
      corners[1],
      corners[2],
      corners[3],
      corners[0],
    ]);
    expect(detectHandPieces).toHaveBeenCalledTimes(1);
    expect(result.sfen).toBe("G8/9/9/9/9/9/9/9/9 w Sp 1");
    expect(result.confidence).toBeCloseTo(0.98);
    expect(result.candidates.map(({ sfen }) => sfen)).toEqual([result.sfen]);
  });

  it("uses the original score to qualify both low-confidence rotations", async () => {
    vi.mocked(recognizeBoard)
      .mockResolvedValueOnce(recognizedBoard("B", 0.61))
      .mockResolvedValueOnce(recognizedBoard("R", 0.82))
      .mockResolvedValueOnce(recognizedBoard("G", 0.83));

    const result = await scanImage(options);

    expect(buildHandRegions).toHaveBeenCalledWith(image, [
      corners[1],
      corners[2],
      corners[3],
      corners[0],
    ]);
    expect(result.sfen).toBe("G8/9/9/9/9/9/9/9/9 w Sp 1");
    expect(result.confidence).toBeCloseTo(0.83);
  });

  it("keeps the original when low-confidence rotations gain less than the score margin", async () => {
    vi.mocked(recognizeBoard)
      .mockResolvedValueOnce(recognizedBoard("B", 0.7))
      .mockResolvedValueOnce(recognizedBoard("R", 0.85))
      .mockResolvedValueOnce(recognizedBoard("G", 0.89));

    const result = await scanImage(options);

    expect(recognizeBoard).toHaveBeenCalledTimes(3);
    expect(buildHandRegions).toHaveBeenCalledWith(image, corners);
    expect(result.sfen).toBe("B8/9/9/9/9/9/9/9/9 w Sp 1");
    expect(result.confidence).toBeCloseTo(0.7);
  });

  it("keeps the original when neither rotation improves its ranked score", async () => {
    vi.mocked(recognizeBoard)
      .mockResolvedValueOnce(recognizedBoard("B", 0.85))
      .mockResolvedValueOnce(recognizedBoard("P", 0.98))
      .mockResolvedValueOnce(recognizedBoard("G", 0.85));

    const result = await scanImage(options);

    expect(recognizeBoard).toHaveBeenCalledTimes(3);
    expect(buildHandRegions).toHaveBeenCalledWith(image, corners);
    expect(result.sfen).toBe("B8/9/9/9/9/9/9/9/9 w Sp 1");
  });
});
