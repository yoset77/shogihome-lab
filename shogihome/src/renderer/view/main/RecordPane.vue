<template>
  <div ref="root" class="column record-pane">
    <div class="auto record">
      <RecordView
        :record="store.record"
        :position-counts="positionCounts"
        :operational="isRecordOperational"
        :editable="store.appState === AppState.NORMAL"
        :show-comment="showComment"
        :show-elapsed-time="showElapsedTime"
        :back-to-main-branch-label="t.backToMainBranch"
        :sub-area-toggle-label="t.book"
        :elapsed-time-toggle-label="t.elapsedTime"
        :comment-toggle-label="t.commentsAndBookmarks"
        :opacity="appSettings.enableTransparent ? appSettings.recordOpacity : 1"
        :show-top-control="showTopControl"
        :show-bottom-control="showBottomControl"
        :show-branches="showBranches"
        :auto-collapse-branch-list="autoCollapseBranchList"
        :shortcut-keys="getRecordShortcutKeys(appSettings.recordShortcutKeys)"
        :branch-list-mode="appSettings.branchListMode"
        @go-begin="store.changePly(0)"
        @go-back="store.goBack()"
        @go-forward="store.goForward()"
        @go-end="store.changePly(Number.MAX_SAFE_INTEGER)"
        @select-move="(ply) => store.changePly(ply)"
        @select-branch="(index) => store.changeBranch(index)"
        @select-next-branch="selectNextBranch"
        @select-branch-node="selectBranchNode"
        @back-to-main-branch="store.backToMainBranch()"
        @swap-with-previous-branch="store.swapWithPreviousBranch()"
        @swap-with-next-branch="store.swapWithNextBranch()"
        @swap-next-with-previous-branch="(index) => swapNextWithPreviousBranch(index)"
        @swap-next-with-next-branch="(index) => swapNextWithNextBranch(index)"
        @show-duplicate-positions="showDuplicatePositions"
        @toggle-show-elapsed-time="onToggleElapsedTime"
        @toggle-show-comment="onToggleComment"
      >
        <template #sub-area>
          <BookPanel class="full" />
        </template>
      </RecordView>
    </div>
    <div v-if="store.remoteRecordFileURL" class="fetch-button-container">
      <button class="wide" @click="store.loadRemoteRecordFile()">{{ t.fetchLatestData }}</button>
    </div>
    <DuplicatePositionsDialog
      v-if="isRecordOperational && duplicatePositionsDialog"
      :sfen="duplicatePositionsDialog"
      @select="changeNode"
      @close="duplicatePositionsDialog = ''"
    />
  </div>
</template>

<script lang="ts">
export const minWidth = 200;
</script>

<script setup lang="ts">
import { t } from "@/common/i18n";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import RecordView from "@/renderer/view/primitive/RecordView.vue";
import { useStore } from "@/renderer/store";
import { AppState } from "@/common/control/state.js";
import {
  installHotKeyForMainWindow,
  uninstallHotKeyForMainWindow,
} from "@/renderer/devices/hotkey";
import { useAppSettings } from "@/renderer/store/settings";
import BookPanel from "./BookPanel.vue";
import { getRecordShortcutKeys } from "@/renderer/view/primitive/board/shortcut";
import DuplicatePositionsDialog from "@/renderer/view/dialog/DuplicatePositionsDialog.vue";
import { ImmutableNode } from "tsshogi";

defineProps({
  showElapsedTime: {
    type: Boolean,
    required: false,
  },
  showComment: {
    type: Boolean,
    required: false,
  },
  showTopControl: {
    type: Boolean,
    required: false,
    default: true,
  },
  showBottomControl: {
    type: Boolean,
    required: false,
    default: true,
  },
  showBranches: {
    type: Boolean,
    required: false,
    default: true,
  },
  autoCollapseBranchList: {
    type: Boolean,
    required: false,
    default: false,
  },
});

const store = useStore();
const appSettings = useAppSettings();
const root = ref();
const duplicatePositionsDialog = ref("");

onMounted(() => {
  installHotKeyForMainWindow(root.value);
});

onBeforeUnmount(() => {
  uninstallHotKeyForMainWindow(root.value);
});

const positionCounts = computed(() =>
  appSettings.liveDuplicatePositionDetection ? store.positionCounts : undefined,
);
const isRecordOperational = computed(() => store.appState === AppState.NORMAL);

const showDuplicatePositions = (sfen: string) => {
  duplicatePositionsDialog.value = sfen;
};

const selectNextBranch = (index: number) => {
  store.goForward();
  store.changeBranch(index);
};

const selectBranchNode = (node: ImmutableNode) => {
  store.changeNode(node);
};

const swapNextWithPreviousBranch = (index: number) => {
  store.goForward();
  store.changeBranch(index);
  store.swapWithPreviousBranch();
  store.goBack();
};

const swapNextWithNextBranch = (index: number) => {
  store.goForward();
  store.changeBranch(index);
  store.swapWithNextBranch();
  store.goBack();
};

const changeNode = (node: ImmutableNode) => {
  store.changeNode(node);
  duplicatePositionsDialog.value = "";
};

const onToggleElapsedTime = (enabled: boolean) => {
  appSettings.updateAppSettings({
    showElapsedTimeInRecordView: enabled,
  });
};

const onToggleComment = (enabled: boolean) => {
  if (store.updateGameViewSettings({ showCommentInRecordView: enabled })) return;
  appSettings.updateAppSettings({
    showCommentInRecordView: enabled,
  });
};
</script>

<style scoped>
.record-pane {
  box-sizing: border-box;
}
.record {
  width: 100%;
  min-height: 0;
}
.fetch-button-container {
  width: 100%;
  padding: 0 5px;
  box-sizing: border-box;
}
button.wide {
  width: 100%;
}
</style>
