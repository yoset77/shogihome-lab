import { getNormalizedSfen } from "@/server/usi/sfen";

describe("server/usi/sfen", () => {
  it("normalizes position startpos", () => {
    expect(getNormalizedSfen("position startpos")).toBe(
      "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -",
    );
  });

  it("applies moves before normalizing", () => {
    expect(getNormalizedSfen("position startpos moves 7g7f 3c3d")).toBe(
      "lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL b -",
    );
  });

  it("accepts startpos without the position prefix", () => {
    expect(getNormalizedSfen("startpos moves 7g7f")).toBe(
      "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w -",
    );
  });

  it("accepts raw SFEN", () => {
    expect(
      getNormalizedSfen("lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1"),
    ).toBe("lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -");
    expect(
      getNormalizedSfen("lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 42"),
    ).toBe("lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -");
  });

  it("rejects invalid commands", () => {
    expect(getNormalizedSfen("position invalid")).toBeNull();
  });
});
