<template>
  <div class="dialog-mask" @click.self="onClose">
    <dialog ref="dialog" class="mobile-dialog">
      <div class="title">{{ t.game }}</div>

      <div v-if="initialized" class="content">
        <!-- Section: Start Position -->
        <div class="section">
          <div class="section-header">{{ t.startPosition }}</div>
          <div class="section-body selector-container">
            <HorizontalSelector
              :value="settings.startPosition"
              :items="[
                { value: InitialPositionType.STANDARD, label: t.noHandicap },
                { value: 'current', label: t.currentPosition },
                { value: 'list', label: t.positionList },
              ]"
              :height="36"
              @update:value="
                settings.startPosition = $event as InitialPositionType | 'current' | 'list'
              "
            />
          </div>
          <!-- SFEN File Selection -->
          <div v-show="settings.startPosition === 'list'" class="form-item">
            <div class="form-item-value full-width" style="margin-left: 0">
              <DropdownList
                :value="settings.startPositionListFile"
                :items="sfenFileList"
                @update:value="settings.startPositionListFile = $event"
              />
            </div>
          </div>
          <div v-show="settings.startPosition === 'list'" class="form-item list-options">
            <div class="list-option">
              <ToggleButton v-model:value="settings.startPositionListShuffle" />
              <div class="form-item-small-label">{{ t.shuffle }}</div>
            </div>
            <div class="list-option">
              <ToggleButton v-model:value="settings.startPositionListPlyEnabled" />
              <div class="form-item-small-label">{{ t.plyPrefix }}</div>
              <input
                v-model.number="settings.startPositionListPly"
                class="number small"
                type="number"
                min="1"
                step="1"
                :disabled="!settings.startPositionListPlyEnabled"
              />
              <div class="form-item-small-label">{{ t.plySuffix }}</div>
            </div>
          </div>
        </div>

        <!-- Section: Sente (Black) -->
        <div class="form-group section">
          <div class="section-header">
            <span class="role">{{ t.sente }}</span>
          </div>
          <div class="section-body">
            <MobilePlayerSetting
              v-model:player-uri="settings.black.uri"
              v-model:player-name="settings.black.name"
              v-model:time-limit="settings.blackTime"
              v-model:extra-book="blackExtraBook"
              :book-file-list="bookFileList"
            />
          </div>
        </div>

        <!-- Swap Button -->
        <div class="swap-container">
          <button class="swap-btn" @click="onSwapColor">
            <Icon :icon="IconType.SWAP" />
            <span>{{ t.swapSenteGote }}</span>
          </button>
        </div>

        <!-- Section: Gote (White) -->
        <div class="form-group section">
          <div class="section-header">
            <span class="role">{{ t.gote }}</span>
          </div>
          <div class="section-body">
            <MobilePlayerSetting
              v-model:player-uri="settings.white.uri"
              v-model:player-name="settings.white.name"
              v-model:time-limit="settings.whiteTime"
              v-model:extra-book="whiteExtraBook"
              :book-file-list="bookFileList"
            />
          </div>
        </div>

        <!-- Section: Settings -->
        <div class="section">
          <div class="section-header">{{ t.settings }}</div>
          <div class="section-body">
            <!-- Max Moves -->
            <div class="form-item">
              <div class="form-item-label">{{ t.maxMoves }}</div>
              <input v-model.number="settings.maxMoves" class="number" type="number" min="1" />
            </div>
            <!-- Game Repetition -->
            <div v-if="canStartInBackground" class="form-item">
              <label class="form-item-label" for="mobile-game-repeat">{{ t.gameRepetition }}</label>
              <input
                id="mobile-game-repeat"
                v-model.number="settings.repeat"
                class="number"
                type="number"
                min="1"
              />
            </div>
            <div v-if="canStartInBackground" class="form-item">
              <label class="form-item-label" for="mobile-game-parallelism">{{
                t.parallelism
              }}</label>
              <input
                id="mobile-game-parallelism"
                v-model.number="settings.parallelism"
                class="number"
                type="number"
                min="1"
                :max="MAX_GAME_PARALLELISM"
                step="1"
              />
            </div>
            <p v-if="parallelGame" class="note">{{ t.parallelGameNote }}</p>
            <!-- Jishogi Rule -->
            <div class="form-item">
              <div class="form-item-label">{{ t.jishogi }}</div>
              <div class="form-item-value full-width">
                <DropdownList
                  :value="settings.jishogiRule"
                  :items="jishogiRuleItems"
                  @update:value="settings.jishogiRule = $event as JishogiRule"
                />
              </div>
            </div>
            <!-- Swap Players -->
            <div v-if="canStartInBackground" class="form-item">
              <div class="form-item-label">{{ t.swapTurnWhenGameRepetition }}</div>
              <ToggleButton v-model:value="settings.swapPlayers" />
            </div>
            <!-- Auto Save -->
            <div class="form-item">
              <div class="form-item-label">{{ t.saveRecordAutomatically }}</div>
              <ToggleButton v-model:value="settings.enableAutoSave" />
            </div>
            <div class="form-item">
              <GameSaveDirectory
                v-model:value="settings.autoSaveDirectory"
                :disabled="!settings.enableAutoSave"
              />
            </div>
            <div v-if="canStartInBackground" class="form-item">
              <div class="form-item-label">{{ t.jobsBackground }}</div>
              <ToggleButton v-model:value="background" :disabled="parallelGame" />
            </div>
          </div>
        </div>
      </div>

      <div class="main-buttons">
        <button class="start" :disabled="!isValid" @click="onStart">
          {{ t.startGame }}
        </button>
        <button class="cancel" @click="onClose">
          {{ t.cancel }}
        </button>
      </div>
    </dialog>
  </div>
