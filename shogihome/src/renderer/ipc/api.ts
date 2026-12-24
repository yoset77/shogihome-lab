import { GameSettings, normalizeGameSettings } from "@/common/settings/game";
import { AppSettings } from "@/common/settings/app";
import { webAPI } from "./web.js";
import { normalizeResearchSettings, ResearchSettings } from "@/common/settings/research";
import { AnalysisSettings, normalizeAnalysisSettings } from "@/common/settings/analysis";
import { LogLevel } from "@/common/log";
import { Rect } from "@/common/assets/geometry";
import { MateSearchSettings, normalizeMateSearchSettings } from "@/common/settings/mate";
import type {
  KifuSearchQuery,
  SfenExportJobStatus,
  SfenExportRequest,
} from "@/common/file/sfen_export";
import { RecordFileHistory } from "@/common/file/history";
import type { KifuPrecedents, KifuSearchStatistics } from "@/common/file/kifu_statistics";
import type {
  ServerDirectoryEntry,
  ServerDirectoryList,
  ServerFileUploadResult,
} from "@/common/file/upload";
import type {
  ServerDirectoryDeleteResult,
  ServerFileDeleteResult,
  ServerFileRenameRequest,
  ServerFileRenameResult,
  ServerManagedFileList,
} from "@/common/file/manage";
import { RecordFileFormat, KifuSearchResult, KifuListEntry } from "@/common/file/record";
import type { Bridge, PickedRecordFile } from "./bridge.js";
import {
  type BookFilterCapabilities,
  BookFormat,
  BookImportSummary,
  BookLoadingMode,
  BookLoadingOptions,
  BookMove,
  BookMoveUpdate,
} from "@/common/book";
import { BookImportSettings } from "@/common/settings/book";

type AppInfo = {
  appVersion?: string;
};

export interface API {
  // Settings
  loadAppSettings(): Promise<AppSettings>;
  saveAppSettings(settings: AppSettings): Promise<void>;
  loadResearchSettings(): Promise<ResearchSettings>;
  saveResearchSettings(settings: ResearchSettings): Promise<void>;
  loadAnalysisSettings(): Promise<AnalysisSettings>;
  saveAnalysisSettings(settings: AnalysisSettings): Promise<void>;
  loadGameSettings(): Promise<GameSettings>;
  saveGameSettings(settings: GameSettings): Promise<void>;
  loadMateSearchSettings(): Promise<MateSearchSettings>;
  saveMateSearchSettings(settings: MateSearchSettings): Promise<void>;
  loadBookImportSettings(): Promise<BookImportSettings>;
  saveBookImportSettings(settings: BookImportSettings): Promise<void>;

  // Record File
  showOpenRecordDialog(formats: RecordFileFormat[]): Promise<PickedRecordFile | undefined>;
  readLocalRecordFile(file: File): Promise<PickedRecordFile>;
  showSaveRecordDialog(defaultPath: string): Promise<string>;
  openRecord(path: string): Promise<Uint8Array>;
  saveRecord(path: string, data: Uint8Array): Promise<void>;
  loadRecordFileHistory(): Promise<RecordFileHistory>;
  addRecordFileHistory(path: string): void;
  clearRecordFileHistory(): Promise<void>;
  saveRecordFileBackup(kif: string): Promise<void>;
  loadRecordFileBackup(name: string): Promise<string>;
  loadRemoteTextFile(url: string): Promise<string>;
  loadSFENFile(path: string): Promise<string[]>;

