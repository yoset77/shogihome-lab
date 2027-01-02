import { calculateWinRateConfidenceInterval, Z_VALUE_95 } from "@/common/statistics";

describe("common/statistics", () => {
  it("calculateWinRateConfidenceInterval", () => {
    const half = calculateWinRateConfidenceInterval(Z_VALUE_95, 0.5, 10);
    expect(half.lower).toBeCloseTo(0.2366, 4);
    expect(half.upper).toBeCloseTo(0.7634, 4);
    const biased = calculateWinRateConfidenceInterval(Z_VALUE_95, 0.9, 10);
    expect(biased.lower).toBeCloseTo(0.5958, 4);
    expect(biased.upper).toBeCloseTo(0.9821, 4);
  });

  it("calculateWinRateConfidenceInterval/allWinsOrLosses", () => {
    for (let n = 1; n <= 100; n++) {
      const wins = calculateWinRateConfidenceInterval(Z_VALUE_95, 1, n);
      expect(wins.lower).toBeCloseTo(n / (n + Z_VALUE_95 ** 2), 10);
      expect(wins.upper).toBe(1);
      const losses = calculateWinRateConfidenceInterval(Z_VALUE_95, 0, n);
      expect(losses.lower).toBe(0);
      expect(losses.upper).toBeCloseTo(Z_VALUE_95 ** 2 / (n + Z_VALUE_95 ** 2), 10);
    }
  });
});
