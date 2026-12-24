<template>
  <div class="root column">
    <div class="title">{{ t.upload }}</div>

    <div class="destination">
      <div class="destination-label">{{ t.uploadDestination }}</div>
      <div class="destination-path">server://{{ directory }}</div>
    </div>

    <div class="file-picker row align-center">
      <button type="button" @click="fileInput?.click()">{{ t.selectFiles }}</button>
      <input
        ref="fileInput"
        hidden
        type="file"
        multiple
        :accept="SERVER_UPLOAD_ACCEPT"
        @change="selectFiles"
      />
    </div>

    <div v-if="files.length" class="file-list">
      <div v-for="(file, index) in files" :key="index" class="file row align-center">
        <div class="file-details">
          <span class="name" :title="file.file.name">{{ file.file.name }}</span>
          <label class="save-name row align-center">
            <span>{{ t.uploadFileName }}</span>
            <input
              v-model="file.baseName"
              type="text"
              :aria-label="`${t.uploadFileName}: ${file.file.name}`"
            />
            <span class="extension">{{ file.extension }}</span>
          </label>
        </div>
        <span class="size">{{ formatSize(file.file.size) }}</span>
        <button type="button" class="thin remove" :aria-label="t.remove" @click="removeFile(index)">
          <Icon :icon="IconType.CLOSE" />
        </button>
      </div>
    </div>

    <div class="main-buttons">
      <button class="upload" type="button" :disabled="files.length === 0" @click="upload">
        {{ t.upload }}
      </button>
      <button type="button" @click="emit('back')">{{ t.back }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { t } from "@/common/i18n";
import { SERVER_UPLOAD_ACCEPT } from "@/common/file/upload";
import { useConfirmationStore } from "@/renderer/store/confirm";
import { useErrorStore } from "@/renderer/store/error";
import {
  createUploadItem,
  getUploadFileName,
  uploadServerFiles,
  type ServerFileUploadItem,
} from "@/renderer/store/serverFileUpload";
import Icon from "@/renderer/view/primitive/Icon.vue";
import { IconType } from "@/renderer/assets/icons";

const props = defineProps<{ directory: string }>();
const emit = defineEmits<{
  back: [];
  completed: [payload: { uploaded: number; errors: Error[] }];
}>();

const files = ref<ServerFileUploadItem[]>([]);
const fileInput = ref<HTMLInputElement>();

const formatSize = (size: number) => {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 / 1024).toFixed(1)} MiB`;
};

const selectFiles = (event: Event) => {
  const input = event.target as HTMLInputElement;
  files.value.push(...Array.from(input.files ?? []).map(createUploadItem));
  input.value = "";
};

const removeFile = (index: number) => {
  files.value.splice(index, 1);
};

const finish = (uploaded: number, errors: Error[]) => {
  emit("completed", { uploaded, errors });
};

const upload = async () => {
  const directory = props.directory;
  try {
    const initial = await uploadServerFiles(files.value, directory);
    if (!initial.conflicts.length) {
      finish(initial.uploaded.length, initial.errors);
      return;
    }

    useConfirmationStore().show({
      message: t.overwriteUploadConflicts(
        initial.conflicts
          .map((file) =>
            directory ? `${directory}/${getUploadFileName(file)}` : getUploadFileName(file),
          )
          .join("\n"),
      ),
      onOk: async () => {
        try {
          const retried = await uploadServerFiles(initial.conflicts, directory, true);
          finish(initial.uploaded.length + retried.uploaded.length, [
            ...initial.errors,
            ...retried.errors,
          ]);
        } catch (error) {
          const message = error instanceof Error ? error : new Error(String(error));
          finish(initial.uploaded.length, [...initial.errors, message]);
        }
      },
      onCancel: () => finish(initial.uploaded.length, initial.errors),
    });
  } catch (error) {
    useErrorStore().add(error);
  }
};
</script>

<style scoped>
.root {
  gap: 10px;
}
.title {
  font-size: 1.2rem;
  font-weight: bold;
  text-align: center;
}
.destination {
  text-align: left;
}
.destination-label {
  font-weight: bold;
  margin-top: 4px;
}
.destination-path {
  padding: 4px 8px;
  border: 1px solid var(--dialog-border-color);
  background-color: var(--text-bg-color);
  overflow-wrap: anywhere;
}
.file-picker {
  gap: 10px;
}
.file-list {
  overflow-y: auto;
  max-height: min(300px, 35dvh);
  border: 1px solid var(--dialog-border-color);
  background-color: var(--text-bg-color);
}
.file {
  gap: 12px;
  padding: 5px 10px;
  font-size: 0.9em;
  border-bottom: 1px solid var(--dialog-border-color);
}
.file:last-child {
  border-bottom: none;
}
.file-details {
  flex: 1;
  min-width: 0;
  text-align: left;
}
.file .name {
  display: block;
  overflow: hidden;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.save-name {
  gap: 5px;
  margin-top: 5px;
}
.save-name > span {
  flex-shrink: 0;
}
.save-name input {
  flex: 1;
  min-width: 0;
  width: 0;
}
.file .size {
  flex-shrink: 0;
  color: var(--text-color-sub);
}
.file .remove {
  flex-shrink: 0;
  margin: 0;
  padding: 2px 6px;
}
.file-picker,
.main-buttons {
  flex-shrink: 0;
}
.main-buttons {
  display: flex;
  justify-content: center;
  gap: 10px;
}
@media (max-width: 600px) {
  .file-picker {
    flex-wrap: wrap;
  }
}
</style>
