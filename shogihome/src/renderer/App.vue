<template>
  <div class="root full" :class="[appSettings.thema, dialogPosition, dialogBackdrop]">
    <!-- Main Contents -->
    <MobileLayout v-if="isMobileWebApp()" />
    <StandardLayout v-else class="full" />

    <ToastMessage />
    <PwaUpdateNotice />
    <!-- Dialogs -->
    <BusyMessage
      v-if="busyState.isBusy"
      :engine-startup="store.engineStartupState"
      @cancel="store.cancelEngineStartup()"
    />
    <InfoMessage v-if="messageStore.hasMessage" />
    <PuzzleResultDialog v-if="store.puzzleResult" />
    <ErrorMessage v-if="errorStore.hasError" />
    <ConfirmDialog v-if="confirmation.message" />
    <template v-if="store.appState === AppState.GAME_DIALOG">
      <MobileGameMenu v-if="isMobileWebApp()" @close="store.destroyModalDialog()" />
      <GameDialog v-else />
    </template>
    <AnalysisDialog v-if="store.appState === AppState.ANALYSIS_DIALOG" />
    <JobsDialog v-if="store.isJobsDialogVisible" />
    <MateSearchDialog v-if="store.appState === AppState.MATE_SEARCH_DIALOG" />
    <RecordFileHistoryDialog v-if="store.appState === AppState.RECORD_FILE_HISTORY_DIALOG" />
    <PositionImageExportDialog v-if="store.appState === AppState.EXPORT_POSITION_IMAGE_DIALOG" />
    <AppSettingsDialog v-if="store.isAppSettingsDialogVisible" />
    <ElapsedTimeChartDialog v-if="store.appState === AppState.ELAPSED_TIME_CHART_DIALOG" />
    <AnalysisDBManagerDialog v-if="store.isAnalysisDBManagerDialogVisible" />
    <PasteDialog v-if="store.appState === AppState.PASTE_DIALOG" />
    <LoadRemoteFileDialog v-if="store.appState === AppState.LOAD_REMOTE_FILE_DIALOG" />
    <ShareDialog v-if="store.appState === AppState.SHARE_DIALOG" />
    <AddBookMovesDialog v-if="store.appState === AppState.ADD_BOOK_MOVES_DIALOG" />
    <ServerKifuDialog v-if="store.appState === AppState.SERVER_KIFU_DIALOG" />
    <ServerFileManageDialog v-if="store.appState === AppState.SERVER_FILE_MANAGEMENT_DIALOG" />
    <KifuPreviewDialog
      v-if="store.kifuPreview"
      :path="store.kifuPreview.path"
      :matched-ply="store.kifuPreview.matchedPly"
      :matched-sfen="store.kifuPreview.matchedSfen"
      :targets="store.kifuPreview.targets"
      :target-index="store.kifuPreview.targetIndex"
      @close="store.closeKifuPreviewDialog()"
      @open="store.openKifuPreviewRecord()"
      @previous="store.moveKifuPreview(-1)"
      @next="store.moveKifuPreview(1)"
    />
    <BookSelectDialog v-if="store.appState === AppState.BOOK_SELECT_DIALOG" />
    <DuplicatePositionsDialog
      v-if="store.appState === AppState.DUPLICATE_POSITIONS_DIALOG"
      :sfen="store.duplicatePositionsSFEN"
      @select="(node) => store.changeNode(node)"
      @close="store.destroyModalDialog()"
    />
    <SearchDuplicatePositionsDialog
      v-if="store.appState === AppState.SEARCH_DUPLICATE_POSITIONS_DIALOG"
    />
    <VisionScanDialog v-if="store.appState === AppState.VISION_SCAN_DIALOG" />
    <VisionPositionEditDialog
      v-if="store.appState === AppState.VISION_POSITION_EDIT_DIALOG && store.visionEditSession"
      :session="store.visionEditSession"
    />
    <PositionEditingDialog v-if="store.appState === AppState.POSITION_EDITING_DIALOG" />
    <ResearchDialog v-if="store.researchState === ResearchState.STARTUP_DIALOG" />
    <PVPreviewDialog
      v-if="store.pvPreview && !isMobileWebApp()"
      :position="store.pvPreview.position"
      :name="store.pvPreview.engineName"
      :multi-pv="store.pvPreview.multiPV"
      :depth="store.pvPreview.depth"
      :selective-depth="store.pvPreview.selectiveDepth"
      :score="store.pvPreview.score"
      :mate="store.pvPreview.mate"
      :lower-bound="store.pvPreview.lowerBound"
      :upper-bound="store.pvPreview.upperBound"
      :pv="store.pvPreview.pv"
      :pv-end="store.pvPreview.pvEnd"
      @close="store.closePVPreviewDialog()"
    />
    <PVPreviewDialogMobile
      v-if="store.pvPreview && isMobileWebApp()"
      :position="store.pvPreview.position"
      :name="store.pvPreview.engineName"
      :multi-pv="store.pvPreview.multiPV"
      :depth="store.pvPreview.depth"
      :selective-depth="store.pvPreview.selectiveDepth"
      :time-ms="store.pvPreview.timeMs"
      :nodes="store.pvPreview.nodes"
      :score="store.pvPreview.score"
      :mate="store.pvPreview.mate"
      :lower-bound="store.pvPreview.lowerBound"
      :upper-bound="store.pvPreview.upperBound"
      :pv="store.pvPreview.pv"
      :pv-end="store.pvPreview.pvEnd"
      @close="store.closePVPreviewDialog()"
    />
    <FileSaveDialog
      v-if="fileSave.options"
      :key="fileSave.id"
      :options="fileSave.options"
      @select="fileSave.finish($event)"
      @cancel="fileSave.finish()"
      @overwrite="fileSave.finishOverwrite()"
    />
    <!-- PCブラウザの場合のみライセンスへの遷移が無いので、画面の隅にボタンを表示する。 -->
    <button v-if="!isMobileWebApp()" class="copyright" @click="openCopyright">&copy;</button>
    <!-- copy/paste イベントを拾えない問題があるので隠しボタンを置いて google/hotkey でイベントを受け取る。 -->
    <!-- https://github.com/sunfish-shogi/shogihome/issues/1114 -->
    <div ref="clipboard" hidden>
      <button data-hotkey="Mod+c" @click="onCopy"></button>
      <button data-hotkey="Mod+v" @click="onPaste"></button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import StandardLayout from "@/renderer/view/main/StandardLayout.vue";