  // Book
  showOpenBookDialog(): Promise<string>;
  showSaveBookDialog(defaultPath: string): Promise<string>;
  openBook(path: string, options: BookLoadingOptions): Promise<BookLoadingMode>;
  openBookAsNewSession(path: string, options: BookLoadingOptions): Promise<string>;
  getBookFilterCapabilities(path: string): Promise<BookFilterCapabilities>;
  saveBook(path: string, sessionId?: string, overwriteCurrent?: boolean): Promise<boolean>;
  closeBook(sessionId: string | undefined): Promise<void>;
  clearBook(sessionId?: string, format?: BookFormat): Promise<void>;
  resetBook(sessionId?: string, format?: BookFormat): Promise<void>;
  searchBookMoves(sfen: string, sessionId?: string): Promise<BookMove[]>;
  searchBookMovesBatch(
    sfens: string[],
    sessionId?: string,
  ): Promise<{ sfen: string; moves: BookMove[] }[]>;
  updateBookMove(sfen: string, move: BookMove, sessionId?: string): Promise<void>;
  updateBookMoves(updates: readonly BookMoveUpdate[], sessionId?: string): Promise<void>;
  removeBookMove(sfen: string, usi: string, sessionId?: string): Promise<void>;
  updateBookMoveOrder(sfen: string, usi: string, order: number, sessionId?: string): Promise<void>;
  importBookMoves(settings: BookImportSettings, sessionId?: string): Promise<BookImportSummary>;

  // Images
  exportCaptureAsPNG(rect: Rect): Promise<void>;
  exportCaptureAsJPEG(rect: Rect): Promise<void>;

  // Log
  log(level: LogLevel, message: string): void;

  // MISC
  openWebBrowser(url: string): void;

  // Server Kifu (LAN only)
  isServerKifuEnabled(): Promise<boolean>;
  listServerKifu(dir?: string, reload?: boolean): Promise<KifuListEntry[]>;
  listServerDirectories(dir?: string): Promise<ServerDirectoryList>;
  createServerDirectory(parent: string, name: string): Promise<ServerDirectoryEntry>;
  uploadServerFile(path: string, file: File, overwrite?: boolean): Promise<ServerFileUploadResult>;
  listServerManagedFiles(directory?: string): Promise<ServerManagedFileList>;
  renameServerManagedFile(request: ServerFileRenameRequest): Promise<ServerFileRenameResult>;
  deleteServerManagedFile(path: string, version: string): Promise<ServerFileDeleteResult>;
  deleteServerManagedDirectory(path: string): Promise<ServerDirectoryDeleteResult>;
  searchServerKifu(params: {
    sfen?: string;
    keyword?: string;
    player1?: string;
    player2?: string;
    isStrictTurn?: boolean;
    startDate?: string;
    strategy?: string;
    limit?: number;
    offset?: number;
  }): Promise<KifuSearchResult[]>;
  countServerKifu(params: KifuSearchQuery): Promise<number>;
  getServerKifuStatistics(params: KifuSearchQuery): Promise<KifuSearchStatistics>;
  getServerKifuPrecedents(sfen: string): Promise<KifuPrecedents>;
  startServerKifuSfenExport(params: SfenExportRequest): Promise<SfenExportJobStatus>;
  getServerKifuSfenExport(jobId: string): Promise<SfenExportJobStatus>;
  cancelServerKifuSfenExport(jobId: string): Promise<void>;
  getServerKifuIndexStatus(): Promise<{
    total: number;
    indexed: number;
    isIndexing: boolean;
  }>;
  listServerBook(): Promise<string[]>;
  listServerPosition(): Promise<string[]>;
  saveServerKifu(
    path: string,
    data: Uint8Array,
    overwriteCurrent?: boolean,
  ): Promise<string | undefined>;
}

export const appInfo: AppInfo = {
  appVersion: __APP_VERSION__,
};

export const bridge: Bridge = webAPI;

