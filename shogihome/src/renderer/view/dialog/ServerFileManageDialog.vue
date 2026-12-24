<template>
  <DialogFrame limited @cancel="onCancel">
    <div class="root column">
      <template v-if="view === 'list'">
        <div class="title">{{ t.serverFileManagement }}</div>

        <div class="toolbar row align-center">
          <button
            class="thin"
            type="button"
            :disabled="manager.processing"
            @click="view = 'upload'"
          >
            {{ t.upload }}
          </button>
          <button
            class="thin"
            type="button"
            :disabled="manager.processing"
            @click="toggleNewDirectory"
          >
            {{ t.createNewFolder }}
          </button>
          <button class="thin" type="button" :disabled="manager.processing" @click="reload">
            {{ t.reload }}
          </button>
        </div>

        <form
          v-if="newDirectoryOpen"
          class="new-directory row align-center"
          @submit.prevent="createDirectory"
        >
          <input
            v-model="newDirectoryName"
            type="text"
            :placeholder="t.folderName"
            :aria-label="t.folderName"
            :disabled="manager.processing"
          />
          <button class="thin" type="submit" :disabled="manager.processing || !newDirectoryName">
            {{ t.createNewFolder }}
          </button>
          <button
            class="thin"
            type="button"
            :disabled="manager.processing"
            @click="cancelNewDirectory"
          >
            {{ t.cancel }}
          </button>
        </form>

        <ServerDirectoryBrowser
          :path="manager.path"
          :entries="displayEntries"
          :open="true"
          :show-path-input="false"
          @update:path="navigate"
          @select="onSelectEntry"
        >
          <template #entry-actions="{ entry }">
            <template v-if="entry.isDirectory">
              <button
                v-if="entry.path"
                class="thin entry-action"
                type="button"
                :disabled="manager.processing"
                :aria-label="t.deleteEmptyServerDirectory"
                :title="t.deleteEmptyServerDirectory"
                @click.stop="confirmDeleteDirectory(entry.path)"
              >
                <Icon :icon="IconType.TRASH" />
              </button>
            </template>
            <template v-else>
              <button
                class="thin entry-action"
                type="button"
                :disabled="manager.processing"
                @click.stop="manager.startRename(entry.path)"
              >
                {{ t.renameServerFile }}
              </button>
              <button
                class="thin entry-action"
                type="button"
                :disabled="manager.processing"
                :aria-label="t.delete"
                :title="t.delete"
                @click.stop="confirmDelete(entry.path)"
              >
                <Icon :icon="IconType.TRASH" />
              </button>
            </template>
          </template>
        </ServerDirectoryBrowser>

        <div
          v-if="
            !manager.processing && manager.directories.length === 0 && manager.files.length === 0
          "
          class="note"
        >
          {{ t.serverFileListEmpty }}
        </div>

        <div v-if="manager.renameTarget" class="rename-panel column">
          <div class="rename-title">{{ t.renameServerFile }}</div>
          <div class="rename-path">{{ manager.renameTarget.path }}</div>
          <form class="rename-form row align-center" @submit.prevent="manager.submitRename()">
            <div class="rename-field row align-center">
              <input
                v-model="manager.renameBaseName"
                type="text"
                :disabled="manager.processing"
                :aria-label="t.renameServerFile"
              />
              <span class="extension">{{ manager.renameExtension }}</span>
            </div>
            <button
              type="submit"
              class="thin"
              :disabled="manager.processing || !manager.renameBaseName"
            >
              {{ t.ok }}
            </button>
            <button
              type="button"
              class="thin"
              :disabled="manager.processing"
              @click="manager.cancelRename()"
            >
              {{ t.cancel }}
            </button>
          </form>
          <div v-if="manager.renameError" class="error-message" role="alert">
            {{ manager.renameError }}
          </div>
        </div>

        <div class="main-buttons row align-center">
          <button type="button" data-hotkey="Escape" :disabled="manager.processing" @click="close">
            {{ t.close }}
          </button>
        </div>
      </template>
      <ServerFileUploadPanel
        v-else
        :directory="manager.path"
        @back="view = 'list'"
        @completed="onUploadCompleted"
      />
    </div>
  </DialogFrame>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import type { ServerManagedFileEntry } from "@/common/file/manage";
import { normalizePath } from "@/common/helpers/path";
import { t } from "@/common/i18n";
import { useStore } from "@/renderer/store";
import { useConfirmationStore } from "@/renderer/store/confirm";
import { useErrorStore } from "@/renderer/store/error";
import { useServerFileManageStore } from "@/renderer/store/serverFileManage";
import { useToastStore } from "@/renderer/store/toast";
import { IconType } from "@/renderer/assets/icons";
import Icon from "@/renderer/view/primitive/Icon.vue";
import DialogFrame from "./DialogFrame.vue";
import ServerDirectoryBrowser, { type ServerDirectoryEntryUI } from "./ServerDirectoryBrowser.vue";
import ServerFileUploadPanel from "./ServerFileUploadPanel.vue";

