import type { ServerFileKind } from "./upload";

export interface ServerManagedFileEntry {
  name: string;
  path: string;
  kind: ServerFileKind;
  version: string;
}

export interface ServerManagedDirectoryEntry {
  name: string;
  path: string;
}

export interface ServerManagedFileList {
  path: string;
  directories: ServerManagedDirectoryEntry[];
  files: ServerManagedFileEntry[];
}

export interface ServerFileRenameRequest {
  path: string;
  name: string;
  version: string;
}

export interface ServerFileRenameResult {
  path: string;
  name: string;
  kind: ServerFileKind;
}

export interface ServerFileDeleteResult {
  path: string;
  kind: ServerFileKind;
}

export interface ServerDirectoryDeleteResult {
  path: string;
}
