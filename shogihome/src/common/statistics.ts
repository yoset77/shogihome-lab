export const Z_VALUE_95 = 1.96;
export const Z_VALUE_99 = 2.58;

export function calculateZValue(x: number, n: number, p: number) {
  return Math.abs(x - n * p) / Math.sqrt(p * (1 - p) * n);
}

export function calculateEloRatingFromWinRate(winRate: number) {
  return 400 * Math.log10(winRate / (1 - winRate));
}

// Wilson score interval for win rate.
export function calculateWinRateConfidenceInterval(
  zValue: number,
  winRate: number,
  n: number,
): { lower: number; upper: number } {
  const z2 = zValue * zValue;
  const denominator = 1 + z2 / n;
  const center = (winRate + z2 / (2 * n)) / denominator;
  const margin =
    (zValue * Math.sqrt((winRate * (1 - winRate)) / n + z2 / (4 * n * n))) / denominator;
  return {
    // Return exact bounds for all-loss and all-win cases to avoid floating-point error.
    lower: winRate === 0 ? 0 : center - margin,
    upper: winRate === 1 ? 1 : center + margin,
  };
}