import GameDialog from "@/renderer/view/dialog/GameDialog.vue";
import MobileGameMenu from "@/renderer/view/menu/MobileGameMenu.vue";
import ResearchDialog from "@/renderer/view/dialog/ResearchDialog.vue";
import PositionImageExportDialog from "@/renderer/view/dialog/PositionImageExportDialog.vue";
import AppSettingsDialog from "@/renderer/view/dialog/AppSettingsDialog.vue";
import ElapsedTimeChartDialog from "@/renderer/view/dialog/ElapsedTimeChartDialog.vue";
import AnalysisDBManagerDialog from "@/renderer/view/dialog/AnalysisDBManagerDialog.vue";
import PasteDialog from "@/renderer/view/dialog/PasteDialog.vue";
import BusyMessage from "@/renderer/view/dialog/BusyMessage.vue";
import ConfirmDialog from "@/renderer/view/dialog/ConfirmDialog.vue";
import InfoMessage from "@/renderer/view/dialog/InfoMessage.vue";
import PuzzleResultDialog from "@/renderer/view/dialog/PuzzleResultDialog.vue";
import ErrorMessage from "@/renderer/view/dialog/ErrorMessage.vue";
import { useStore } from "@/renderer/store";
import { AppState, ResearchState } from "@/common/control/state.js";
import AnalysisDialog from "@/renderer/view/dialog/AnalysisDialog.vue";
import JobsDialog from "@/renderer/view/dialog/JobsDialog.vue";
import { useAppSettings } from "./store/settings";
import { Thema } from "@/common/settings/app";
import MateSearchDialog from "./view/dialog/MateSearchDialog.vue";
import PVPreviewDialog from "./view/dialog/PVPreviewDialog.vue";
import PVPreviewDialogMobile from "./view/dialog/PVPreviewDialogMobile.vue";
import RecordFileHistoryDialog from "./view/dialog/RecordFileHistoryDialog.vue";
import PositionEditingDialog from "./view/dialog/PositionEditingDialog.vue";
import LoadRemoteFileDialog from "./view/dialog/LoadRemoteFileDialog.vue";
import ShareDialog from "./view/dialog/ShareDialog.vue";
import AddBookMovesDialog from "./view/dialog/AddBookMovesDialog.vue";
import ServerKifuDialog from "./view/dialog/ServerKifuDialog.vue";
import ServerFileManageDialog from "./view/dialog/ServerFileManageDialog.vue";
import KifuPreviewDialog from "./view/dialog/KifuPreviewDialog.vue";
import BookSelectDialog from "./view/dialog/BookSelectDialog.vue";
import DuplicatePositionsDialog from "./view/dialog/DuplicatePositionsDialog.vue";
import SearchDuplicatePositionsDialog from "./view/dialog/SearchDuplicatePositionsDialog.vue";
import VisionScanDialog from "./view/dialog/VisionScanDialog.vue";
import VisionPositionEditDialog from "./view/dialog/VisionPositionEditDialog.vue";
import { useBusyState } from "./store/busy";
import { useMessageStore } from "./store/message";
import { useErrorStore } from "./store/error";
import { useConfirmationStore } from "./store/confirm";
import MobileLayout from "./view/main/MobileLayout.vue";
import { isMobileWebApp } from "./ipc/api";
import { openCopyright } from "./helpers/copyright";
import { installHotKeyForMainWindow } from "./devices/hotkey";
import ToastMessage from "./view/toast/ToastMessage.vue";
import PwaUpdateNotice from "./view/overlay/PwaUpdateNotice.vue";
import FileSaveDialog from "./view/dialog/FileSaveDialog.vue";
import { useFileSaveStore } from "./store/fileSave";