</template>

<script setup lang="ts">
import { t } from "@/common/i18n";
import { LogLevel } from "@/common/log";
import {
  TimeLimitSettings,
  JishogiRule,
  validateGameSettings,
  MAX_GAME_PARALLELISM,
} from "@/common/settings/game";
import Icon from "@/renderer/view/primitive/Icon.vue";
import HorizontalSelector from "@/renderer/view/primitive/HorizontalSelector.vue";
import { IconType } from "@/renderer/assets/icons";
import { installHotKeyForDialog, uninstallHotKeyForDialog } from "@/renderer/devices/hotkey";
import { showModalDialog } from "@/renderer/helpers/dialog";
import { useStore } from "@/renderer/store";
import { InitialPositionType } from "tsshogi";
import { onBeforeUnmount, onMounted, ref, reactive, computed, watch } from "vue";
import { useLanStore } from "@/renderer/store/lan";
import { useErrorStore } from "@/renderer/store/error";
import MobilePlayerSetting from "./MobilePlayerSetting.vue";
import ToggleButton from "@/renderer/view/primitive/ToggleButton.vue";
import api from "@/renderer/ipc/api";
import GameSaveDirectory from "@/renderer/view/dialog/GameSaveDirectory.vue";
import * as uri from "@/common/uri";
import DropdownList from "@/renderer/view/primitive/DropdownList.vue";
import {
  USIEngineExtraBookConfig,
  emptyUSIEngine,
  emptyUSIEngineExtraBookConfig,
  normalizeUSIEngineExtraBookConfig,
} from "@/common/settings/usi";
import { PlayerSettings } from "@/common/settings/player";

const store = useStore();
const dialog = ref();
const lanStore = useLanStore();
const initialized = ref(false);
const background = ref(false);

const settings = reactive({
  black: { uri: uri.ES_HUMAN, name: t.human, usi: undefined } as PlayerSettings,
  white: {
    uri: uri.ES_HUMAN,
    name: t.human,
    usi: undefined,
  } as PlayerSettings,
  blackTime: { timeSeconds: 600, byoyomi: 30, increment: 0 } as TimeLimitSettings,
  whiteTime: { timeSeconds: 600, byoyomi: 30, increment: 0 } as TimeLimitSettings,
  startPosition: InitialPositionType.STANDARD as InitialPositionType | "current" | "list",
  startPositionListFile: "",
  startPositionListShuffle: false,
  startPositionListPlyEnabled: false,
  startPositionListPly: 1,
  maxMoves: 1000,
  repeat: 1,
  parallelism: 1,
  swapPlayers: false,
  jishogiRule: JishogiRule.GENERAL27,
  enableAutoSave: false,
  autoSaveDirectory: "",
});

const blackExtraBook = ref<USIEngineExtraBookConfig>(emptyUSIEngineExtraBookConfig());
const isEnginePlayer = (playerURI: string) => uri.isLanEngineURI(playerURI);
const canStartInBackground = computed(
  () => isEnginePlayer(settings.black.uri) && isEnginePlayer(settings.white.uri),
);
const parallelGame = computed(() => canStartInBackground.value && settings.parallelism > 1);
// Parallel games run only in the background; restore the user's choice otherwise.
let userBackground = background.value;
watch(
  parallelGame,
  (value) => {
    if (value) {
      userBackground = background.value;
      background.value = true;
    } else {
      background.value = userBackground;
    }
  },
  { immediate: true },
);
watch(canStartInBackground, (available) => {
  if (!available) background.value = false;
});
const whiteExtraBook = ref<USIEngineExtraBookConfig>(emptyUSIEngineExtraBookConfig());
const sfenFileList = ref<{ label: string; value: string }[]>([]);
const bookFileList = ref<{ label: string; value: string }[]>([]);

