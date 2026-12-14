import { describe, expect, it } from "vitest";
import {
  assemblePosition,
  assemblePositionWithInventory,
  rankPositionCandidates,
} from "@/server/vision/node-worker/postprocess";
import type { RecognizedCell } from "@/server/vision/node-worker/types";

const emptyCell = (): RecognizedCell => ({
  piece: null,
  confidence: 0.99,
  candidates: [{ piece: null, confidence: 0.99 }],
});

describe("Node vision worker postprocess", () => {
  it("assembles all 81 cells during beam search", () => {
    const recognized = Array.from({ length: 9 }, () => Array.from({ length: 9 }, emptyCell));
    recognized[8][0] = {
      piece: "L",
      confidence: 0.95,
      candidates: [
        { piece: "L", confidence: 0.95 },
        { piece: null, confidence: 0.05 },
      ],
    };

    const response = assemblePosition(rankPositionCandidates(recognized), "black", [], null);

    expect(response.sfen).toBe("9/9/9/9/9/9/9/9/L8 b - 1");
  });

  it("promotes the highest-ranked candidate within the combined piece limits", () => {
    const recognized = Array.from({ length: 9 }, () => Array.from({ length: 9 }, emptyCell));
    recognized[4][4] = {
      piece: "+r",
      confidence: 0.99,
      candidates: [
        { piece: "+r", confidence: 0.99 },
        { piece: null, confidence: 0.01 },
      ],
    };
    recognized[4][5] = {
      piece: "R",
      confidence: 0.98,
      candidates: [
        { piece: "R", confidence: 0.98 },
        { piece: "B", confidence: 0.6 },
        { piece: null, confidence: 0.02 },
      ],
    };

    const ranked = rankPositionCandidates(recognized);
    const baseline = assemblePosition(ranked, "black", [], null);
    const { response, inventory } = assemblePositionWithInventory(ranked, "black", [], { R: 1 });

    expect(baseline.sfen).toBe("9/9/9/9/4+rR3/9/9/9/9 b - 1");
    expect(response.sfen).toBe("9/9/9/9/4+rB3/9/9/9/9 b R 1");
    expect(inventory).toBe("short");
    expect(response.confidence).toBe(ranked[1].confidence);
    expect(response.candidates.map(({ score }) => score)).toEqual(
      [1, 0, 2, 3, 4].map((index) => ranked[index].score),
    );
    expect(response.candidates[0]).toMatchObject({
      sfen: response.sfen,
      violations: response.warnings,
    });
    expect(response.warnings.map(({ code }) => code)).toEqual(["TOTAL_PIECE_COUNT_INVALID"]);
    expect(response.candidates[1].violations.map(({ code }) => code)).toContain(
      "PIECE_COUNT_INVALID",
    );
  });

  it("keeps the original ranking when hand pieces alone exceed the physical inventory", () => {
    const recognized = Array.from({ length: 9 }, () => Array.from({ length: 9 }, emptyCell));
    recognized[4][4] = {
      piece: "B",
      confidence: 0.99,
      candidates: [{ piece: null, confidence: 0.01 }],
    };

    const response = assemblePosition(rankPositionCandidates(recognized), "black", [], { R: 3 });

    expect(response.candidates.map(({ sfen }) => sfen)).toEqual([
      "9/9/9/9/4B4/9/9/9/9 b 3R 1",
      "9/9/9/9/9/9/9/9/9 b 3R 1",
    ]);
    expect(response.sfen).toBe(response.candidates[0].sfen);
    expect(response.warnings.map(({ code }) => code)).toContain("PIECE_COUNT_INVALID");
  });

  it("counts promoted pieces and both hands independently for each pass on the same board", () => {
    const recognized = Array.from({ length: 9 }, () => Array.from({ length: 9 }, emptyCell));
    recognized[0][4] = { piece: "k", confidence: 0.99, candidates: [] };
    recognized[4][4] = { piece: "+p", confidence: 0.99, candidates: [] };
    recognized[8][4] = { piece: "K", confidence: 0.99, candidates: [] };
    const ranked = rankPositionCandidates(recognized);
    const hands = { R: 2, B: 2, G: 4, S: 4, N: 4, L: 4, P: 10, p: 7 };

    // Even with 40 pieces, too many pawns cannot be offset by missing lances.
    const first = assemblePositionWithInventory(ranked, "black", [], { ...hands, P: 12, L: 2 });
    expect(first.inventory).toBe("overflow");
    expect(first.response.warnings.map(({ code }) => code)).toEqual(["PIECE_COUNT_INVALID"]);

    const retry = assemblePositionWithInventory(ranked, "black", [], hands);
    expect(retry.inventory).toBe("exact");
    expect(retry.response.warnings).toEqual([]);
    expect(assemblePositionWithInventory(ranked, "black", [], null).inventory).toBe("short");
  });

  it("keeps the board hard limit when cells do not provide empty candidates", () => {
    const recognized = Array.from({ length: 9 }, () => Array.from({ length: 9 }, emptyCell));
    for (let col = 0; col < 9; col++) {
      recognized[2][col] = {
        piece: "P",
        confidence: 0.99,
        candidates: [{ piece: "P", confidence: 0.99 }],
      };
      recognized[6][col] = {
        piece: "p",
        confidence: 0.99,
        candidates: [{ piece: "p", confidence: 0.99 }],
      };
    }
    recognized[4][0] = {
      piece: "P",
      confidence: 0.99,
      candidates: [{ piece: "P", confidence: 0.99 }],
    };

    const response = assemblePosition(rankPositionCandidates(recognized), "black", [], null);
    const boardSfen = response.sfen.split(" ")[0];

    expect(boardSfen.match(/[Pp]/g)).toHaveLength(18);
    expect(response.warnings.some((warning) => warning.code === "PIECE_COUNT_INVALID")).toBe(false);
  });
});
