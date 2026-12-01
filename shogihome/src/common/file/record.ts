import { decodeText, encodeText } from "@/common/helpers/encode";
import {
  ImmutableRecord,
  Record,
  exportCSA,
  exportKI2,
  exportKIF,
  importCSA,
  importKI2,
  importKIF,
  exportJKFString,
} from "tsshogi";
import type { SearchableStrategy, StrategySource } from "@/common/kifu/strategy_taxonomy";
import type { KifuOutcome } from "@/common/kifu/outcome";
import { importJKFSafely, MAX_JKF_BYTES } from "./jkf";
import { t } from "@/common/i18n";

export enum RecordFileFormat {
  KIF = ".kif",
  KIFU = ".kifu",
  KI2 = ".ki2",
  KI2U = ".ki2u",
  CSA = ".csa",
  SFEN = ".sfen",
  JKF = ".jkf",
}

export function getStandardRecordFileFormats() {
  return [
    RecordFileFormat.KIF,
    RecordFileFormat.KIFU,
    RecordFileFormat.KI2,
    RecordFileFormat.KI2U,
    RecordFileFormat.CSA,
    RecordFileFormat.JKF,
  ];
}

export function detectRecordFileFormatByPath(path: string): RecordFileFormat | undefined {
  const lowerCase = path.toLowerCase();
  for (const ext of Object.values(RecordFileFormat)) {
    if (lowerCase.endsWith(ext)) {
      return ext;
    }
  }
}

function getRecommendedEncodingByFileFormat(format: RecordFileFormat): "UTF8" | "SJIS" {
  switch (format) {
    default:
      return "UTF8";
    case RecordFileFormat.KIF:
    case RecordFileFormat.KI2:
      return "SJIS";
  }
}

export function importRecordFromBuffer(
  data: Uint8Array,
  format: RecordFileFormat,
  option?: { autoDetect?: boolean },
): Record | Error {
  const imported = importRecordWithTextFromBuffer(data, format, option);
  return imported instanceof Error ? imported : imported.record;
}

export function importRecordWithTextFromBuffer(
  data: Uint8Array,
  format: RecordFileFormat,
  option?: { autoDetect?: boolean },
): { record: Record; text: string } | Error {
  if (format === RecordFileFormat.JKF && data.byteLength > MAX_JKF_BYTES)
    return new Error(t.jkfImportLimit);
  const text = decodeText(data, {
    encoding: getRecommendedEncodingByFileFormat(format),
    autoDetect: option?.autoDetect,
  });
  const record = importRecordFromText(text, format);
  return record instanceof Error ? record : { record, text };
}

function importRecordFromText(text: string, format: RecordFileFormat): Record | Error {
  switch (format) {
    case RecordFileFormat.KIF:
    case RecordFileFormat.KIFU:
      return importKIF(text);
    case RecordFileFormat.KI2:
    case RecordFileFormat.KI2U:
      return importKI2(text);
    case RecordFileFormat.CSA:
      return importCSA(text);
    case RecordFileFormat.SFEN:
      return new Error(".sfen file import is not supported");
    case RecordFileFormat.JKF:
      return importJKFSafely(text);
  }
}

type CSAOptions = {
  v3?: boolean;
};

export type ExportOptions = {
  returnCode?: string;
  detectGarbled?: boolean;
  csa?: CSAOptions;
  useUTF8ForKifAndKi2?: boolean;
};

export type ExportResult = {
  data: Uint8Array;
  garbled: boolean;
};

export function exportRecordAsBuffer(
  record: ImmutableRecord,
  format: RecordFileFormat,
  opt: ExportOptions,
): ExportResult {
  const encoding =
    opt.useUTF8ForKifAndKi2 && (format === RecordFileFormat.KIF || format === RecordFileFormat.KI2)
      ? "UTF8"
      : getRecommendedEncodingByFileFormat(format);
  let str: string;
  switch (format) {
    case RecordFileFormat.KIF:
    case RecordFileFormat.KIFU:
      str = exportKIF(record, opt);
      break;
    case RecordFileFormat.KI2:
    case RecordFileFormat.KI2U:
      str = exportKI2(record, opt);
      break;
    case RecordFileFormat.CSA:
      str = exportCSA(record, {
        ...opt,
        v3: opt.csa?.v3 ? { milliseconds: true } : undefined,
      });
      break;
    case RecordFileFormat.SFEN:
      throw new Error(".sfen file export is not supported");
    case RecordFileFormat.JKF:
      str = exportJKFString(record);
  }
  const data = encodeText(str, encoding);
  let garbled = false;
  if (encoding === "SJIS" && opt.detectGarbled) {
    const restored = decodeText(data, { encoding: "SJIS" });
    if (restored !== str) {
      garbled = true;
    }
  }
  return { data, garbled };
}

export interface KifuSearchResult {
  id: number;
  file_path: string;
  mtime: number;
  size: number;
  black_name?: string;
  white_name?: string;
  start_date?: string;
  event?: string;
  strategy?: SearchableStrategy;
  strategy_raw?: string;
  strategy_source?: StrategySource;
  // null/undefined: outcome not indexed yet.
  outcome?: KifuOutcome | null;
  indexed_at: number;
  matched_ply?: number;
  matched_sfen?: string;
  // null/undefined: not indexed yet; empty string: no continuation.
  next_move?: string | null;
  matched_is_variation?: boolean;
}

export interface KifuPreviewRequest {
  path: string;
  matchedPly?: number;
  matchedSfen?: string;
  targets?: KifuPreviewTarget[];
  targetIndex?: number;
}

export interface KifuPreviewTarget {
  path: string;
  matchedPly?: number;
  matchedSfen?: string;
}

export interface KifuListEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}