const clipboard = ref();
const appSettings = useAppSettings();
const store = useStore();
const messageStore = useMessageStore();
const errorStore = useErrorStore();
const busyState = useBusyState();
const fileSave = useFileSaveStore();

const themeColors: { [key in Thema]: string } = {
  [Thema.STANDARD]: "#6d8a6d",
  [Thema.CHERRY_BLOSSOM]: "#efc4c4",
  [Thema.AUTUMN]: "#dbb579",
  [Thema.SNOW]: "#e9e8ef",
  [Thema.CLASSIC]: "#c2c5cc",
  [Thema.BEIGE]: "#dbc8ad",
  [Thema.DARK_GREEN]: "#293737",
  [Thema.DARK]: "#000000",
};

watch(
  () => appSettings.thema,
  (thema: Thema) => {
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      document.head.appendChild(meta);
    }
    meta.setAttribute("content", themeColors[thema]);
  },
  { immediate: true },
);

const confirmation = useConfirmationStore();

const onCopy = () => {
  store.copyRecordKIF();
};

const onPaste = () => {
  store.showPasteDialog();
};

const onDragOver = (event: DragEvent) => {
  event.preventDefault();
};

const onDrop = (event: DragEvent) => {
  event.preventDefault();
  if (fileSave.options) return;
  const file = event.dataTransfer?.files[0];
  if (file) {
    void store.openRecord(file);
  }
};

onMounted(() => {
  installHotKeyForMainWindow(clipboard.value);
  document.body.addEventListener("dragover", onDragOver);
  document.body.addEventListener("drop", onDrop);
});

onBeforeUnmount(() => {
  document.body.removeEventListener("dragover", onDragOver);
  document.body.removeEventListener("drop", onDrop);
  fileSave.finish();
});

const dialogPosition = "dialog-position-center";
const dialogBackdrop = "dialog-backdrop";
</script>

<style>
html,
body,
#app {
  height: 100vh; /* Fallback for browsers that do not support dvh */
  height: 100dvh;
  margin: 0;
  padding: 0;
  overflow: hidden;
}
</style>

<style scoped>
.root {
  color: var(--main-color);
  background-color: var(--main-bg-color);
}
button.copyright {
  display: inline-block;
  position: absolute;
  z-index: 1000;
  right: 0;
  bottom: 0;
  height: 30px;
  width: 30px;
  font-size: 100%;
}
</style>
