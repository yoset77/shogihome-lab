import { MateSearchSettings } from "@/common/settings/mate";
import { LanPlayer } from "@/renderer/players/lan_player";
import { useAppSettings } from "./settings.js";
import { ImmutableRecord, Move } from "tsshogi";
import { getLanEngineId } from "@/common/uri";
import { t } from "@/common/i18n";

type CheckmateCallback = (moves: Move[]) => void;
type NotImplementedCallback = () => void;
type TimeoutCallback = () => void;
type NoMateCallback = () => void;
type ErrorCallback = (e: unknown) => void;

export class MateSearchManager {
  private engine: LanPlayer | null = null;
  private closingPromise?: Promise<void>;
  private onNotImplemented: NotImplementedCallback = () => {
    /* noop */
  };
  private onCheckmate: CheckmateCallback = () => {
    /* noop */
  };
  private onTimeout: TimeoutCallback = () => {
    /* noop */
  };
  private onNoMate: NoMateCallback = () => {
    /* noop */
  };
  private onError: ErrorCallback = () => {
    /* noop */
  };

  on(event: "checkmate", handler: CheckmateCallback): this;
  on(event: "notImplemented", handler: NotImplementedCallback): this;
  on(event: "timeout", handler: TimeoutCallback): this;
  on(event: "noMate", handler: NoMateCallback): this;
  on(event: "error", handler: ErrorCallback): this;
  on(event: string, handler: unknown): this {
    switch (event) {
      case "checkmate":
        this.onCheckmate = handler as CheckmateCallback;
        break;
      case "notImplemented":
        this.onNotImplemented = handler as NotImplementedCallback;
        break;
      case "timeout":
        this.onTimeout = handler as TimeoutCallback;
        break;
      case "noMate":
        this.onNoMate = handler as NoMateCallback;
        break;
      case "error":
        this.onError = handler as ErrorCallback;
        break;
    }
    return this;
  }

  async start(settings: MateSearchSettings, record: ImmutableRecord, signal?: AbortSignal) {
    if (this.closingPromise) {
      await this.closingPromise;
    }
    signal?.throwIfAborted();
    // Validation
    const engineId = settings.usi && getLanEngineId(settings.usi.uri, "mate");
    if (!settings.usi || !engineId) {
      throw new Error(t.engineNotSelected);
    }
    // エンジンを起動する。
    const appSettings = useAppSettings();
    this.engine = new LanPlayer(
      "mate_search",
      engineId,
      settings.usi.name,
      appSettings.engineTimeoutSeconds,
      undefined,
      (e) => {
        if (!signal?.aborted) this.onError(e);
      },
    );
    // Read back the store's proxy so identity checks use the same reference.
    const engine = this.engine;
    const maxSeconds = settings.enableMaxSeconds ? settings.maxSeconds : undefined;
    const cancel = () => {
      if (this.engine === engine) void this.close(true);
    };
    const finish = (notify: () => void) => {
      if (this.engine !== engine) return;
      void this.close();
      notify();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await engine.launch();
      signal?.throwIfAborted();
      if (this.engine !== engine) return;
      await engine.readyNewGame();
      signal?.throwIfAborted();
      if (this.engine !== engine) return;
      await engine.startMateSearch(record.position, record.usi, maxSeconds, {
        onCheckmate: (moves) => finish(() => this.onCheckmate(moves)),
        onNotImplemented: () => finish(this.onNotImplemented),
        onTimeout: () => finish(this.onTimeout),
        onNoMate: () => finish(this.onNoMate),
        onError: (e) => finish(() => this.onError(e)),
      });
      signal?.throwIfAborted();
    } catch (e) {
      await (this.engine === engine ? this.close() : this.closingPromise);
      throw e;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  close(waitForStopped = false): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    const engine = this.engine;
    if (!engine) return Promise.resolve();
    this.engine = null;
    this.closingPromise = engine
      .close(waitForStopped)
      .catch((e) => {
        this.onError(e);
      })
      .finally(() => {
        this.closingPromise = undefined;
      });
    return this.closingPromise;
  }
}