const store = useStore();
const manager = useServerFileManageStore();
const view = ref<"list" | "upload">("list");
const newDirectoryOpen = ref(false);
const newDirectoryName = ref("");

const kindLabels = computed<Record<ServerManagedFileEntry["kind"], string>>(() => ({
  kifu: t.serverFileKindKifu,
  book: t.serverFileKindBook,
  sfen: t.serverFileKindSfen,
}));

const displayEntries = computed<ServerDirectoryEntryUI[]>(() => [
  ...manager.directories.map((entry) => ({ ...entry, isDirectory: true })),
  ...manager.files.map((entry) => ({
    name: entry.name,
    path: entry.path,
    isDirectory: false,
    description: kindLabels.value[entry.kind],
  })),
]);

function navigate(path: string): void {
  if (manager.processing) return;
  void manager.navigate(path);
}

function onSelectEntry(entry: ServerDirectoryEntryUI): void {
  if (!entry.isDirectory || manager.processing) return;
  void manager.navigate(entry.path);
}

function reload(): void {
  if (manager.processing) return;
  void manager.reload();
}

function toggleNewDirectory(): void {
  newDirectoryOpen.value = !newDirectoryOpen.value;
  if (!newDirectoryOpen.value) newDirectoryName.value = "";
}

function cancelNewDirectory(): void {
  if (manager.processing) return;
  newDirectoryOpen.value = false;
  newDirectoryName.value = "";
}

async function createDirectory(): Promise<void> {
  if (manager.processing || !newDirectoryName.value) return;
  try {
    if (await manager.createDirectory(newDirectoryName.value)) {
      newDirectoryOpen.value = false;
      newDirectoryName.value = "";
    }
  } catch (error) {
    useErrorStore().add(error);
  }
}

function confirmDelete(path: string): void {
  const target = manager.files.find((entry) => entry.path === path);
  if (!target || manager.processing) return;
  useConfirmationStore().show({
    message: t.deleteServerFileConfirm(`server://${normalizePath(target.path)}`),
    onOk: () => void manager.deleteFile(target),
  });
}

function confirmDeleteDirectory(path: string): void {
  const target = manager.directories.find((entry) => entry.path === path);
  if (!target || manager.processing) return;
  useConfirmationStore().show({
    message: t.deleteServerDirectoryConfirm(`server://${normalizePath(target.path)}`),
    onOk: () => void manager.deleteDirectory(target),
  });
}

function onUploadCompleted(payload: { uploaded: number; errors: Error[] }): void {
  view.value = "list";
  if (payload.errors.length) {
    useErrorStore().add(new AggregateError(payload.errors));
  }
  if (payload.uploaded) {
    useToastStore().success(t.nFilesUploaded(payload.uploaded));
  }
  void manager.reload();
}

function onCancel(): void {
  if (manager.processing) return;
  if (view.value === "upload") {
    view.value = "list";
    return;
  }
  close();
}

function close(): void {
  if (manager.processing) return;
  store.closeModalDialog();
}

onMounted(() => {
  void manager.navigate("");
});
</script>

<style scoped>
.root {
  width: clamp(520px, 55vw, 820px);
  max-width: 100%;
  max-height: min(864px, 95dvh);
  gap: 10px;
  overflow-y: auto;
}
.title {
  font-size: 1.2rem;
  font-weight: bold;
  text-align: center;
}
.toolbar {
  gap: 8px;
  justify-content: flex-start;
}
.entry-action {
  height: 24px;
  padding: 2px 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.new-directory {
  gap: 6px;
}
.new-directory input {
  flex: 1;
  min-width: 0;
}
.note {
  color: var(--text-color-sub);
  font-size: 0.9em;
  text-align: left;
}
.rename-panel {
  padding: 10px;
  gap: 8px;
  border: 1px solid var(--dialog-border-color);
  background-color: var(--text-bg-color);
  text-align: left;
}
.rename-title {
  font-weight: bold;
}
.rename-path {
  font-size: 0.85em;
  color: var(--text-color-sub);
  overflow-wrap: anywhere;
}
.rename-form {
  gap: 6px;
}
.rename-field {
  flex: 1;
  min-width: 0;
  gap: 6px;
}
.rename-field input {
  flex: 1;
  min-width: 0;
}
.extension {
  font-size: 0.9rem;
}
.error-message {
  color: var(--text-bg-color-danger);
  white-space: pre-wrap;
}
.main-buttons {
  justify-content: center;
  gap: 8px;
}
@media (max-width: 600px) {
  .root {
    width: 88vw;
    max-height: 85dvh;
  }
  .toolbar,
  .new-directory {
    flex-wrap: wrap;
  }
  .rename-form {
    flex-wrap: wrap;
  }
  .rename-field {
    flex: 1 1 100%;
  }
  .rename-form button {
    height: 24px;
    flex-shrink: 0;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .rename-form button:first-of-type {
    margin-left: auto;
  }
  .root :deep(.server-selection-scroll) {
    max-height: 36dvh;
  }
}
</style>
