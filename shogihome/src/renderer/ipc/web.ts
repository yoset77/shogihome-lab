import { defaultAnalysisSettings } from "@/common/settings/analysis";
import { defaultAppSettings, normalizeAppSettings } from "@/common/settings/app";
import { defaultGameSettings, normalizeGameSettings } from "@/common/settings/game";
import { defaultResearchSettings } from "@/common/settings/research";
import { LogLevel } from "@/common/log";
import type { Bridge, PickedRecordFile } from "@/renderer/ipc/bridge";
import { t } from "@/common/i18n/index";
import { defaultMateSearchSettings } from "@/common/settings/mate";
import type {
  KifuSearchQuery,
  SfenExportJobStatus,
  SfenExportRequest,
} from "@/common/file/sfen_export";
import { defaultBookImportSettings, normalizeBookImportSettings } from "@/common/settings/book";
import { getEmptyHistory, HistoryClass, type RecordFileHistory } from "@/common/file/history";
import { type BookFilterCapabilities, BookLoadingMode } from "@/common/book";
import { issueTempFileURI } from "@/common/uri";
import { normalizePath, trimTrailingPathSeparators } from "@/common/helpers/path";
import {
  detectRecordFileFormatByPath,
  getStandardRecordFileFormats,
  KifuSearchResult,
  KifuListEntry,
} from "@/common/file/record";
import {
  decodeKifuPrecedents,
  decodeKifuSearchStatistics,
  type KifuPrecedents,
  type KifuSearchStatistics,
} from "@/common/file/kifu_statistics";
import {
  BOOK_UPLOAD_EXTENSIONS,
  SERVER_UPLOAD_TIMEOUT_MS,
  type ServerDirectoryEntry,
  type ServerDirectoryList,
  type ServerFileUploadResult,
} from "@/common/file/upload";
import type {
  ServerDirectoryDeleteResult,
  ServerFileDeleteResult,
  ServerFileRenameRequest,
  ServerFileRenameResult,
  ServerManagedFileList,
} from "@/common/file/manage";
import {
  saveWithOverwriteConfirmation,
  sendWithOverwriteConfirmation,
} from "@/renderer/helpers/server_save";
import { generateSessionId } from "@/renderer/helpers/unique";
import { useFileSaveStore } from "@/renderer/store/fileSave";
import { toJpeg, toPng } from "html-to-image";
import dayjs from "dayjs";
import { Rect } from "@/common/assets/geometry";
import {
  assertOkResponse,
  createApiRequestOptions,
  createHonoApiClient,
  parseJsonResponse,
} from "@/renderer/api/client";

const toKifuSearchQuery = (params: KifuSearchQuery) => ({
  sfen: params.sfen,
  keyword: params.keyword,
  player1: params.player1,
  player2: params.player2,
  isStrictTurn: params.isStrictTurn ? "true" : undefined,
  startDate: params.startDate,
  strategy: params.strategy,
  outcome: params.outcome,
});

enum STORAGE_KEY {
  APP_SETTINGS = "appSetting",
  RESEARCH_SETTINGS = "researchSetting",
  ANALYSIS_SETTINGS = "analysisSetting",
  GAME_SETTINGS = "gameSetting",
  MATE_SEARCH_SETTINGS = "mateSearchSetting",
  BOOK_IMPORT_SETTINGS = "bookImportSetting",
}

function hasGameSaveDirectory(json: string | null): boolean {
  try {
    return typeof JSON.parse(json ?? "null")?.autoSaveDirectory === "string";
  } catch {
    return false;
  }
}

function isRemoteRecordURI(uri: string): boolean {
  return uri.startsWith("http://") || uri.startsWith("https://");
}

const webBookSessionId = generateSessionId();
const apiClient = createHonoApiClient({ getBookSessionId: () => webBookSessionId });

