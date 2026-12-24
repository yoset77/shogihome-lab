import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const originalFetch = globalThis.fetch;

describe("renderer/ipc/api", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ mode: "overwrite" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("passes server-side book uri to bridge on save", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");

    await api.saveBook("server://books/test.db", "session-1");

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const mockFn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const callArgs = mockFn.mock.calls[0];
    const url = new URL(callArgs[0] as string);
    expect(url.pathname).toBe("/api/book/save");
    expect(url.searchParams.get("path")).toBe("books/test.db");
    expect(url.searchParams.get("overwrite")).toBe("false");
    expect(callArgs[1]).toHaveProperty("method", "POST");
    expect(callArgs[1]).toHaveProperty("signal");
    expect((callArgs[1]?.headers as Headers).get("X-Book-Session-Id")).toBe("session-1");
  });

  it("distinguishes resetting a book target from clearing the session", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");

    await api.resetBook("session-1", "sbk");
    await api.clearBook("session-1", "sbk");

    const calls = vi.mocked(globalThis.fetch).mock.calls;
    expect(calls).toHaveLength(2);
    const resetUrl = new URL(String(calls[0][0]));
    expect(resetUrl.pathname).toBe("/api/book/clear");
    expect(resetUrl.searchParams.get("format")).toBe("sbk");
    expect(resetUrl.searchParams.get("preserveTarget")).toBe("true");
    const clearUrl = new URL(String(calls[1][0]));
    expect(clearUrl.pathname).toBe("/api/book/clear");
    expect(clearUrl.searchParams.get("format")).toBe("sbk");
    expect(clearUrl.searchParams.get("preserveTarget")).toBe("false");
  });

  it("closes the default book with the same session ID used for initialization", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");

    await api.clearBook(undefined, "sbk");
    await api.closeBook(undefined);

    const [[, clear], [url, close]] = vi.mocked(globalThis.fetch).mock.calls;
    const sessionId = new Headers(clear?.headers).get("X-Book-Session-Id");
    expect(sessionId).toBeTruthy();
    expect(new URL(String(url)).pathname).toBe("/api/book/close");
    expect(new Headers(close?.headers).get("X-Book-Session-Id")).toBe(sessionId);
    expect(close?.keepalive).toBe(true);
  });

  it("passes JSON body through hono client init", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");

    await api.searchBookMovesBatch(["startpos"], "session-2");

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const mockFn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const callArgs = mockFn.mock.calls[0];
    const url = new URL(callArgs[0] as string);
    expect(url.pathname).toBe("/api/book/search/batch");
    expect(callArgs[1]).toHaveProperty("method", "POST");
    expect(callArgs[1]).toHaveProperty("body", JSON.stringify({ sfens: ["startpos"] }));
    expect((callArgs[1]?.headers as Headers).get("Content-Type")).toBe("application/json");
    expect((callArgs[1]?.headers as Headers).get("X-Book-Session-Id")).toBe("session-2");
  });

  it("passes text body through hono client init", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");

    await api.saveRecordFileBackup("kif text");

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const mockFn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const callArgs = mockFn.mock.calls[0];
    const url = new URL(callArgs[0] as string);
    expect(url.pathname).toBe("/api/history/backup");
    expect(callArgs[1]).toHaveProperty("method", "POST");
    expect(callArgs[1]).toHaveProperty("body", "kif text");
    expect((callArgs[1]?.headers as Headers).get("Content-Type")).toBe("text/plain");
  });

  it("sends all book edits in one request with the selected session", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");
    const updates = [
      { sfen: "startpos", move: { usi: "7g7f", comment: "" } },
      { sfen: "startpos", move: { usi: "2g2f", comment: "", depth: 20 } },
    ];
    await api.updateBookMoves(updates, "session-2");

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(new URL(String(url)).pathname).toBe("/api/book/update/batch");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ updates });
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
    expect(new Headers(init?.headers).get("X-Book-Session-Id")).toBe("session-2");
  });

  it("uploads a server file as an unmodified request body", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");
    const file = new File([new Uint8Array([0, 1, 255])], "book.db");

    await api.uploadServerFile("books/book.db", file, false);

    const mockFn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const callArgs = mockFn.mock.calls[0];
    const url = new URL(callArgs[0] as string);
    expect(url.pathname).toBe("/api/kifu/upload");
    expect(url.searchParams.get("path")).toBe("books/book.db");
    expect(url.searchParams.get("overwrite")).toBe("false");
    expect(callArgs[1]).toHaveProperty("body", file);
    expect((callArgs[1]?.headers as Headers).get("Content-Type")).toBe("application/octet-stream");
  });

  it("lists managed files in a server directory", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");
    const payload = { path: "games", directories: [], files: [] };
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    await expect(api.listServerManagedFiles("games")).resolves.toEqual(payload);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    const parsed = new URL(String(url));
    expect(parsed.pathname).toBe("/api/kifu/files");
    expect(parsed.searchParams.get("dir")).toBe("games");
    expect(init?.method ?? "GET").toBe("GET");
  });

  it("renames a server file with JSON fields and its current version", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");
    const request = { path: "games/a.kif", name: "b.kif", version: "v1" };
    const result = { path: "games/b.kif", name: "b.kif", kind: "kifu", version: "v2" };
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    await expect(api.renameServerManagedFile(request)).resolves.toEqual(result);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(new URL(String(url)).pathname).toBe("/api/kifu/rename");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(request);
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
  });

  it("deletes a server file with path and version query parameters", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");
    const result = { path: "games/a.kif", kind: "kifu" };
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    await expect(api.deleteServerManagedFile("games/a.kif", "v1")).resolves.toEqual(result);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    const parsed = new URL(String(url));
    expect(parsed.pathname).toBe("/api/kifu/delete");
    expect(parsed.searchParams.get("path")).toBe("games/a.kif");
    expect(parsed.searchParams.get("version")).toBe("v1");
    expect(init?.method).toBe("DELETE");
  });

  it("deletes a server directory by path", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");
    const result = { path: "games/archive" };
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    await expect(api.deleteServerManagedDirectory("games/archive")).resolves.toEqual(result);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    const parsed = new URL(String(url));
    expect(parsed.pathname).toBe("/api/kifu/directories");
    expect(parsed.searchParams.get("path")).toBe("games/archive");
    expect(init?.method).toBe("DELETE");
  });

  it("creates a server directory with a separate parent and name", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");
    await api.createServerDirectory("games", "2026");

    const mockFn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const [url, init] = mockFn.mock.calls[0];
    expect(new URL(url as string).pathname).toBe("/api/kifu/directories");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ parent: "games", name: "2026" });
  });

  it("serializes book move order as a query string", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");

    await api.updateBookMoveOrder("startpos", "7g7f", 2, "session-3");

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const mockFn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const callArgs = mockFn.mock.calls[0];
    const url = new URL(callArgs[0] as string);
    expect(url.pathname).toBe("/api/book/order");
    expect(url.searchParams.get("sfen")).toBe("startpos");
    expect(url.searchParams.get("usi")).toBe("7g7f");
    expect(url.searchParams.get("order")).toBe("2");
    expect((callArgs[1]?.headers as Headers).get("X-Book-Session-Id")).toBe("session-3");
  });

  it("rejects non-server-side book uri on save", async () => {
    const { default: api } = await import("@/renderer/ipc/api.js");

    await expect(api.saveBook("books/test.db")).rejects.toThrow(
      "Only server-side books are supported",
    );
  });

  it("closes a generated book session when opening fails", async () => {
    globalThis.fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("open failed"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 })) as unknown as typeof fetch;
    const { default: api } = await import("@/renderer/ipc/api.js");

    await expect(api.openBookAsNewSession("server://books/test.db", {})).rejects.toThrow(
      "open failed",
    );

    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    const mockFn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const closeCall = mockFn.mock.calls[1];
    const closeUrl = new URL(closeCall[0] as string);
    expect(closeUrl.pathname).toBe("/api/book/close");
    expect(closeCall[1]).toHaveProperty("method", "POST");
  });
});