const api: API = {
  ...bridge,

  // Settings
  async loadAppSettings(): Promise<AppSettings> {
    return JSON.parse(await bridge.loadAppSettings());
  },
  saveAppSettings(settings: AppSettings): Promise<void> {
    return bridge.saveAppSettings(JSON.stringify(settings));
  },
  async loadResearchSettings(): Promise<ResearchSettings> {
    return normalizeResearchSettings(JSON.parse(await bridge.loadResearchSettings()));
  },
  saveResearchSettings(settings: ResearchSettings): Promise<void> {
    return bridge.saveResearchSettings(JSON.stringify(settings));
  },
  async loadAnalysisSettings(): Promise<AnalysisSettings> {
    return normalizeAnalysisSettings(JSON.parse(await bridge.loadAnalysisSettings()));
  },
  saveAnalysisSettings(settings: AnalysisSettings): Promise<void> {
    return bridge.saveAnalysisSettings(JSON.stringify(settings));
  },
  async loadGameSettings(): Promise<GameSettings> {
    return normalizeGameSettings(JSON.parse(await bridge.loadGameSettings()));
  },
  saveGameSettings(settings: GameSettings): Promise<void> {
    return bridge.saveGameSettings(JSON.stringify(settings));
  },
  async loadMateSearchSettings(): Promise<MateSearchSettings> {
    return normalizeMateSearchSettings(JSON.parse(await bridge.loadMateSearchSettings()));
  },
  saveMateSearchSettings(settings: MateSearchSettings): Promise<void> {
    return bridge.saveMateSearchSettings(JSON.stringify(settings));
  },
  async loadRecordFileHistory(): Promise<RecordFileHistory> {
    return JSON.parse(await bridge.loadRecordFileHistory());
  },
  async loadBookImportSettings(): Promise<BookImportSettings> {
    return JSON.parse(await bridge.loadBookImportSettings());
  },
  saveBookImportSettings(settings: BookImportSettings): Promise<void> {
    return bridge.saveBookImportSettings(JSON.stringify(settings));
  },

  // Book
  openBook(path: string, options: BookLoadingOptions): Promise<BookLoadingMode> {
    return bridge.openBook(path, JSON.stringify(options));
  },
  async openBookAsNewSession(path: string, options: BookLoadingOptions): Promise<string> {
    const randomArray = new Uint32Array(1);
    window.crypto.getRandomValues(randomArray);
    const randomToken = randomArray[0].toString(36);
    const sessionId = `ext-book-${Date.now()}-${randomToken}`;
    try {
      await bridge.openBook(path, JSON.stringify(options), sessionId);
      return sessionId;
    } catch (error) {
      await bridge.closeBookSession(sessionId).catch(() => undefined);
      throw error;
    }
  },
  async saveBook(path: string, sessionId?: string, overwriteCurrent = false): Promise<boolean> {
    if (!path.startsWith("server://")) {
      throw new Error("Only server-side books are supported");
    }
    return bridge.saveBook(path, sessionId, overwriteCurrent);
  },
  async closeBook(sessionId: string | undefined): Promise<void> {
    return bridge.closeBookSession(sessionId);
  },
  async clearBook(sessionId?: string, format?: BookFormat): Promise<void> {
    return bridge.clearBook(sessionId, format);
  },
  async resetBook(sessionId?: string, format?: BookFormat): Promise<void> {
    return bridge.clearBook(sessionId, format, true);
  },
  async searchBookMoves(sfen: string, sessionId?: string): Promise<BookMove[]> {
    return JSON.parse(await bridge.searchBookMoves(sfen, sessionId));
  },
  async searchBookMovesBatch(
    sfens: string[],
    sessionId?: string,
  ): Promise<{ sfen: string; moves: BookMove[] }[]> {
    return JSON.parse(await bridge.searchBookMovesBatch(sfens, sessionId));
  },
  updateBookMove(sfen: string, move: BookMove, sessionId?: string): Promise<void> {
    return bridge.updateBookMove(sfen, JSON.stringify(move), sessionId);
  },
  updateBookMoves(updates: readonly BookMoveUpdate[], sessionId?: string): Promise<void> {
    return bridge.updateBookMoves(JSON.stringify({ updates }), sessionId);
  },
  async removeBookMove(sfen: string, usi: string, sessionId?: string): Promise<void> {
    return bridge.removeBookMove(sfen, usi, sessionId);
  },
  async updateBookMoveOrder(
    sfen: string,
    usi: string,
    order: number,
    sessionId?: string,
  ): Promise<void> {
    return bridge.updateBookMoveOrder(sfen, usi, order, sessionId);
  },
  async importBookMoves(
    settings: BookImportSettings,
    sessionId?: string,
  ): Promise<BookImportSummary> {
    return JSON.parse(await bridge.importBookMoves(JSON.stringify(settings), sessionId));
  },

  // Images
  exportCaptureAsPNG(rect: Rect): Promise<void> {
    return bridge.exportCaptureAsPNG(rect.json);
  },
  exportCaptureAsJPEG(rect: Rect): Promise<void> {
    return bridge.exportCaptureAsJPEG(rect.json);
  },

  // Server Kifu (LAN only)
  async isServerKifuEnabled(): Promise<boolean> {
    return await bridge.isServerKifuEnabled();
  },
  async listServerKifu(dir?: string, reload?: boolean): Promise<KifuListEntry[]> {
    return await bridge.listServerKifu(dir, reload);
  },
  listServerDirectories(dir?: string): Promise<ServerDirectoryList> {
    return bridge.listServerDirectories(dir);
  },
  createServerDirectory(parent: string, name: string): Promise<ServerDirectoryEntry> {
    return bridge.createServerDirectory(parent, name);
  },
  uploadServerFile(path: string, file: File, overwrite?: boolean): Promise<ServerFileUploadResult> {
    return bridge.uploadServerFile(path, file, overwrite);
  },
  listServerManagedFiles(directory?: string): Promise<ServerManagedFileList> {
    return bridge.listServerManagedFiles(directory);
  },
  renameServerManagedFile(request: ServerFileRenameRequest): Promise<ServerFileRenameResult> {
    return bridge.renameServerManagedFile(request);
  },
  deleteServerManagedFile(path: string, version: string): Promise<ServerFileDeleteResult> {
    return bridge.deleteServerManagedFile(path, version);
  },
  deleteServerManagedDirectory(path: string): Promise<ServerDirectoryDeleteResult> {
    return bridge.deleteServerManagedDirectory(path);
  },
  async searchServerKifu(
    params: KifuSearchQuery & { limit?: number; offset?: number },
  ): Promise<KifuSearchResult[]> {
    return await bridge.searchServerKifu(params);
  },
  countServerKifu(params: KifuSearchQuery): Promise<number> {
    return bridge.countServerKifu(params);
  },
  getServerKifuStatistics(params: KifuSearchQuery): Promise<KifuSearchStatistics> {
    return bridge.getServerKifuStatistics(params);
  },
  getServerKifuPrecedents(sfen: string): Promise<KifuPrecedents> {
    return bridge.getServerKifuPrecedents(sfen);
  },
  startServerKifuSfenExport(params: SfenExportRequest): Promise<SfenExportJobStatus> {
    return bridge.startServerKifuSfenExport(params);
  },
  getServerKifuSfenExport(jobId: string): Promise<SfenExportJobStatus> {
    return bridge.getServerKifuSfenExport(jobId);
  },
  cancelServerKifuSfenExport(jobId: string): Promise<void> {
    return bridge.cancelServerKifuSfenExport(jobId);
  },
  async getServerKifuIndexStatus(): Promise<{
    total: number;
    indexed: number;
    isIndexing: boolean;
  }> {
    return await bridge.getServerKifuIndexStatus();
  },
  async listServerBook(): Promise<string[]> {
    return await bridge.listServerBook();
  },
  async listServerPosition(): Promise<string[]> {
    return await bridge.listServerPosition();
  },
  saveServerKifu(
    path: string,
    data: Uint8Array,
    overwriteCurrent = false,
  ): Promise<string | undefined> {
    return bridge.saveServerKifu(path, data, overwriteCurrent);
  },
};

export default api;

export function isMobileWebApp(): boolean {
  const urlParams = new URL(window.location.toString()).searchParams;
  return urlParams.has("mobile");
}

export function isIOS(): boolean {
  const isOldiOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const isNewiPadOS = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  return isOldiOS || isNewiPadOS;
}