const jishogiRuleItems = computed(() => [
  { value: JishogiRule.NONE, label: t.none },
  { value: JishogiRule.GENERAL24, label: t.rule24 },
  { value: JishogiRule.GENERAL27, label: t.rule27 },
  { value: JishogiRule.TRY, label: t.tryRule },
]);

const emit = defineEmits<{
  close: [];
}>();

const onClose = () => {
  emit("close");
};

const loadSFENFileList = async () => {
  try {
    const kifuFiles = await api.listServerPosition();
    sfenFileList.value = kifuFiles.map((f) => ({ label: f, value: "server://" + f }));
  } catch (e) {
    api.log(LogLevel.WARN, `Failed to load SFEN file list: ${String(e)}`);
    sfenFileList.value = [];
  }
};

const loadBookFileList = async () => {
  try {
    const bookFiles = await api.listServerBook();
    bookFileList.value = bookFiles.map((f) => ({ label: f, value: "server://" + f }));
  } catch (e) {
    api.log(LogLevel.WARN, `Failed to load book file list: ${String(e)}`);
    bookFileList.value = [];
  }
};

onMounted(async () => {
  showModalDialog(dialog.value, onClose);
  installHotKeyForDialog(dialog.value);

  try {
    const saved = await api.loadGameSettings();
    settings.black = { ...saved.black };
    settings.white = { ...saved.white };
    settings.blackTime = { ...saved.timeLimit };
    settings.whiteTime = { ...(saved.whiteTimeLimit || saved.timeLimit) };
    settings.startPosition = saved.startPosition;
    settings.startPositionListFile = saved.startPositionListFile || "";
    settings.startPositionListShuffle = saved.startPositionListOrder === "shuffle";
    settings.startPositionListPlyEnabled = saved.startPositionListPly !== undefined;
    settings.startPositionListPly = saved.startPositionListPly ?? 1;
    settings.maxMoves = saved.maxMoves || 1000;
    settings.repeat = saved.repeat || 1;
    settings.parallelism = saved.parallelism ?? 1;
    settings.swapPlayers = saved.swapPlayers || false;
    settings.jishogiRule = saved.jishogiRule || JishogiRule.GENERAL27;
    settings.enableAutoSave = saved.enableAutoSave;
    settings.autoSaveDirectory = saved.autoSaveDirectory;

    if (saved.black.usi?.extraBook) {
      blackExtraBook.value = normalizeUSIEngineExtraBookConfig(saved.black.usi.extraBook);
    }
    if (saved.white.usi?.extraBook) {
      whiteExtraBook.value = normalizeUSIEngineExtraBookConfig(saved.white.usi.extraBook);
    }

    initialized.value = true;
  } catch (e) {
    api.log(LogLevel.ERROR, `Failed to load game settings: ${String(e)}`);
    initialized.value = true;
  }

  await Promise.all([loadSFENFileList(), loadBookFileList()]);

  if (lanStore.status.value === "disconnected") {
    lanStore.fetchEngineList().catch((e) => {
      api.log(LogLevel.ERROR, `Failed to connect to engine server: ${String(e)}`);
    });
  }
});

onBeforeUnmount(() => {
  uninstallHotKeyForDialog(dialog.value);
});

const onSwapColor = () => {
  const tmpBlack = { ...settings.black };
  const tmpBlackTime = { ...settings.blackTime };
  const tmpBlackExtraBook = { ...blackExtraBook.value };
  settings.black = { ...settings.white };
  settings.blackTime = { ...settings.whiteTime };
  blackExtraBook.value = { ...whiteExtraBook.value };
  settings.white = tmpBlack;
  settings.whiteTime = tmpBlackTime;
  whiteExtraBook.value = tmpBlackExtraBook;
};

const isValid = computed(() => {
  return settings.black.uri && settings.white.uri;
});

