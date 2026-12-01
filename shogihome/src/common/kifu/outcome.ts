export const kifuOutcomes = ["blackWin", "whiteWin", "draw", "none"] as const;
export type KifuOutcome = (typeof kifuOutcomes)[number];