const apiOptions = (options: {
  timeoutMs?: number;
  sessionId?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
  keepalive?: boolean;
}) =>
  createApiRequestOptions({
    timeoutMs: options.timeoutMs,
    bookSessionId: options.sessionId,
    headers: options.headers,
    init:
      options.body === undefined && !options.keepalive
        ? undefined
        : {
            ...(options.body === undefined ? {} : { body: options.body }),
            ...(options.keepalive ? { keepalive: true } : {}),
          },
  });

async function exportCapture(
  type: "png" | "jpeg",
  execute: (el: HTMLElement, canvasWidth: number, canvasHeight: number) => Promise<string>,
  rectJson: string,
): Promise<void> {
  const element = document.querySelector(".export-board") as HTMLElement;
  if (!element) {
    throw new Error("Element not found: .export-board");
  }
  const rect = new Rect(rectJson);
  const canvasHeight = rect.targetHeight ?? rect.height;
  const canvasWidth = rect.targetWidth ?? rect.width;
  const dataUrl = await execute(element, canvasWidth, canvasHeight);
  const link = document.createElement("a");
  link.download = `shogi_position_${dayjs().format("YYYYMMDD_HHmmss")}.${type}`;
  link.href = dataUrl;
  link.click();
}

// Web/LAN アプリケーションとして実行した場合に使用します。
export const webAPI: Bridge = {
  // Settings
  async loadAppSettings(): Promise<string> {
    const json = localStorage.getItem(STORAGE_KEY.APP_SETTINGS);
    if (!json) {
      return JSON.stringify(defaultAppSettings());
    }
    return JSON.stringify(normalizeAppSettings(JSON.parse(json)));
  },
  async saveAppSettings(json: string): Promise<void> {
    const settings: Record<string, unknown> = JSON.parse(json);
    delete settings.autoSaveDirectory;
    if (!hasGameSaveDirectory(localStorage.getItem(STORAGE_KEY.GAME_SETTINGS))) {
      const stored = localStorage.getItem(STORAGE_KEY.APP_SETTINGS);
      try {
        const directory: unknown = stored ? JSON.parse(stored)?.autoSaveDirectory : undefined;
        // Keep migration input only until a destination (including empty) is saved in game settings.
        if (directory !== undefined) settings.autoSaveDirectory = directory;
      } catch {
        // Allow replacing malformed persisted settings.
      }
    }
    localStorage.setItem(STORAGE_KEY.APP_SETTINGS, JSON.stringify(settings));
  },
  async loadResearchSettings(): Promise<string> {
    const json = localStorage.getItem(STORAGE_KEY.RESEARCH_SETTINGS);
    if (!json) {
      return JSON.stringify(defaultResearchSettings());
    }
    return JSON.stringify({
      ...defaultResearchSettings(),
      ...JSON.parse(json),
    });
  },
  async saveResearchSettings(json: string): Promise<void> {
    localStorage.setItem(STORAGE_KEY.RESEARCH_SETTINGS, json);
  },
  async loadAnalysisSettings(): Promise<string> {
    const json = localStorage.getItem(STORAGE_KEY.ANALYSIS_SETTINGS);
    if (!json) {
      return JSON.stringify(defaultAnalysisSettings());
    }
    return JSON.stringify({
      ...defaultAnalysisSettings(),
      ...JSON.parse(json),
    });
  },
  async saveAnalysisSettings(json: string): Promise<void> {
    localStorage.setItem(STORAGE_KEY.ANALYSIS_SETTINGS, json);
  },
  async loadGameSettings(): Promise<string> {
    const json = localStorage.getItem(STORAGE_KEY.GAME_SETTINGS);
    const stored = json ? JSON.parse(json) : undefined;
    const legacy = stored && stored.autoSaveDirectory === undefined;
    const settings = {
      ...defaultGameSettings(),
      ...(legacy ? { enableAutoSave: true } : {}),
      ...stored,
    };
    if (stored?.autoSaveDirectory === undefined) {
      const appJson = localStorage.getItem(STORAGE_KEY.APP_SETTINGS);
      const directory: unknown = appJson ? JSON.parse(appJson)?.autoSaveDirectory : undefined;
      // An empty legacy directory meant the server root, not an unset destination.
      settings.autoSaveDirectory =
        typeof directory === "string" || directory === undefined
          ? trimTrailingPathSeparators(directory ?? "") ||
            (legacy && settings.enableAutoSave ? "server://" : "")
          : "";
    }
    return JSON.stringify(normalizeGameSettings(settings));
  },
  async saveGameSettings(json: string): Promise<void> {
    localStorage.setItem(STORAGE_KEY.GAME_SETTINGS, json);
    if (!hasGameSaveDirectory(json)) return;
    try {
      const stored = localStorage.getItem(STORAGE_KEY.APP_SETTINGS);
      const settings = stored ? JSON.parse(stored) : undefined;
      if (settings?.autoSaveDirectory === undefined) return;
      // Retire the migration input only after the new settings are persisted.
      delete settings.autoSaveDirectory;
      localStorage.setItem(STORAGE_KEY.APP_SETTINGS, JSON.stringify(settings));
    } catch {
      // Legacy cleanup must not turn a successful game settings save into a failure.
    }
  },
  async loadMateSearchSettings(): Promise<string> {
    const json = localStorage.getItem(STORAGE_KEY.MATE_SEARCH_SETTINGS);
    if (!json) {
      return JSON.stringify(defaultMateSearchSettings());
    }
    return JSON.stringify({
      ...defaultMateSearchSettings(),
      ...JSON.parse(json),
    });
  },
  async saveMateSearchSettings(json: string): Promise<void> {
    localStorage.setItem(STORAGE_KEY.MATE_SEARCH_SETTINGS, json);
  },
  async loadBookImportSettings(): Promise<string> {
    const json = localStorage.getItem(STORAGE_KEY.BOOK_IMPORT_SETTINGS);
    if (!json) {
      return JSON.stringify(defaultBookImportSettings());
    }
    return JSON.stringify(normalizeBookImportSettings(JSON.parse(json)));
  },
  async saveBookImportSettings(json: string): Promise<void> {
    localStorage.setItem(STORAGE_KEY.BOOK_IMPORT_SETTINGS, json);
  },

  // Record File
  async showOpenRecordDialog(formats: string[]): Promise<PickedRecordFile | undefined> {
    const input = document.createElement("input");
    input.setAttribute("type", "file");
    input.setAttribute("accept", formats.join(","));
    return new Promise((resolve, reject) => {
      input.onchange = () => {
        const file = input.files?.[0];
        if (file) {
          this.readLocalRecordFile(file).then(resolve, reject);
        } else {
          reject(new Error("invalid file"));
        }
      };
      input.oncancel = () => {
        resolve(undefined);
      };
      input.click();
    });
  },
  async readLocalRecordFile(file: File): Promise<PickedRecordFile> {
    if (!detectRecordFileFormatByPath(file.name)) {
      throw new Error(`${t.unknownFileExtension}: ${file.name}`);
    }
    const data = new Uint8Array(await file.arrayBuffer());
    return { path: issueTempFileURI(file.name), data };
  },
  async showSaveRecordDialog(defaultPath: string): Promise<string> {
    const server = defaultPath.startsWith("server://");
    const selection = await useFileSaveStore().show({
      title: server ? t.saveToServer : t.saveAs,
      defaultPath,
      server,
      extensions: getStandardRecordFileFormats(),
    });
    return selection?.type === "save" ? selection.path : "";
  },
  async openRecord(uri: string): Promise<Uint8Array> {
    if (uri.startsWith("server://")) {
      const relPath = uri.substring(9);
      const response = await apiClient.api.kifu.get.$get(
        { query: { path: relPath } },
        { init: { cache: "no-store" } },
      );
      if (!response.ok) {
        throw new Error(await response.text());
      }
      return new Uint8Array(await response.arrayBuffer());
    }
    if (isRemoteRecordURI(uri)) {
      const text = await this.loadRemoteTextFile(uri);
      return new TextEncoder().encode(text);
    }
    return Promise.reject(new Error("invalid URI"));
  },
  async saveRecord(path: string, data: Uint8Array): Promise<void> {
    // パスからファイル名を抽出
    const filename = normalizePath(path).split("/").pop() || "record.kif";

    // 拡張子からMIMEタイプを決定
    let mimeType = "application/octet-stream";
    if (/\.(kif|ki2|csa|sfen)$/i.test(filename)) {
      mimeType = "text/plain";
    } else if (/\.jkf$/i.test(filename)) {
      mimeType = "application/json";
    }

    // <a> タグによるダウンロード
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const blob = new Blob([data as any], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  },
  async loadRecordFileHistory(): Promise<string> {
    try {
      const response = await apiClient.api.history.$get();
      if (response.ok) {
        const history: RecordFileHistory = await response.json();
        // Older versions stored download names that the browser cannot reopen.
        history.entries = history.entries.filter(
          (entry) =>
            entry.class !== HistoryClass.USER ||
            (typeof entry.userFilePath === "string" &&
              (entry.userFilePath.startsWith("server://") ||
                isRemoteRecordURI(entry.userFilePath))),
        );
        return JSON.stringify(history);
      }
    } catch {
      // Ignore errors silently as backup is an auxiliary feature
    }
    return JSON.stringify(getEmptyHistory());
  },
  addRecordFileHistory(path: string): void {
    apiClient.api.history.add
      .$post(
        undefined,
        apiOptions({
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path }),
        }),
      )
      .catch(() => {
        // Ignore errors silently
      });
  },
  async clearRecordFileHistory(): Promise<void> {
    try {
      await apiClient.api.history.clear.$post();
    } catch {
      // Ignore errors
    }
  },
  async saveRecordFileBackup(kif: string): Promise<void> {
    try {
      await apiClient.api.history.backup.$post(
        undefined,
        apiOptions({ headers: { "Content-Type": "text/plain" }, body: kif }),
      );
    } catch {
      // Ignore errors silently
    }
  },
  async loadRecordFileBackup(): Promise<string> {
    throw new Error(t.thisFeatureNotAvailableOnWebApp);
  },
  async loadRemoteTextFile(url: string): Promise<string> {
    const response = await apiClient.api["fetch-remote"].$get({ query: { url } });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Failed to fetch remote text: ${response.status} ${text}`);
    }
    return await response.text();
  },
  async loadSFENFile(path: string): Promise<string[]> {
    if (!path.startsWith("server://")) {
      throw new Error("Only server-side SFEN files are supported");
    }
    const relPath = path.substring(9);
    const response = await apiClient.api.sfen.load.$get({ query: { path: relPath } });
    if (!response.ok) {
      throw new Error(await response.text());
    }
    const json = await response.json();
    return json.lines;
  },

  // Book
  async showOpenBookDialog(): Promise<string> {
    const json = await parseJsonResponse<{ enabled: boolean }>(
      await apiClient.api.kifu.enabled.$get(),
    );
    if (!json.enabled) {
      throw new Error(t.thisFeatureNotAvailableOnWebApp);
    }
    // Return a dummy path to trigger the server-side openBook.
    // The actual path will be selected from the kifu list in the UI.
    return "server://";
  },
  async showSaveBookDialog(defaultPath: string): Promise<string> {
    const json = await parseJsonResponse<{ enabled: boolean }>(
      await apiClient.api.kifu.enabled.$get(),
    );
    if (!json.enabled) {
      throw new Error(t.thisFeatureNotAvailableOnWebApp);
    }
    const extension = BOOK_UPLOAD_EXTENSIONS.find((ext) => defaultPath.toLowerCase().endsWith(ext));
    if (!extension) throw new Error(t.serverInvalidDestination);
    const selection = await useFileSaveStore().show({
      title: t.saveToServer,
      defaultPath,
      server: true,
      extensions: [extension],
    });
    return selection?.type === "save" ? selection.path : "";
  },
  async openBook(path: string, options: string, sessionId?: string): Promise<BookLoadingMode> {
    if (!path.startsWith("server://")) {
      throw new Error("Only server-side books are supported");
    }
    const relPath = path.substring(9);
    const response = await apiClient.api.book.open.$post(
      { query: { path: relPath } },
      apiOptions({
        timeoutMs: 60000,
        sessionId,
        headers: { "Content-Type": "application/json" },
        body: options,
      }),
    );
    if (!response.ok) {
      throw new Error(await response.text());
    }
    const json = await response.json();
    return json.mode;
  },
  async getBookFilterCapabilities(path: string): Promise<BookFilterCapabilities> {
    if (!path.startsWith("server://")) {
      throw new Error("Only server-side books are supported");
    }
    return await parseJsonResponse(
      await apiClient.api.book["filter-capabilities"].$get({ query: { path: path.substring(9) } }),
    );
  },
  async saveBook(path: string, sessionId?: string, overwriteCurrent = false): Promise<boolean> {
    if (!path.startsWith("server://")) {
      throw new Error("Only server-side books are supported");
    }
    const relPath = path.substring(9);
    // Large on-the-fly book saves rewrite the whole file plus a re-index,
    // which can take as long as a large file upload. Share the upload timeout
    // so the client does not abort before the server finishes.
    const send = (overwrite: boolean) =>
      apiClient.api.book.save.$post(
        { query: { path: relPath, overwrite: String(overwrite) } },
        apiOptions({ timeoutMs: SERVER_UPLOAD_TIMEOUT_MS, sessionId }),
      );
    return saveWithOverwriteConfirmation(send, relPath, overwriteCurrent);
  },
  async closeBookSession(sessionId: string | undefined): Promise<void> {
    const response = await apiClient.api.book.close.$post(
      undefined,
      apiOptions({ sessionId, keepalive: true }),
    );
    if (!response.ok) {
      throw new Error(await response.text());
    }
  },
  async clearBook(sessionId?: string, format?: string, preserveTarget = false): Promise<void> {
    const response = await apiClient.api.book.clear.$post(
      { query: { format, preserveTarget: String(preserveTarget) } },
      apiOptions({ sessionId }),
    );
    if (!response.ok) {
      throw new Error(await response.text());
    }
  },
  async searchBookMoves(sfen: string, sessionId?: string): Promise<string> {
    const response = await apiClient.api.book.search.$get(
      { query: { sfen } },
      createApiRequestOptions({ bookSessionId: sessionId, init: { cache: "no-store" } }),
    );
    return JSON.stringify(await parseJsonResponse(response));
  },
  async searchBookMovesBatch(sfens: string[], sessionId?: string): Promise<string> {
    const response = await apiClient.api.book.search.batch.$post(
      undefined,
      apiOptions({
        timeoutMs: 60000,
        sessionId,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sfens }),
      }),
    );
    if (!response.ok) {
      throw new Error(await response.text());
    }
    const json = await response.json();
    return JSON.stringify(json);
  },
  async updateBookMove(sfen: string, move: string, sessionId?: string): Promise<void> {
    const response = await apiClient.api.book.update.$post(
      { query: { sfen } },
      apiOptions({
        sessionId,
        headers: { "Content-Type": "application/json" },
        body: move,
      }),
    );
    if (!response.ok) {
      throw new Error(await response.text());
    }
  },
  async updateBookMoves(json: string, sessionId?: string): Promise<void> {
    const response = await apiClient.api.book.update.batch.$post(
      undefined,
      apiOptions({
        timeoutMs: 60000,
        sessionId,
        headers: { "Content-Type": "application/json" },
        body: json,
      }),
    );
    if (!response.ok) {
      throw new Error(await response.text());
    }
  },
  async removeBookMove(sfen: string, usi: string, sessionId?: string): Promise<void> {
    const response = await apiClient.api.book.remove.$post(
      { query: { sfen, usi } },
      apiOptions({ sessionId }),
    );
    if (!response.ok) {
      throw new Error(await response.text());
    }
  },
  async updateBookMoveOrder(
    sfen: string,
    usi: string,
    order: number,
    sessionId?: string,
  ): Promise<void> {
    const response = await apiClient.api.book.order.$post(
      { query: { sfen, usi, order: String(order) } },
      apiOptions({ sessionId }),
    );
    if (!response.ok) {
      throw new Error(await response.text());
    }
  },
  async importBookMoves(json: string, sessionId?: string): Promise<string> {
    const response = await apiClient.api.book.import.$post(
      undefined,
      apiOptions({
        timeoutMs: 600000,
        sessionId,
        headers: { "Content-Type": "application/json" },
        body: json,
      }),
    );
    if (!response.ok) {
      throw new Error(await response.text());
    }
    const result = await response.json();
    return JSON.stringify(result);
  },

  // Images
  async exportCaptureAsPNG(rectJson: string): Promise<void> {
    return exportCapture(
      "png",
      (el, canvasWidth, canvasHeight) =>
        toPng(el, {
          pixelRatio: 1,
          cacheBust: false,
          backgroundColor: "white",
          canvasWidth,
          canvasHeight,
        }),
      rectJson,
    );
  },
  async exportCaptureAsJPEG(rectJson: string): Promise<void> {
    return exportCapture(
      "jpeg",
      (el, canvasWidth, canvasHeight) =>
        toJpeg(el, {
          pixelRatio: 1,
          cacheBust: false,
          backgroundColor: "white",
          quality: 0.9,
          canvasWidth,
          canvasHeight,
        }),
      rectJson,
    );
  },

  // Log
  log(level: LogLevel, message: string): void {
    /* eslint-disable no-console -- This method implements browser logging for the renderer. */
    switch (level) {
      case LogLevel.DEBUG:
        console.debug(message);
        break;
      case LogLevel.INFO:
        console.log(message);
        break;
      case LogLevel.WARN:
        console.warn(message);
        break;
      case LogLevel.ERROR:
        console.error(message);
        break;
    }
    /* eslint-enable no-console */
  },

  // MISC
  openWebBrowser(url: string) {
    window.open(url, "_blank");
  },

  // Server Kifu (LAN only)
  async isServerKifuEnabled(): Promise<boolean> {
    try {
      const json = await parseJsonResponse<{ enabled: boolean }>(
        await apiClient.api.kifu.enabled.$get(),
      );
      return !!json.enabled;
    } catch {
      return false;
    }
  },
  async listServerKifu(dir?: string, reload?: boolean): Promise<KifuListEntry[]> {
    return await parseJsonResponse<KifuListEntry[]>(
      await apiClient.api.kifu.list.$get({
        query: { dir, reload: reload ? "true" : "" },
      }),
    );
  },
  async listServerDirectories(dir?: string): Promise<ServerDirectoryList> {
    return await parseJsonResponse(
      await apiClient.api.kifu.directories.$get({ query: { dir: dir ?? "" } }),
    );
  },
  async createServerDirectory(parent: string, name: string): Promise<ServerDirectoryEntry> {
    return await parseJsonResponse(
      await apiClient.api.kifu.directories.$post({ json: { parent, name } }),
    );
  },
  async uploadServerFile(
    path: string,
    file: File,
    overwrite = false,
  ): Promise<ServerFileUploadResult> {
    return await parseJsonResponse(
      await apiClient.api.kifu.upload.$post(
        { query: { path, overwrite: String(overwrite) } },
        apiOptions({
          timeoutMs: SERVER_UPLOAD_TIMEOUT_MS,
          headers: { "Content-Type": "application/octet-stream" },
          body: file,
        }),
      ),
    );
  },
  async listServerManagedFiles(directory?: string): Promise<ServerManagedFileList> {
    return await parseJsonResponse(
      await apiClient.api.kifu.files.$get({ query: { dir: directory ?? "" } }),
    );
  },
  async renameServerManagedFile(request: ServerFileRenameRequest): Promise<ServerFileRenameResult> {
    return await parseJsonResponse(await apiClient.api.kifu.rename.$post({ json: request }));
  },
  async deleteServerManagedFile(path: string, version: string): Promise<ServerFileDeleteResult> {
    return await parseJsonResponse(
      await apiClient.api.kifu.delete.$delete({ query: { path, version } }),
    );
  },
  async deleteServerManagedDirectory(path: string): Promise<ServerDirectoryDeleteResult> {
    return await parseJsonResponse(
      await apiClient.api.kifu.directories.$delete({ query: { path } }),
    );
  },
  async searchServerKifu(
    params: KifuSearchQuery & { limit?: number; offset?: number },
  ): Promise<KifuSearchResult[]> {
    const response = await apiClient.api.kifu.search.$get({
      query: {
        ...toKifuSearchQuery(params),
        limit: params.limit,
        offset: params.offset,
      },
    });
    return await parseJsonResponse<KifuSearchResult[]>(response);
  },
  async countServerKifu(params: KifuSearchQuery): Promise<number> {
    const response = await apiClient.api.kifu.search.count.$get({
      query: toKifuSearchQuery(params),
    });
    return (await parseJsonResponse<{ count: number }>(response)).count;
  },
  async getServerKifuStatistics(params: KifuSearchQuery): Promise<KifuSearchStatistics> {
    const response = await apiClient.api.kifu.search.statistics.$get({
      query: toKifuSearchQuery(params),
    });
    const statistics = decodeKifuSearchStatistics(await parseJsonResponse<unknown>(response));
    if (!statistics) throw new Error(t.kifuStatisticsFailed);
    return statistics;
  },
  async getServerKifuPrecedents(sfen: string): Promise<KifuPrecedents> {
    const response = await apiClient.api.kifu.precedents.$get({ query: { sfen } });
    const precedents = decodeKifuPrecedents(await parseJsonResponse<unknown>(response));
    if (!precedents) throw new Error(t.precedentsSearchFailed);
    return precedents;
  },
  async startServerKifuSfenExport(params: SfenExportRequest): Promise<SfenExportJobStatus> {
    return await parseJsonResponse(await apiClient.api.kifu.export.sfen.$post({ json: params }));
  },
  async getServerKifuSfenExport(jobId: string): Promise<SfenExportJobStatus> {
    return await parseJsonResponse(
      await apiClient.api.kifu.export.sfen[":jobId"].$get({ param: { jobId } }),
    );
  },
  async cancelServerKifuSfenExport(jobId: string): Promise<void> {
    await assertOkResponse(
      await apiClient.api.kifu.export.sfen[":jobId"].$delete({ param: { jobId } }),
    );
  },
  async getServerKifuIndexStatus(): Promise<{
    total: number;
    indexed: number;
    isIndexing: boolean;
  }> {
    return await parseJsonResponse(await apiClient.api.kifu.index.status.$get());
  },
  async listServerBook(): Promise<string[]> {
    return await parseJsonResponse(await apiClient.api.book.list.$get());
  },
  async listServerPosition(): Promise<string[]> {
    return await parseJsonResponse(await apiClient.api.sfen.list.$get());
  },
  async saveServerKifu(
    path: string,
    data: Uint8Array,
    overwriteCurrent = false,
  ): Promise<string | undefined> {
    const send = (overwrite: boolean) =>
      apiClient.api.kifu.save.$post(
        { query: { path, overwrite: String(overwrite) } },
        apiOptions({
          headers: { "Content-Type": "application/octet-stream" },
          body: data as unknown as BodyInit,
        }),
      );
    const response = await sendWithOverwriteConfirmation(send, path, overwriteCurrent);
    if (!response) return undefined;
    const result = await parseJsonResponse<{ path?: unknown }>(response);
    if (typeof result.path !== "string" || !result.path) {
      throw new Error(t.serverInvalidDestination);
    }
    return result.path;
  },
};
