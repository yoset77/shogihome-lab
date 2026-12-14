<template>
  <dialog ref="dialog" class="message-box">
    <div class="message-area">
      <Icon :icon="IconType.BUSY" />
      <div class="message" role="status">{{ message }}</div>
    </div>
    <div v-if="progressPercent">{{ progressPercent }}%</div>
    <div v-if="engineStartup" class="main-buttons">
      <button type="button" :disabled="engineStartup === 'cancelling'" @click="cancel">
        {{ t.cancel }}
      </button>
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { t } from "@/common/i18n";
import { showModalDialog } from "@/renderer/helpers/dialog.js";
import { computed, onMounted, ref } from "vue";
import Icon from "@/renderer/view/primitive/Icon.vue";
import { IconType } from "@/renderer/assets/icons";
import { useBusyState } from "@/renderer/store/busy";

const busyState = useBusyState();
const dialog = ref();
const props = defineProps<{ engineStartup?: "starting" | "cancelling" }>();
const emit = defineEmits<{ cancel: [] }>();

const message = computed(() => {
  switch (props.engineStartup) {
    case "starting":
      return t.engineStarting;
    case "cancelling":
      return t.engineStartupCancelling;
    default:
      return t.processingPleaseWait;
  }
});

const cancel = () => {
  if (props.engineStartup === "starting") emit("cancel");
};

onMounted(() => {
  showModalDialog(dialog.value, cancel);
});

const progressPercent = computed(() => {
  return busyState.progress != undefined ? (busyState.progress * 100).toFixed(1) : null;
});
</script>

<style scoped>
dialog {
  color: var(--busy-dialog-color);
  background-color: var(--busy-dialog-bg-color);
  border-color: var(--busy-dialog-border-color);
}

/* Keep the cancel button on the busy dialog's fixed palette; the theme-colored
   default button styling would stand out on the neutral gray dialog. */
dialog button {
  color: var(--busy-dialog-button-color);
  background: linear-gradient(to top, var(--busy-dialog-button-bg-color) 80%, white 140%);
}
dialog button:hover:enabled {
  background: linear-gradient(to top, var(--hovered-busy-dialog-button-bg-color) 80%, white 140%);
}
dialog button:disabled {
  opacity: 0.5;
}
</style>
