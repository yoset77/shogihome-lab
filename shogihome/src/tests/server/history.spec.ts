import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "path";
import http from "http";
import fs from "fs";
import { spawnTestServer } from "./helpers/process";
import {
  RecordFileHistory,
  RecordFileHistoryEntry,
  UserFileEntry,
  BackupEntryV2,
  HistoryClass,
} from "@/common/file/history";

const SERVER_PORT = 8100 + Math.floor(Math.random() * 1000);
const SERVER_URL = `http://localhost:${SERVER_PORT}`;

describe("API: /api/history (Backup & History)", () => {
  let server: ReturnType<typeof spawnTestServer>;
  let serverReady = false;

  beforeAll(async () => {
    server = spawnTestServer({
      PORT: SERVER_PORT.toString(),
      BIND_ADDRESS: "0.0.0.0",
      WRAPPER_ACCESS_TOKEN: "",
    });

    await new Promise<void>((resolve, reject) => {
      server.child.once("error", reject);
      server.child.stdout.on("data", (data) => {
        if (data.toString().includes(`Server is listening on 0.0.0.0:${SERVER_PORT}`)) {
          serverReady = true;
          resolve();
        }
      });
      setTimeout(() => {
        if (!serverReady) reject(new Error("Server start timeout"));
      }, 30000);
    });
  }, 35000);

  afterAll(() => server?.stop());

  const request = <T>(
    method: string,
    path: string,
    body?: string,
    contentType = "application/json",
  ): Promise<{ status: number; data: T }> => {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {};
      if (!["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) {
        headers.Origin = SERVER_URL;
      }
      if (body) {
        headers["Content-Type"] = contentType;
        headers["Content-Length"] = Buffer.byteLength(body);
      }
      const req = http.request(
        `${SERVER_URL}${path}`,
        {
          method,
          headers,
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            try {
              resolve({
                status: res.statusCode || 500,
                data: (res.headers["content-type"]?.includes("json")
                  ? JSON.parse(data)
                  : data) as T,
              });
            } catch {
              resolve({ status: res.statusCode || 500, data: data as T });
            }
          });
        },
      );
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  };

  it("should initially return an empty history", async () => {
    const { status, data } = await request<RecordFileHistory>("GET", "/api/history");
    expect(status).toBe(200);
    expect(data.entries).toHaveLength(0);
  });

  it("should add a file to history via /api/history/add", async () => {
    const testPath = "server://test-kifu.kif";
    const { status } = await request<void>(
      "POST",
      "/api/history/add",
      JSON.stringify({ path: testPath }),
    );
    expect(status).toBe(200);
    expect(fs.existsSync(path.join(server.directory, "data", "record_file_history.json"))).toBe(
      true,
    );

    const { data } = await request<RecordFileHistory>("GET", "/api/history");
    const entry = data.entries.find(
      (e: RecordFileHistoryEntry) =>
        e.class === HistoryClass.USER && (e as UserFileEntry).userFilePath === testPath,
    );
    expect(entry).toBeDefined();
    expect(entry?.class).toBe("user");
  });

  it("should save a backup via /api/history/backup", async () => {
    const kifData = "any kif data";
    const { status } = await request<void>("POST", "/api/history/backup", kifData, "text/plain");
    expect(status).toBe(200);

    const { data } = await request<RecordFileHistory>("GET", "/api/history");
    const entry = data.entries.find(
      (e: RecordFileHistoryEntry) =>
        e.class === HistoryClass.BACKUP_V2 && (e as BackupEntryV2).kif === kifData,
    );
    expect(entry).toBeDefined();
    expect(entry?.class).toBe("backupV2");
  });

  it("should clear history via /api/history/clear", async () => {
    const { status } = await request<void>("POST", "/api/history/clear");
    expect(status).toBe(200);

    const { data } = await request<RecordFileHistory>("GET", "/api/history");
    expect(data.entries).toHaveLength(0);
  });
});
