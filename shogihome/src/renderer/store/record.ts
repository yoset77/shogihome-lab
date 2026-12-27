import { parseComment } from "@/common/record/comment";
import { SearchInfoSenderType } from "@/common/record/types";
import type { RecordCustomData, SearchInfo } from "@/common/record/types";

export type { RecordCustomData, SearchInfo };
export { SearchInfoSenderType };

import { getDateString, getDateTimeString } from "@/common/helpers/datetime";
import { TimeLimitSettings } from "@/common/settings/game";
import {
  detectRecordFormat,
  DoMoveOption,
  exportKIF,
  ImmutablePosition,
  ImmutableRecord,
  importCSA,
  importKI2,
  importKIF,
  InitialPositionType,
  initialPositionTypeToSFEN,
  Move,
  parseCSAMove,
  parsePV,
  Position,
  Record,
  RecordFormatType,
  RecordMetadataKey,
  SpecialMove,
  SpecialMoveType,
  Color,
  ImmutableNode,
} from "tsshogi";
import { applyComment, buildSearchComment } from "@/common/record/search_comment";
import { CommentBehavior, SearchCommentFormat } from "@/common/settings/comment";
import { t, localizeError } from "@/common/i18n/index";
import {
  ExportOptions,
  ExportResult,
  detectRecordFileFormatByPath,
  exportRecordAsBuffer,
  importRecordFromBuffer,
} from "@/common/file/record";
import { findKifuPosition } from "@/common/kifu/position";
import api from "@/renderer/ipc/api";
import { LogLevel } from "@/common/log";
import { secondsToMMSS } from "@/common/helpers/time";
import {
  indexRecordNodes,
  recordContent,
  restoreRecord,
  restoreSearchInfo,
  snapshotRecord,
  type RecordSnapshot,
} from "@/common/record/snapshot";
import type { AnalysisNodeResult } from "@/common/analysis/types";
import { getRecordDocumentContent } from "@/renderer/helpers/record";
import { importJKFSafely } from "@/common/file/jkf";
import { ES_TEMP_FILE_PREFIX } from "@/common/uri";

type replaceRecordOption = {
  path?: string;
  markAsSaved?: boolean;
  preserveCustomData?: boolean;
  skipHistory?: boolean;
  skipBackup?: boolean;
};

export type ImportRecordOption = {
  type?: RecordFormatType;
  mode?: "standard" | "mergeIntoRoot" | "mergeIntoCurrent";
  path?: string;
  markAsSaved?: boolean;
};

function restoreCustomData(record: Record): void {
  record.forEach((node) => {
    node.customData = parseComment(node.comment, node.customData as RecordCustomData);
  });
}

function parseFloodgatePVComment(position: ImmutablePosition, line: string): Move[] {
  const begin = line.indexOf(" ", line.indexOf(" ") + 1) + 1;
  const pv: Move[] = [];
  const pos = position.clone();
  for (let i = begin; i < line.length; i += 8) {
    const csa = line.substring(i, i + 7);
    const move = parseCSAMove(pos, csa);
    if (move instanceof Error || !pos.doMove(move, { ignoreValidation: false })) {
      break;
    }
    pv.push(move);
  }
  return pv;
}