const onStart = async () => {
  const black = { ...settings.black };
  if (uri.isLanEngineURI(black.uri)) {
    black.usi = {
      ...(black.usi || emptyUSIEngine()),
      extraBook: { ...blackExtraBook.value },
    };
  }
  const white = { ...settings.white };
  if (uri.isLanEngineURI(white.uri)) {
    white.usi = {
      ...(white.usi || emptyUSIEngine()),
      extraBook: { ...whiteExtraBook.value },
    };
  }

  const newSettings = {
    ...store.gameSettings,
    black,
    white,
    timeLimit: { ...settings.blackTime },
    whiteTimeLimit: { ...settings.whiteTime },
    startPosition: settings.startPosition,
    startPositionListFile: settings.startPositionListFile,
    startPositionListOrder: settings.startPositionListShuffle
      ? ("shuffle" as const)
      : ("sequential" as const),
    startPositionListPly: settings.startPositionListPlyEnabled
      ? settings.startPositionListPly
      : undefined,
    maxMoves: settings.maxMoves,
    repeat: canStartInBackground.value ? settings.repeat : 1,
    parallelism: canStartInBackground.value ? settings.parallelism : 1,
    swapPlayers: settings.swapPlayers,
    jishogiRule: settings.jishogiRule,
    enableAutoSave: settings.enableAutoSave,
    autoSaveDirectory: settings.autoSaveDirectory,
  };

  const err = validateGameSettings(newSettings);
  if (err) {
    useErrorStore().add(err);
    return;
  }

  try {
    await api.saveGameSettings(newSettings);
    store.startGame(
      newSettings,
      (background.value || parallelGame.value) && canStartInBackground.value,
    );
    emit("close");
  } catch (e) {
    api.log(LogLevel.ERROR, `Failed to save game settings: ${String(e)}`);
    store.startGame(
      newSettings,
      (background.value || parallelGame.value) && canStartInBackground.value,
    );
    emit("close");
  }
};
</script>

<style scoped>
.dialog-mask {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100dvh;
  background-color: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
}
.mobile-dialog {
  width: 92vw;
  max-height: 80dvh;
  border: 1px solid var(--dialog-border-color);
  border-radius: 4px;
  padding: 0;
  display: flex;
  flex-direction: column;
  background-color: var(--dialog-bg-color);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.4);
  color: var(--dialog-color);
}
.title {
  font-size: 1.1em;
  font-weight: bold;
  padding: 12px;
  text-align: center;
  border-bottom: 1px solid var(--text-separator-color);
}
.content {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
}
.section {
  margin-bottom: 10px;
}
.section-header {
  padding: 5px 10px;
  font-weight: bold;
  font-size: 0.95em;
}
.section-body {
  padding: 0 5px;
}
.form-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 5px;
  padding: 0 10px;
}
.form-item-label {
  font-size: 0.85em;
  color: var(--text-color);
  flex: 1;
  margin-right: 10px;
  line-height: 1.2;
  text-align: left;
}
.form-item-small-label {
  font-size: 0.85em;
  margin: 0 4px;
}
.list-options {
  justify-content: flex-start;
  gap: 32px;
}
.list-option {
  display: flex;
  align-items: center;
}
.form-item-value.full-width {
  flex: 1;
  margin-left: 10px;
  min-width: 0;
}
input.number {
  text-align: right;
  width: 80px;
}
input.number.small {
  width: 60px;
}
.selector-container {
  padding: 5px;
  display: flex;
  justify-content: center;
}
.form-group {
  border: 1px dashed var(--text-dashed-separator-color);
  border-radius: 10px;
  padding: 10px;
  margin: 5px 0;
}
.swap-container {
  display: flex;
  justify-content: center;
  margin: 5px 0;
  position: relative;
  z-index: 1;
}
.swap-btn {
  padding: 4px 15px;
  font-size: 0.85em;
  background-color: var(--button-bg-color);
  border: 1px solid var(--dialog-border-color);
  color: var(--control-button-color);
  display: flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}
.swap-btn:active {
  background-color: var(--active-bg-color);
}
.main-buttons {
  display: flex;
  padding: 10px;
  gap: 10px;
  border-top: 1px solid var(--text-separator-color);
}
.main-buttons button {
  flex: 1;
  padding: 12px;
  font-size: 1em;
  font-weight: bold;
  border: 1px solid var(--dialog-border-color);
  background-color: var(--control-button-bg-color);
  color: var(--control-button-color);
  border-radius: 0;
  cursor: pointer;
}
.main-buttons button.start {
  background-color: var(--pushed-selector-bg-color);
  color: var(--pushed-selector-color);
}
.main-buttons button:active:not(:disabled) {
  opacity: 0.8;
}
.main-buttons button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
</style>
