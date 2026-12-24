import { Hono } from "hono";
import { KIFU_DIR } from "@/server/config";
import { sendError } from "@/server/errors";
import { renameHistoryFile, removeHistoryFile } from "@/server/file/history";
import {
  deleteManagedDirectory,
  deleteManagedFile,
  listManagedFiles,
  renameManagedFile,
} from "@/server/file/manage";
import { createBodyLimit, DEFAULT_JSON_BODY_LIMIT, type AppEnv } from "@/server/hono";
import { readJsonBody } from "@/server/routes/body";
import { getString } from "@/server/routes/query";

async function updateHistory(operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    console.error("Failed to update record file history after file management:", error);
  }
}

export const kifuFileRoutes = new Hono<AppEnv>()
  .get("/files", async (c) => {
    if (!KIFU_DIR) return sendError(c, 404, "KIFU_DIR is not configured");
    const dir = getString(c.req.query("dir")) ?? "";
    return c.json(await listManagedFiles(KIFU_DIR, dir));
  })
  .post("/rename", createBodyLimit(DEFAULT_JSON_BODY_LIMIT), async (c) => {
    if (!KIFU_DIR) return sendError(c, 404, "KIFU_DIR is not configured");
    const body = await readJsonBody(c);
    const relPath = body.path;
    const name = body.name;
    const version = body.version;
    if (
      typeof relPath !== "string" ||
      !relPath ||
      typeof name !== "string" ||
      !name ||
      typeof version !== "string" ||
      !version
    ) {
      return sendError(c, 400, "path, name and version are required");
    }
    const result = await renameManagedFile(KIFU_DIR, relPath, name, version);
    if (result.kind === "kifu") {
      await updateHistory(() => renameHistoryFile(relPath, result.path));
    }
    return c.json(result);
  })
  .delete("/delete", async (c) => {
    if (!KIFU_DIR) return sendError(c, 404, "KIFU_DIR is not configured");
    const relPath = getString(c.req.query("path"));
    const version = getString(c.req.query("version"));
    if (!relPath || !version) {
      return sendError(c, 400, "path and version are required");
    }
    const result = await deleteManagedFile(KIFU_DIR, relPath, version);
    if (result.kind === "kifu") {
      await updateHistory(() => removeHistoryFile(relPath));
    }
    return c.json(result);
  })
  .delete("/directories", async (c) => {
    if (!KIFU_DIR) return sendError(c, 404, "KIFU_DIR is not configured");
    const relPath = getString(c.req.query("path"));
    if (!relPath) {
      return sendError(c, 400, "path is required");
    }
    return c.json(await deleteManagedDirectory(KIFU_DIR, relPath));
  });