function getPVsFromSearchComment(position: ImmutablePosition, comment: string): Move[][] {
  const pvs: Move[][] = [];
  for (const line of comment.split("\n")) {
    let pv: Move[] | undefined;
    // ShogiHome
    if (/^[#*]読み筋=/.test(line)) {
      pv = parsePV(position, line.substring(5));
    }
    // ShogiGUI or 棋神アナリティクス
    else if (/^\*.* 読み筋 /.test(line)) {
      const moveStr = line.substring(line.indexOf(" 読み筋 ") + 5);
      const sign = position.color === Color.BLACK ? "▲" : "△";
      pv = parsePV(position, moveStr.substring(moveStr.indexOf(sign)));
    }
    // K-Shogi or ぴよ将棋
    // "#推奨手[" という表記もあるが、それは 1 つ前の局面で別の手を指した場合の手順なので対象外とする。
    else if (/^#(?:指し手|形勢)\[/.test(line)) {
      const moveStr = line.substring(line.indexOf("]") + 1);
      const sign = position.color === Color.BLACK ? "▲" : "△";
      pv = parsePV(position, moveStr.substring(moveStr.indexOf(sign)));
    }
    // Floodgate
    else if (/^\* -?[0-9]+ /.test(line)) {
      pv = parseFloodgatePVComment(position, line);
    }
    if (pv?.length) {
      pvs.push(pv);
    }
  }
  return pvs;
}

function formatTimeLimitCSAV3(settings: TimeLimitSettings): string {
  return settings.timeSeconds + "+" + settings.byoyomi + "+" + settings.increment;
}

function formatTimeLimitCSAV2(settings: TimeLimitSettings): string {
  return secondsToMMSS(settings.timeSeconds) + "+" + String(settings.byoyomi).padStart(2, "0");
}

type GameStartMetadata = {
  gameTitle?: string;
  blackName?: string;
  whiteName?: string;
  blackTimeLimit: TimeLimitSettings;
  whiteTimeLimit: TimeLimitSettings;
};

type AppendMoveParams = {
  move: Move | SpecialMove | SpecialMoveType;
  moveOption?: DoMoveOption;
  elapsedMs?: number;
};

type BackupOptions = {
  returnCode?: string;
};

export type ChangePositionHandler = () => void;
export type UpdateTreeHandler = () => void;
export type UpdateCommentHandler = () => void;
export type UpdateBookmarkHandler = () => void;
export type UpdateCustomDataHandler = () => void;
export type BackupHandler = () => BackupOptions | null | void;

export class RecordManager {
  private gameBinding?: { token: string; record: Record; content: string };
  private analysisBinding?: {
    token: string;
    record: Record;
    content: string;
    nodes: Map<string, ImmutableNode>;
  };
  private _recordFilePath?: string;
  private _serverKifuPath?: string;
  private _unsaved = false;
  private _sourceURL?: string;
  private _positionCounts = new Map<string, number>();
  private changePositionHandler: ChangePositionHandler | null = null;
  private updateTreeHandler: UpdateTreeHandler | null = null;
  private updateCommentHandler: UpdateCommentHandler | null = null;
  private updateBookmarkHandler: UpdateBookmarkHandler | null = null;
  private updateCustomDataHandler: UpdateCustomDataHandler | null = null;
  private backupHandler: BackupHandler | null = null;

  constructor(private _record: Record = new Record()) {
    this.resetPositionCounts();
    this.bindRecordHandlers();
    // Restore comment-backed search data for records loaded at startup.
    restoreCustomData(this._record);
  }

  get record(): ImmutableRecord {
    return this._record;
  }

  get analysisLocked(): boolean {
    return !!this.analysisBinding || !!this.gameBinding;
  }

  beginGame(token: string): RecordSnapshot {
    if (this.analysisLocked) throw new Error(t.analysisJobCapacity);
    const source = snapshotRecord(this.record);
    this.gameBinding = { token, record: this._record, content: recordContent(source) };
    return source;
  }
  endGame(token: string): void {
    if (this.gameBinding?.token === token) this.gameBinding = undefined;
  }
  applyGameSnapshot(token: string, source: RecordSnapshot): boolean {
    const binding = this.gameBinding;
    if (
      !binding ||
      binding.token !== token ||
      binding.record !== this._record ||
      binding.content !== recordContent(snapshotRecord(this.record))
    )
      return false;
    const restored = restoreRecord(source).record;
    this.unbindRecordHandlers();
    this._record = restored;
    this.updateRecordPath();
    this._sourceURL = undefined;
    this._unsaved = true;
    this.resetPositionCounts();
    this.bindRecordHandlers();
    binding.record = this._record;
    binding.content = recordContent(snapshotRecord(this.record));
    this.onChangePosition();
    this.onUpdateTree();
    this.onUpdateCustomData();
    return true;
  }

  beginAnalysis(token: string): RecordSnapshot {
    if (this.analysisLocked) throw new Error(t.analysisJobCapacity);
    const source = snapshotRecord(this.record);
    this.analysisBinding = {
      token,
      record: this._record,
      content: recordContent(source),
      nodes: indexRecordNodes(this.record),
    };
    return source;
  }

  endAnalysis(token: string): void {
    if (this.analysisBinding?.token === token) this.analysisBinding = undefined;
  }

  switchBatchAnalysis(token: string, source: RecordSnapshot, path: string): void {
    const binding = this.analysisBinding;
    if (
      !binding ||
      binding.token !== token ||
      binding.record !== this._record ||
      binding.content !== recordContent(snapshotRecord(this.record))
    )
      throw new Error(t.analysisJobInvalid);
    const record = restoreRecord(source).record;
    this.endAnalysis(token);
    this.replaceRecord(record, {
      path: "server://" + path,
      markAsSaved: true,
      preserveCustomData: true,
      skipHistory: true,
      skipBackup: true,
    });
    this.beginAnalysis(token);
  }

  applyAnalysisResults(token: string, updates: AnalysisNodeResult[]): boolean {
    const binding = this.analysisBinding;
    if (
      !binding ||
      binding.token !== token ||
      binding.record !== this._record ||
      binding.content !== recordContent(snapshotRecord(this.record))
    )
      return false;
    if (updates.some((update) => !binding.nodes.has(update.id))) return false;
    if (!updates.length) return true;
    const prepared = updates.map((update) => ({
      ...update,
      info: update.researchInfo && restoreSearchInfo(update.researchInfo),
    }));
    for (const update of prepared) {
      const node = binding.nodes.get(update.id)! as Record["current"];
      node.comment = update.comment;
      if (update.info)
        node.customData = {
          ...((node.customData as RecordCustomData) ?? {}),
          researchInfo: update.info,
        };
    }
    this._unsaved = true;
    binding.content = recordContent(snapshotRecord(this.record));
    this.onUpdateComment();
    this.onUpdateCustomData();
    return true;
  }

  async openAnalysisSnapshot(
    source: RecordSnapshot,
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    await this.openSnapshot(source, isCurrent);
  }
  async openSnapshot(source: RecordSnapshot, isCurrent: () => boolean = () => true): Promise<void> {
    if (this.analysisLocked) throw new Error(t.analysisJobInvalid);
    const record = this._record;
    const content = recordContent(snapshotRecord(record));
    await this.saveBackup();
    if (!isCurrent()) return;
    if (record !== this._record || content !== recordContent(snapshotRecord(this.record)))
      throw new Error(t.analysisJobInvalid);
    this.replaceRecord(restoreRecord(source).record, { preserveCustomData: true });
  }

  get recordFilePath(): string | undefined {
    return this._recordFilePath;
  }

  get serverKifuPath(): string | undefined {
    return this._serverKifuPath;
  }

  followServerKifuRename(oldPath: string, newPath: string): void {
    if (this._serverKifuPath === oldPath) {
      this._serverKifuPath = newPath;
    }
  }

  handleServerKifuDeleted(path: string): void {
    if (this._serverKifuPath === path) {
      this._serverKifuPath = undefined;
      this._unsaved = true;
    }
  }

  get unsaved(): boolean {
    return this._unsaved;
  }

  get sourceURL(): string | undefined {
    return this._sourceURL;
  }

  get positionCounts(): ReadonlyMap<string, number> {
    return this._positionCounts;
  }

  private updateRecordPath(path?: string, skipHistory = false): void {
    const serverKifuPath = path?.startsWith("server://") ? path.substring(9) : undefined;
    const recordFilePath = serverKifuPath === undefined ? path : undefined;
    const changed =
      recordFilePath !== this._recordFilePath || serverKifuPath !== this._serverKifuPath;
    this._recordFilePath = recordFilePath;
    this._serverKifuPath = serverKifuPath;
    if (changed && path && !skipHistory) {
      if (path.startsWith(ES_TEMP_FILE_PREFIX)) {
        this.saveBackupOnBackground(true);
      } else {
        api.addRecordFileHistory(path);
      }
    }
  }

  async saveBackup(): Promise<void> {
    if (this.unsaved) await this.writeRecordBackup();
  }

  private async writeRecordBackup(): Promise<void> {
    const opts = this.onBackup();
    const kif = exportKIF(this.record, opts || {});
    await api.saveRecordFileBackup(kif);
  }

  private saveBackupOnBackground(includeSaved = false): void {
    const backup = includeSaved ? this.writeRecordBackup() : this.saveBackup();
    backup.catch((e) => {
      api.log(LogLevel.ERROR, `RecordManager#saveBackupOnBackground: failed to save backup: ${e}`);
    });
  }

  private clearRecord(position?: ImmutablePosition): void {
    if (this.analysisLocked) throw new Error(t.analysisJobInvalid);
    this.saveBackupOnBackground();
    this._record.clear(position);
    this._unsaved = false;
    this.updateRecordPath();
    this._sourceURL = undefined;
    this.onChangePosition();
    this.onUpdateTree();
  }

  private replaceRecord(record: Record, option?: replaceRecordOption): void {
    if (this.analysisLocked) throw new Error(t.analysisJobInvalid);
    if (!option?.skipBackup) this.saveBackupOnBackground();
    this._record = record;
    this.resetPositionCounts();
    this.bindRecordHandlers();
    this.updateRecordPath(option?.path, option?.skipHistory);
    this._unsaved = !option?.markAsSaved;
    this._sourceURL = undefined;
    if (!option?.preserveCustomData) restoreCustomData(this._record);
    this.onChangePosition();
    this.onUpdateTree();
  }

  reset(): void {
    this.clearRecord();
  }

  resetByInitialPositionType(startPosition: InitialPositionType): void {
    this.resetBySFEN(initialPositionTypeToSFEN(startPosition));
  }

  resetBySFEN(sfen: string): boolean {
    const position = new Position();
    if (!position.resetBySFEN(sfen)) {
      return false;
    }
    this.clearRecord(position);
    return true;
  }

  resetByPosition(position: ImmutablePosition): void {
    this.clearRecord(position);
    this._unsaved = true;
  }

  resetByUSEN(usen: string, branch?: number, ply?: number): Error | undefined {
    const record = Record.newByUSEN(usen, branch, ply);
    if (record instanceof Error) {
      return record;
    }
    this.replaceRecord(record, { markAsSaved: true });
  }

  parseRecordData(data: string, type?: RecordFormatType): Record | Error {
    let recordOrError: Record | Error;
    switch (type || detectRecordFormat(data)) {
      case RecordFormatType.SFEN: {
        const position = Position.newBySFEN(data);
        recordOrError = position ? new Record(position) : new Error(t.failedToParseSFEN);
        break;
      }
      case RecordFormatType.USI:
        recordOrError = Record.newByUSI(data);
        break;
      case RecordFormatType.KIF:
        recordOrError = importKIF(data);
        break;
      case RecordFormatType.KI2:
        recordOrError = importKI2(data);
        break;
      case RecordFormatType.CSA:
        recordOrError = importCSA(data);
        break;
      case RecordFormatType.JKF:
        recordOrError = importJKFSafely(data);
        break;
      case RecordFormatType.USEN:
        recordOrError = Record.newByUSEN(data);
        break;
      default:
        recordOrError = new Error(t.failedToDetectRecordFormat);
        break;
    }
    if (recordOrError instanceof Error) {
      return localizeError(recordOrError);
    }
    return recordOrError;
  }

  importRecord(data: string, option?: ImportRecordOption): Error | undefined {
    const recordOrError = this.parseRecordData(data, option?.type);
    if (recordOrError instanceof Error) {
      return recordOrError;
    }
    switch (option?.mode || "standard") {
      case "standard":
        this.replaceRecord(recordOrError, option);
        break;
      case "mergeIntoRoot":
        return this.mergeRecord(recordOrError);
      case "mergeIntoCurrent":
        return this.mergeRecordIntoCurrent(recordOrError);
    }
  }

  restoreHistoryBackup(kif: string): Error | undefined {
    let record = this.parseRecordData(kif, RecordFormatType.KIF);
    // Older local-file backups could contain source text instead of KIF.
    if (
      (record instanceof Error || record.length === 0) &&
      !/^手数-+指手-+消費時間-+\r?$/m.test(kif)
    ) {
      const format = detectRecordFormat(kif);
      if (
        format === RecordFormatType.CSA ||
        format === RecordFormatType.JKF ||
        format === RecordFormatType.KI2
      ) {
        record = this.parseRecordData(kif, format);
      }
    }
    if (record instanceof Error) return record;
    this.replaceRecord(record, { markAsSaved: true });
  }

  importRecordFromBuffer(
    data: Uint8Array,
    path: string,
    option?: { autoDetect?: boolean },
  ): Error | undefined {
    const format = detectRecordFileFormatByPath(path);
    if (!format) {
      return new Error(`${t.unknownFileExtension}: ${path}`);
    }
    const recordOrError = importRecordFromBuffer(data, format, option);
    if (recordOrError instanceof Error) {
      return localizeError(recordOrError);
    }
    this.replaceRecord(recordOrError, { path, markAsSaved: true });
    return;
  }

  async openSavedRecord(
    data: Uint8Array,
    path: string,
    option: { autoDetect: boolean },
    isCurrent: () => boolean,
  ): Promise<void> {
    if (this.analysisLocked) throw new Error(t.analysisJobInvalid);
    const format = detectRecordFileFormatByPath(path);
    if (!format) throw new Error(`${t.unknownFileExtension}: ${path}`);
    const imported = importRecordFromBuffer(data, format, option);
    if (imported instanceof Error) throw localizeError(imported);
    const current = this._record;
    const content = getRecordDocumentContent(current);
    await this.saveBackup();
    if (!isCurrent()) return;
    if (current !== this._record || content !== getRecordDocumentContent(this.record))
      throw new Error(t.analysisJobInvalid);
    this.replaceRecord(imported, { path, markAsSaved: true, skipBackup: true });
  }

  async importRecordFromRemoteURL(url?: string): Promise<void> {
    const replaceMode = !!url;
    url = url || this._sourceURL;
    if (!url) {
      api.log(LogLevel.ERROR, "RecordManager#importRecordFromRemoteURL: source URL is not set");
      return;
    }
    const data = await api.loadRemoteTextFile(url);
    const recordOrError = this.parseRecordData(data);
    if (recordOrError instanceof Error) {
      throw recordOrError;
    }
    if (replaceMode) {
      this.replaceRecord(recordOrError);
      this._sourceURL = url;
      return;
    }
    const error = this.mergeRecord(recordOrError);
    if (error) {
      throw error;
    }
  }

  exportRecordAsBuffer(path: string, opt: ExportOptions): ExportResult | Error {
    const format = detectRecordFileFormatByPath(path);
    if (!format) {
      return new Error(`${t.unknownFileExtension}: ${path}`);
    }
    return exportRecordAsBuffer(this._record, format, opt);
  }

  markAsSaved(path: string, skipHistory = false): void {
    this._unsaved = false;
    const localDownload = !path.startsWith("server://");
    this.updateRecordPath(path, skipHistory || localDownload);
    // A download name cannot be reopened by the browser.
    if (localDownload && !skipHistory) this.saveBackupOnBackground(true);
  }

  goForward(): void {
    if (this.gameBinding) return;
    this._record.goForward();
  }

  goBack(): void {
    if (this.gameBinding) return;
    this._record.goBack();
  }

  changePly(ply: number): void {
    if (this.gameBinding) return;
    this._record.goto(ply);
  }

  changePlyBySFEN(ply: number, sfen: string): boolean {
    if (this.gameBinding) return false;
    const target = findKifuPosition(this._record.first, ply, sfen);
    if (target) {
      return this._record.gotoNode(target);
    }
    return false;
  }

  changeBranch(index: number): boolean {
    if (this.gameBinding) return false;
    return this._record.switchBranchByIndex(index);
  }

  changeNode(node: ImmutableNode): boolean {
    if (this.gameBinding) return false;
    return this._record.gotoNode(node);
  }

  swapWithNextBranch(): boolean {
    if (this.analysisLocked) return false;
    if (this._record.swapWithNextBranch()) {
      this._unsaved = true;
      return true;
    }
    return false;
  }

  swapWithPreviousBranch(): boolean {
    if (this.analysisLocked) return false;
    if (this._record.swapWithPreviousBranch()) {
      this._unsaved = true;
      return true;
    }
    return false;
  }

  resetAllBranchSelection() {
    if (this.gameBinding) return;
    this._record.resetAllBranchSelection();
  }

  removeCurrentMove(): boolean {
    if (this.analysisLocked) return false;
    if (this._record.removeCurrentMove()) {
      this._unsaved = true;
      this.onUpdateTree();
      return true;
    }
    return false;
  }

  removeNextMove(): boolean {
    if (this.analysisLocked) return false;
    if (this._record.removeNextMove()) {
      this._unsaved = true;
      this.onUpdateTree();
      return true;
    }
    return false;
  }

  jumpToBookmark(bookmark: string): boolean {
    if (this.gameBinding) return false;
    return this._record.jumpToBookmark(bookmark);
  }

  updateComment(comment: string): void {
    if (this.analysisLocked) return;
    this._record.current.comment = comment;
    this._unsaved = true;
    this.onUpdateComment();
  }

  updateBookmark(bookmark: string): void {
    if (this.analysisLocked) return;
    this._record.current.bookmark = bookmark;
    this._unsaved = true;
    this.onUpdateBookmark();
  }

  appendComment(add: string, behavior: CommentBehavior): void {
    if (this.analysisLocked) return;
    if (!add) {
      return;
    }
    this._record.current.comment = applyComment(this._record.current.comment, add, behavior);
    this._unsaved = true;
    this.onUpdateComment();
  }

  appendSearchComment(
    type: SearchInfoSenderType,
    format: SearchCommentFormat,
    searchInfo: SearchInfo,
    behavior: CommentBehavior,
    options?: {
      header?: string;
      engineName?: string;
    },
  ): void {
    if (this.analysisLocked) return;
    const comment = buildSearchComment(this.record.position, type, format, searchInfo, options);
    this.appendComment(comment, behavior);
    this._unsaved = true;
  }

  get inCommentPVs(): Move[][] {
    return getPVsFromSearchComment(this.record.position, this.record.current.comment);
  }

  setGameStartMetadata(metadata: GameStartMetadata): void {
    if (this.analysisLocked) return;
    if (metadata.gameTitle) {
      this._record.metadata.setStandardMetadata(RecordMetadataKey.TITLE, metadata.gameTitle);
    }
    if (metadata.blackName) {
      this._record.metadata.setStandardMetadata(RecordMetadataKey.BLACK_NAME, metadata.blackName);
    }
    if (metadata.whiteName) {
      this._record.metadata.setStandardMetadata(RecordMetadataKey.WHITE_NAME, metadata.whiteName);
    }
    this._record.metadata.setStandardMetadata(RecordMetadataKey.DATE, getDateString());
    this._record.metadata.setStandardMetadata(
      RecordMetadataKey.START_DATETIME,
      getDateTimeString(),
    );
    const useCSAV3Time = metadata.blackTimeLimit.increment || metadata.whiteTimeLimit.increment;
    const formatTimeLimit = useCSAV3Time ? formatTimeLimitCSAV3 : formatTimeLimitCSAV2;
    const blackTime = formatTimeLimit(metadata.blackTimeLimit);
    const whiteTime = formatTimeLimit(metadata.whiteTimeLimit);
    if (blackTime === whiteTime) {
      this._record.metadata.setStandardMetadata(RecordMetadataKey.TIME_LIMIT, blackTime);
    } else {
      this._record.metadata.setStandardMetadata(RecordMetadataKey.BLACK_TIME_LIMIT, blackTime);
      this._record.metadata.setStandardMetadata(RecordMetadataKey.WHITE_TIME_LIMIT, whiteTime);
    }
    this._unsaved = true;
  }

  setGameEndMetadata(): void {
    if (this.analysisLocked) return;
    this._record.metadata.setStandardMetadata(RecordMetadataKey.END_DATETIME, getDateTimeString());
    this._unsaved = true;
  }

  updateSearchInfo(type: SearchInfoSenderType, searchInfo: SearchInfo & { usi: string }): void {
    if (this.analysisLocked || searchInfo.usi !== this._record.usi) return;
    const data = (this.record.current.customData || {}) as RecordCustomData;
    switch (type) {
      case SearchInfoSenderType.PLAYER:
        data.playerSearchInfo = searchInfo;
        break;
      case SearchInfoSenderType.OPPONENT:
        data.opponentSearchInfo = searchInfo;
        break;
      case SearchInfoSenderType.RESEARCHER:
        if ((searchInfo.depth || 0) >= (data.researchInfo?.depth || 0)) {
          data.researchInfo = searchInfo;
        }
        break;
      case SearchInfoSenderType.RESEARCHER_2:
        if ((searchInfo.depth || 0) >= (data.researchInfo2?.depth || 0)) {
          data.researchInfo2 = searchInfo;
        }
        break;
      case SearchInfoSenderType.RESEARCHER_3:
        if ((searchInfo.depth || 0) >= (data.researchInfo3?.depth || 0)) {
          data.researchInfo3 = searchInfo;
        }
        break;
      case SearchInfoSenderType.RESEARCHER_4:
        if ((searchInfo.depth || 0) >= (data.researchInfo4?.depth || 0)) {
          data.researchInfo4 = searchInfo;
        }
        break;
    }
    this._record.current.customData = data;
    this.onUpdateCustomData();
  }

  appendMove(params: AppendMoveParams): boolean {
    if (this.analysisLocked) return false;
    const ok = this._record.append(params.move, params.moveOption);
    if (!ok) {
      return false;
    }
    if (params.elapsedMs !== undefined) {
      this._record.current.setElapsedMs(params.elapsedMs);
    }
    this._unsaved = true;
    return true;
  }

  appendMovesSilently(moves: Move[], opt?: DoMoveOption): number {
    if (this.analysisLocked) return 0;
    this.unbindRecordHandlers();
    try {
      let n = 0;
      const ply = this._record.current.ply;
      for (const move of moves) {
        if (!this._record.append(move, opt)) {
          break;
        }
        n++;
      }
      this._record.goto(ply);
      this._unsaved = true;
      this.onUpdateTree();
      return n;
    } finally {
      this.bindRecordHandlers();
    }
  }

  mergeRecord(record: ImmutableRecord): Error | undefined {
    if (this.analysisLocked) return new Error(t.analysisJobInvalid);
    if (this._record.initialPosition.sfen !== record.initialPosition.sfen) {
      return new Error(t.failedToMergeRecordWithDifferentInitialPosition);
    }
    this._record.merge(record);
    this._unsaved = true;
    restoreCustomData(this._record);
    this.onUpdateTree();
  }

  mergeRecordIntoCurrent(record: ImmutableRecord): Error | undefined {
    if (this.analysisLocked) return new Error(t.analysisJobInvalid);
    if (this._record.position.color !== record.initialPosition.color) {
      return new Error(t.failedToMergeRecordWithDifferentTurn);
    }
    const { successCount, skipCount } = this._record.mergeIntoCurrentPosition(record);
    this._unsaved = true;
    restoreCustomData(this._record);
    this.onUpdateTree();
    if (skipCount > 0) {
      return new Error(t.skippedMovesInMerge(skipCount, successCount + skipCount));
    }
  }

  updateStandardMetadata(update: { key: RecordMetadataKey; value: string }): void {
    if (this.analysisLocked) return;
    this._record.metadata.setStandardMetadata(update.key, update.value);
    this._unsaved = true;
  }

  on(event: "changePosition", handler: () => void): this;
  on(event: "updateTree", handler: () => void): this;
  on(event: "updateComment", handler: () => void): this;
  on(event: "updateCustomData", handler: () => void): this;
  on(event: "updateBookmark", handler: () => void): this;
  on(event: "backup", handler: BackupHandler): this;
  on(event: string, handler: unknown): this {
    switch (event) {
      case "changePosition":
        this.changePositionHandler = handler as () => void;
        break;
      case "updateTree":
        this.updateTreeHandler = handler as () => void;
        break;
      case "updateComment":
        this.updateCommentHandler = handler as () => void;
        break;
      case "updateBookmark":
        this.updateBookmarkHandler = handler as () => void;
        break;
      case "updateCustomData":
        this.updateCustomDataHandler = handler as () => void;
        break;
      case "backup":
        this.backupHandler = handler as BackupHandler;
        break;
    }
    return this;
  }

  private onChangePosition() {
    if (this.changePositionHandler) {
      this.changePositionHandler();
    }
  }

  private onUpdateTree() {
    if (this.updateTreeHandler) {
      this.updateTreeHandler();
    }
  }

  private onUpdateComment() {
    if (this.updateCommentHandler) {
      this.updateCommentHandler();
    }
  }

  private onUpdateBookmark() {
    if (this.updateBookmarkHandler) {
      this.updateBookmarkHandler();
    }
  }

  private onUpdateCustomData() {
    if (this.updateCustomDataHandler) {
      this.updateCustomDataHandler();
    }
  }

  private onBackup(): BackupOptions | null | void {
    return this.backupHandler ? this.backupHandler() : null;
  }

  private resetPositionCounts(): void {
    this._positionCounts.clear();
    this._record.forEach((node) => {
      this.addPositionCount(node);
    });
  }

  private isPositionCountTarget(node: ImmutableNode): boolean {
    return node.ply === 0 || node.move instanceof Move;
  }

  private addPositionCount(node: ImmutableNode) {
    if (!this.isPositionCountTarget(node)) {
      return;
    }
    const old = this._positionCounts.get(node.sfen) || 0;
    this._positionCounts.set(node.sfen, old + 1);
  }

  private reducePositionCount(node: ImmutableNode) {
    if (!this.isPositionCountTarget(node)) {
      return;
    }
    const old = this._positionCounts.get(node.sfen) || 0;
    if (old > 1) {
      this._positionCounts.set(node.sfen, old - 1);
    } else {
      this._positionCounts.delete(node.sfen);
    }
  }

  private bindRecordHandlers(): void {
    this._record.on("changePosition", this.onChangePosition.bind(this));
    this._record.on("clear", this.resetPositionCounts.bind(this));
    this._record.on("addNode", (node) => {
      this.addPositionCount(node);
    });
    this._record.on("removeNode", (node) => {
      this.reducePositionCount(node);
    });
  }

  private unbindRecordHandlers(): void {
    this._record.on("changePosition", () => {
      /* noop */
    });
  }
}
