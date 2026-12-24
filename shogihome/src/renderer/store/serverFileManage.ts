import { reactive, UnwrapNestedRefs } from "vue";
import { normalizePath } from "@/common/helpers/path";
import { getServerFileKind, isValidServerEntryName } from "@/common/file/upload";
import type {
  ServerDirectoryDeleteResult,
  ServerFileDeleteResult,
  ServerFileRenameRequest,
  ServerFileRenameResult,
  ServerManagedDirectoryEntry,
  ServerManagedFileEntry,
  ServerManagedFileList,
} from "@/common/file/manage";
import { t } from "@/common/i18n";
import api from "@/renderer/ipc/api";
import { useStore } from "@/renderer/store";
import { useBusyState } from "@/renderer/store/busy";
import { useErrorStore } from "@/renderer/store/error";
import { useServerKifuStore } from "@/renderer/store/serverKifu";
import { createUploadDirectory } from "@/renderer/store/serverFileUpload";
import { useToastStore } from "@/renderer/store/toast";

export function listManagedServerFiles(directory = ""): Promise<ServerManagedFileList> {
  return api.listServerManagedFiles(directory);
}

export function validateManagedRenameName(
  currentName: string,
  newName: string,
): string | undefined {
  if (!isValidServerEntryName(newName)) {
    return t.invalidServerEntryName(newName);
  }
  if (newName === currentName || newName.toLowerCase() === currentName.toLowerCase()) {
    return t.serverFileRenameUnchanged;
  }
  const extensionOf = (name: string) => {
    const dot = name.lastIndexOf(".");
    return dot >= 0 ? name.slice(dot).toLowerCase() : "";
  };
  const currentExtension = extensionOf(currentName);
  const newExtension = extensionOf(newName);
  if (!newExtension || newExtension !== currentExtension || !getServerFileKind(newName)) {
    return t.serverInvalidDestination;
  }
  return undefined;
}

export async function renameManagedServerFile(
  request: ServerFileRenameRequest,
): Promise<ServerFileRenameResult> {
  const result = await api.renameServerManagedFile(request);
  if (result.kind === "kifu") {
    useStore().applyServerKifuRename(request.path, result.path);
    useServerKifuStore().clearSearchResults();
  }
  return result;
}

export async function deleteManagedServerFile(
  path: string,
  version: string,
): Promise<ServerFileDeleteResult> {
  const result = await api.deleteServerManagedFile(path, version);
  if (result.kind === "kifu") {
    useStore().applyServerKifuDeletion(path);
    useServerKifuStore().clearSearchResults();
  }
  return result;
}

export function deleteManagedServerDirectory(path: string): Promise<ServerDirectoryDeleteResult> {
  return api.deleteServerManagedDirectory(path);
}

const formatError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class ServerFileManageStore {
  path = "";
  directories: ServerManagedDirectoryEntry[] = [];
  files: ServerManagedFileEntry[] = [];
  renameTarget?: ServerManagedFileEntry;
  renameBaseName = "";
  renameExtension = "";
  renameError = "";
  processing = false;
  private requestSequence = 0;

  private clearRename(): void {
    this.renameTarget = undefined;
    this.renameBaseName = "";
    this.renameExtension = "";
    this.renameError = "";
  }

  private async runOperation<T>(operation: () => Promise<T>): Promise<T | undefined> {
    if (this.processing) return undefined;
    this.processing = true;
    useBusyState().retain();
    try {
      return await operation();
    } finally {
      useBusyState().release();
      this.processing = false;
    }
  }

  private async fetchDirectory(path: string, preserveRename: boolean): Promise<boolean> {
    const requestId = ++this.requestSequence;
    let result: ServerManagedFileList;
    try {
      result = await listManagedServerFiles(path);
    } catch (error) {
      if (requestId === this.requestSequence) {
        useErrorStore().add(error);
      }
      return false;
    }
    if (requestId !== this.requestSequence) return false;

    if (this.renameTarget) {
      const target = this.renameTarget;
      const refreshed = result.files.find((entry) => entry.path === target.path);
      if (!preserveRename || result.path !== path || !refreshed) {
        this.clearRename();
      } else if (refreshed.version !== target.version) {
        this.renameTarget = refreshed;
        this.renameError = t.serverFileChangedConfirm;
      }
    }
    this.path = result.path;
    this.directories = result.directories;
    this.files = result.files;
    return true;
  }

  async navigate(path = ""): Promise<boolean> {
    if (this.processing) return false;
    const normalized = normalizePath(path);
    if (normalized !== this.path) {
      this.clearRename();
    }
    return (await this.runOperation(() => this.fetchDirectory(normalized, false))) ?? false;
  }

  async reload(): Promise<boolean> {
    return (await this.runOperation(() => this.fetchDirectory(this.path, true))) ?? false;
  }

  startRename(path: string): void {
    const target = this.files.find((entry) => entry.path === path);
    if (!target) return;
    const dot = target.name.lastIndexOf(".");
    this.renameTarget = target;
    this.renameBaseName = dot > 0 ? target.name.slice(0, dot) : target.name;
    this.renameExtension = dot >= 0 ? target.name.slice(dot) : "";
    this.renameError = "";
  }

  cancelRename(): void {
    if (this.processing) return;
    this.clearRename();
  }

  async submitRename(): Promise<void> {
    const target = this.renameTarget;
    if (!target || this.processing) return;
    const name = this.renameBaseName + this.renameExtension;
    const validationError = validateManagedRenameName(target.name, name);
    if (validationError) {
      this.renameError = validationError;
      return;
    }
    this.renameError = "";
    await this.runOperation(async () => {
      try {
        const result = await renameManagedServerFile({
          path: target.path,
          name,
          version: target.version,
        });
        this.clearRename();
        useToastStore().success(t.serverFileRenamed(result.path));
        await this.fetchDirectory(this.path, false);
      } catch (error) {
        this.renameError = formatError(error);
      }
    });
  }

  async deleteFile(target: ServerManagedFileEntry): Promise<void> {
    if (this.processing) return;
    await this.runOperation(async () => {
      try {
        const result = await deleteManagedServerFile(target.path, target.version);
        if (this.renameTarget?.path === target.path) {
          this.clearRename();
        }
        useToastStore().success(t.serverFileDeleted(result.path));
        await this.fetchDirectory(this.path, false);
      } catch (error) {
        useErrorStore().add(error);
      }
    });
  }

  async deleteDirectory(target: ServerManagedDirectoryEntry): Promise<void> {
    if (this.processing) return;
    await this.runOperation(async () => {
      try {
        const result = await deleteManagedServerDirectory(target.path);
        useToastStore().success(t.serverDirectoryDeleted(result.path));
        await this.fetchDirectory(this.path, false);
      } catch (error) {
        useErrorStore().add(error);
      }
    });
  }

  async createDirectory(name: string): Promise<boolean> {
    const parent = this.path;
    const result = await this.runOperation(async () => {
      await createUploadDirectory(parent, name);
      return await this.fetchDirectory(parent, false);
    });
    return result ?? false;
  }
}

export function createServerFileManageStore(): UnwrapNestedRefs<ServerFileManageStore> {
  return reactive(new ServerFileManageStore());
}

let store: UnwrapNestedRefs<ServerFileManageStore>;

export function useServerFileManageStore(): UnwrapNestedRefs<ServerFileManageStore> {
  if (!store) {
    store = createServerFileManageStore();
  }
  return store;
}
