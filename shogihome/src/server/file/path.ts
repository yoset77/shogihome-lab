import fs from "node:fs";
import path from "node:path";
import { isMissingFile } from "@/server/errors";

export const normalizePathCase = (value: string): string =>
  process.platform === "win32" ? value.toLowerCase() : value;

// Comparison only. Keep using the validated original path for file operations.
export function canonicalForComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return normalizePathCase(fs.realpathSync.native(resolved));
  } catch (error) {
    // New files and the server data directory may not exist yet.
    const parent = path.dirname(resolved);
    if (!isMissingFile(error) || parent === resolved) throw error;
    return path.join(canonicalForComparison(parent), normalizePathCase(path.basename(resolved)));
  }
}
