import type { StrategySearchFilter } from "@/common/kifu/strategy_taxonomy";
import type { KifuOutcome } from "@/common/kifu/outcome";

export interface KifuSearchQuery {
  sfen?: string;
  keyword?: string;
  player1?: string;
  player2?: string;
  isStrictTurn?: boolean;
  startDate?: string;
  strategy?: StrategySearchFilter;
  outcome?: KifuOutcome;
}

export interface SfenExportRequest {
  filename: string;
  search: KifuSearchQuery;
  maxMoves?: number;
  standardInitialOnly: boolean;
  overwrite: boolean;
}

export type SfenExportJobState = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface SfenExportJobStatus {
  jobId: string;
  state: SfenExportJobState;
  outputPath: string;
  totalFiles: number;
  processedFiles: number;
  exportedLines: number;
  failedFiles: number;
  error?: string;
}
