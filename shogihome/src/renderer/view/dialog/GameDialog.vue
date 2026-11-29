<template>
  <DialogFrame @cancel="onCancel">
    <div class="title">{{ t.game }}</div>
    <div class="form-group full-column">
      <div class="row regular-interval">
        <div class="half-column">
          <div class="top-label">{{ t.senteOrShitate }}</div>
          <PlayerSelector
            v-model:player-uri="blackPlayerURI"
            :contains-human="true"
            engine-type="game"
          />
          <div v-if="isBlackEngine" class="form-item extra-book">
            <div class="row center">
              <div class="form-item-label">{{ t.book }}</div>
              <ToggleButton v-model:value="blackExtraBook.enabled" />
            </div>
            <div v-if="blackExtraBook.enabled" class="form-item additional book-file-row">
              <DropdownList
                :value="blackExtraBook.filePath"
                :items="bookFileList"
                @update:value="(val: string) => (blackExtraBook.filePath = val)"
              />
              <button class="book-settings-btn" @click="openBlackBookSettings">
                {{ t.settings }}
              </button>
            </div>
          </div>
        </div>
        <div class="half-column">
          <div class="top-label">{{ t.goteOrUwate }}</div>
          <PlayerSelector
            v-if="whitePlayerURI"
            v-model:player-uri="whitePlayerURI"
            :contains-human="true"
            engine-type="game"
          />
          <div v-if="isWhiteEngine" class="form-item extra-book">
            <div class="row center">
              <div class="form-item-label">{{ t.book }}</div>
              <ToggleButton v-model:value="whiteExtraBook.enabled" />
            </div>
            <div v-if="whiteExtraBook.enabled" class="form-item additional book-file-row">
              <DropdownList
                :value="whiteExtraBook.filePath"
                :items="bookFileList"
                @update:value="(val: string) => (whiteExtraBook.filePath = val)"
              />
              <button class="book-settings-btn" @click="openWhiteBookSettings">
                {{ t.settings }}
              </button>
            </div>
          </div>
        </div>
      </div>
      <div class="row regular-interval">
        <div class="half-column">
          <div class="form-item">
            <div class="form-item-label">{{ t.allottedTime }}</div>
            <input v-model.number="hours" class="time" type="number" min="0" max="99" step="1" />
            <div class="form-item-small-label">{{ t.hoursSuffix }}</div>
            <input v-model.number="minutes" class="time" type="number" min="0" max="59" step="1" />
            <div class="form-item-small-label">{{ t.minutesSuffix }}</div>
          </div>
          <div class="form-item">
            <label class="form-item-label" for="game-byoyomi">{{ t.byoyomi }}</label>
            <input
              id="game-byoyomi"
              v-model.number="byoyomi"
              class="time"
              type="number"
              min="0"
              max="60"
              step="1"
              @input="byoyomi > 0 && (increment = 0)"
            />
            <div class="form-item-small-label">{{ t.secondsSuffix }}</div>
          </div>
          <div class="form-item">
            <label class="form-item-label" for="game-increment">{{ t.increments }}</label>
            <input
              id="game-increment"
              v-model.number="increment"
              class="time"
              type="number"
              min="0"
              max="99"
              step="1"
              @input="increment > 0 && (byoyomi = 0)"
            />
            <div class="form-item-small-label">{{ t.secondsSuffix }}</div>
          </div>
          <div class="form-item">
            <ToggleButton
              v-model:value="gameSettings.enableEngineTimeout"
              :label="t.enableEngineTimeout"
            />
          </div>
        </div>
        <div class="half-column">
          <div class="form-item">
            <div class="form-item-label">{{ t.allottedTime }}</div>
            <input
              v-model.number="whiteHours"
              class="time"
              type="number"
              min="0"
              max="99"
              step="1"
              :disabled="!setDifferentTime"
            />
            <div class="form-item-small-label">{{ t.hoursSuffix }}</div>
            <input
              v-model.number="whiteMinutes"
              class="time"
              type="number"
              min="0"
              max="59"
              step="1"
              :disabled="!setDifferentTime"
            />
            <div class="form-item-small-label">{{ t.minutesSuffix }}</div>
          </div>
          <div class="form-item">
            <label class="form-item-label" for="game-white-byoyomi">{{ t.byoyomi }}</label>
            <input
              id="game-white-byoyomi"
              v-model.number="whiteByoyomi"
              class="time"
              type="number"
              min="0"
              max="60"
              step="1"
              :disabled="!setDifferentTime"
              @input="whiteByoyomi > 0 && (whiteIncrement = 0)"
            />
            <div class="form-item-small-label">{{ t.secondsSuffix }}</div>
          </div>
          <div class="form-item">
            <label class="form-item-label" for="game-white-increment">{{ t.increments }}</label>
            <input
              id="game-white-increment"
              v-model.number="whiteIncrement"
              class="time"
              type="number"
              min="0"
              max="99"
              step="1"
              :disabled="!setDifferentTime"
              @input="whiteIncrement > 0 && (whiteByoyomi = 0)"
            />
            <div class="form-item-small-label">{{ t.secondsSuffix }}</div>
          </div>
          <div class="form-item">
            <ToggleButton v-model:value="setDifferentTime" :label="t.setDifferentTimeForGote" />
          </div>
        </div>
      </div>
      <div class="players-control">
        <button @click="onSwapColor">
          <Icon :icon="IconType.SWAP_H" />
          <span>{{ t.swapSenteGote }}</span>
        </button>
      </div>
    </div>
    <div class="form-group full-column">
      <div class="row regular-interval">
        <div class="half-column">
          <div class="form-item">
            <div class="form-item-label">{{ t.startPosition }}</div>
            <select v-model="gameSettings.startPosition">
              <option value="current">{{ t.currentPosition }}</option>
              <option value="list">{{ t.positionList }}</option>
              <option :value="InitialPositionType.STANDARD">
                {{ t.noHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_LANCE">
                {{ t.lanceHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_RIGHT_LANCE">
                {{ t.rightLanceHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_BISHOP">
                {{ t.bishopHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_ROOK">
                {{ t.rookHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_ROOK_LANCE">
                {{ t.rookLanceHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_2PIECES">
                {{ t.twoPiecesHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_4PIECES">
                {{ t.fourPiecesHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_6PIECES">
                {{ t.sixPiecesHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_8PIECES">
                {{ t.eightPiecesHandicap }}
              </option>
              <option :value="InitialPositionType.HANDICAP_10PIECES">
                {{ t.tenPiecesHandicap }}
              </option>
            </select>
          </div>
          <div v-show="gameSettings.startPosition === 'list'" class="form-item">
            <DropdownList
              :value="gameSettings.startPositionListFile"
              :items="sfenFileList"
              @update:value="(val: string) => (gameSettings.startPositionListFile = val)"
            />
          </div>
          <div v-show="gameSettings.startPosition === 'list'" class="form-item">
            <ToggleButton v-model:value="startPositionListShuffle" :label="t.shuffle" />
          </div>
          <div v-show="gameSettings.startPosition === 'list'" class="form-item">
            <ToggleButton v-model:value="startPositionListPlyEnabled" />
            <div class="form-item-small-label">{{ t.plyPrefix }}</div>
            <input
              v-model.number="startPositionListPly"
              class="number small"
              type="number"
              min="1"
              step="1"
              :disabled="!startPositionListPlyEnabled"
            />
            <div class="form-item-small-label">{{ t.plySuffix }}</div>
          </div>
          <div class="form-item">
            <div class="form-item-label">{{ t.maxMoves }}</div>
            <input v-model.number="gameSettings.maxMoves" class="number" type="number" min="1" />
          </div>
          <div v-if="isBlackEngine && isWhiteEngine" class="form-item">
            <label class="form-item-label" for="game-repeat">{{ t.gameRepetition }}</label>
            <input
              id="game-repeat"
              v-model.number="gameSettings.repeat"
              class="number"
              type="number"
              min="1"
            />
          </div>
          <div v-if="isBlackEngine && isWhiteEngine" class="form-item">
            <label class="form-item-label" for="game-parallelism">{{ t.parallelism }}</label>
            <input
              id="game-parallelism"
              v-model.number="gameSettings.parallelism"
              class="number"
              type="number"
              min="1"
              :max="MAX_GAME_PARALLELISM"
              step="1"
            />
          </div>
          <div v-if="parallelGame" class="note">{{ t.parallelGameNote }}</div>
          <div class="form-item">
            <div class="form-item-label">{{ t.jishogi }}</div>
            <select v-model="gameSettings.jishogiRule">
              <option :value="JishogiRule.NONE">{{ t.none }}</option>
              <option :value="JishogiRule.GENERAL24">{{ t.rule24 }}</option>
              <option :value="JishogiRule.GENERAL27">{{ t.rule27 }}</option>
              <option :value="JishogiRule.TRY">{{ t.tryRule }}</option>
            </select>
          </div>
        </div>
        <div class="half-column">
          <div v-if="isBlackEngine && isWhiteEngine" class="form-item">
            <ToggleButton
              v-model:value="gameSettings.swapPlayers"
              :label="t.swapTurnWhenGameRepetition"
            />
          </div>
          <div class="form-item">
            <ToggleButton v-model:value="gameSettings.enableComment" :label="t.outputComments" />
          </div>
          <div class="form-item">
            <ToggleButton
              v-model:value="gameSettings.enableAutoSave"
              :label="t.saveRecordAutomatically"
            />
          </div>
          <div class="form-item">
            <GameSaveDirectory
              v-model:value="gameSettings.autoSaveDirectory"
              :disabled="!gameSettings.enableAutoSave"
            />
          </div>
          <div v-if="isHumanVsEngine" class="form-item">
            <ToggleButton
              v-model:value="gameSettings.humanIsFront"
              :label="t.adjustBoardToHumanPlayer"
            />
          </div>
          <div v-if="isBlackEngine && isWhiteEngine" class="form-item">
            <ToggleButton
              v-model:value="background"
              :label="t.jobsBackground"
              :disabled="parallelGame"
            />
          </div>
        </div>
      </div>
    </div>
    <div class="main-buttons">
      <button data-hotkey="Enter" autofocus @click="onStart()">
        {{ t.startGame }}
      </button>
      <button data-hotkey="Escape" @click="onCancel()">
        {{ t.cancel }}
      </button>
    </div>
    <ExtraBookSettingsDialog
      v-if="showBlackBookSettings"
      :config="blackExtraBook"
      @ok="onBlackBookSettingsOk"
      @cancel="showBlackBookSettings = false"
    />
    <ExtraBookSettingsDialog
      v-if="showWhiteBookSettings"
      :config="whiteExtraBook"
      @ok="onWhiteBookSettingsOk"
      @cancel="showWhiteBookSettings = false"
    />
  </DialogFrame>
</template>

<script setup lang="ts">
import { t } from "@/common/i18n";
import { LogLevel } from "@/common/log";
import {
  USIEngineExtraBookConfig,
  emptyUSIEngineExtraBookConfig,
  normalizeUSIEngineExtraBookConfig,
} from "@/common/settings/usi";
import { ref, onMounted, computed, watch } from "vue";
import api from "@/renderer/ipc/api";
import { useStore } from "@/renderer/store";
import {
  defaultGameSettings,
  MAX_GAME_PARALLELISM,
  GameSettings,
  JishogiRule,
  validateGameSettings,
} from "@/common/settings/game";
import * as uri from "@/common/uri.js";
import { IconType } from "@/renderer/assets/icons";
import Icon from "@/renderer/view/primitive/Icon.vue";
import PlayerSelector from "@/renderer/view/dialog/PlayerSelector.vue";
import { PlayerSettings } from "@/common/settings/player";
import ToggleButton from "@/renderer/view/primitive/ToggleButton.vue";
import { InitialPositionType } from "tsshogi";
import { useErrorStore } from "@/renderer/store/error";
import { useBusyState } from "@/renderer/store/busy";
import DialogFrame from "./DialogFrame.vue";
import { useLanStore } from "@/renderer/store/lan";
import DropdownList from "@/renderer/view/primitive/DropdownList.vue";
import ExtraBookSettingsDialog from "./ExtraBookSettingsDialog.vue";
import { resolveLanEngine } from "@/renderer/helpers/engine";
import GameSaveDirectory from "./GameSaveDirectory.vue";

const store = useStore();
const background = ref(false);
const busyState = useBusyState();
const hours = ref(0);
const minutes = ref(0);
const byoyomi = ref(0);
const increment = ref(0);
const whiteHours = ref(0);
const whiteMinutes = ref(0);
const whiteByoyomi = ref(0);
const whiteIncrement = ref(0);
const setDifferentTime = ref(false);
const startPositionListShuffle = ref(false);
const startPositionListPlyEnabled = ref(false);
const startPositionListPly = ref(1);
const gameSettings = ref(defaultGameSettings());
const blackPlayerURI = ref("");
const whitePlayerURI = ref("");
const blackExtraBook = ref<USIEngineExtraBookConfig>(emptyUSIEngineExtraBookConfig());
const whiteExtraBook = ref<USIEngineExtraBookConfig>(emptyUSIEngineExtraBookConfig());
const showBlackBookSettings = ref(false);
const showWhiteBookSettings = ref(false);
const lanStore = useLanStore();

const isBlackEngine = computed(() => uri.isLanEngineURI(blackPlayerURI.value));
const isWhiteEngine = computed(() => uri.isLanEngineURI(whitePlayerURI.value));
const isHumanVsEngine = computed(
  () =>
    (blackPlayerURI.value === uri.ES_HUMAN && isWhiteEngine.value) ||
    (whitePlayerURI.value === uri.ES_HUMAN && isBlackEngine.value),
);
const parallelGame = computed(
  () => isBlackEngine.value && isWhiteEngine.value && (gameSettings.value.parallelism ?? 1) > 1,
);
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
watch(
  () => isBlackEngine.value && isWhiteEngine.value,
  (available) => {
    if (!available) background.value = false;
  },
);
const sfenFileList = ref<{ label: string; value: string }[]>([]);
const bookFileList = ref<{ label: string; value: string }[]>([]);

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
  busyState.retain();
  try {
    await Promise.all([loadSFENFileList(), loadBookFileList()]);
    gameSettings.value = await api.loadGameSettings();
    blackPlayerURI.value = gameSettings.value.black.uri;
    whitePlayerURI.value = gameSettings.value.white.uri;
    blackExtraBook.value = normalizeUSIEngineExtraBookConfig(
      gameSettings.value.black.usi?.extraBook,
    );
    whiteExtraBook.value = normalizeUSIEngineExtraBookConfig(
      gameSettings.value.white.usi?.extraBook,
    );
    hours.value = Math.floor(gameSettings.value.timeLimit.timeSeconds / 3600);
    minutes.value = Math.floor(gameSettings.value.timeLimit.timeSeconds / 60) % 60;
    byoyomi.value = gameSettings.value.timeLimit.byoyomi;
    increment.value = gameSettings.value.timeLimit.increment;
    const whiteTimeLimit = gameSettings.value.whiteTimeLimit || gameSettings.value.timeLimit;
    whiteHours.value = Math.floor(whiteTimeLimit.timeSeconds / 3600);
    whiteMinutes.value = Math.floor(whiteTimeLimit.timeSeconds / 60) % 60;
    whiteByoyomi.value = whiteTimeLimit.byoyomi;
    whiteIncrement.value = whiteTimeLimit.increment;
    setDifferentTime.value = !!gameSettings.value.whiteTimeLimit;
    startPositionListShuffle.value = gameSettings.value.startPositionListOrder === "shuffle";
    startPositionListPlyEnabled.value = gameSettings.value.startPositionListPly !== undefined;
    startPositionListPly.value = gameSettings.value.startPositionListPly ?? 1;

    if (lanStore.status.value === "disconnected") {
      try {
        await lanStore.fetchEngineList();
      } catch (e) {
        api.log(LogLevel.WARN, `Failed to connect to engine server: ${String(e)}`);
      }
    }
  } catch (e) {
    useErrorStore().add(e);
    store.destroyModalDialog();
  } finally {
    busyState.release();
  }
});

const buildPlayerSettings = (
  playerURI: string,
  extraBook: USIEngineExtraBookConfig,
): PlayerSettings => {
  const engine = resolveLanEngine(playerURI, lanStore.engineList.value, "game");
  if (engine) {
    return {
      name: engine.name,
      uri: playerURI,
      usi: {
        ...engine,
        extraBook,
      },
    };
  }
  return {
    name: t.human,
    uri: playerURI,
  };
};

const onStart = () => {
  const newSettings: GameSettings = {
    ...gameSettings.value,
    repeat: isBlackEngine.value && isWhiteEngine.value ? gameSettings.value.repeat : 1,
    parallelism:
      isBlackEngine.value && isWhiteEngine.value ? (gameSettings.value.parallelism ?? 1) : 1,
    black: buildPlayerSettings(blackPlayerURI.value, blackExtraBook.value),
    white: buildPlayerSettings(whitePlayerURI.value, whiteExtraBook.value),
    timeLimit: {
      timeSeconds: (hours.value * 60 + minutes.value) * 60,
      byoyomi: byoyomi.value,
      increment: increment.value,
    },
    startPositionListOrder: startPositionListShuffle.value ? "shuffle" : "sequential",
    startPositionListPly: startPositionListPlyEnabled.value
      ? startPositionListPly.value
      : undefined,
  };
  if (setDifferentTime.value) {
    newSettings.whiteTimeLimit = {
      timeSeconds: (whiteHours.value * 60 + whiteMinutes.value) * 60,
      byoyomi: whiteByoyomi.value,
      increment: whiteIncrement.value,
    };
  } else {
    delete newSettings.whiteTimeLimit;
  }
  const error = validateGameSettings(newSettings);
  if (error) {
    useErrorStore().add(error);
  } else {
    store.startGame(
      newSettings,
      (background.value || parallelGame.value) && isBlackEngine.value && isWhiteEngine.value,
    );
  }
};

const onCancel = () => {
  store.closeModalDialog();
};

const onSwapColor = () => {
  [blackPlayerURI.value, whitePlayerURI.value] = [whitePlayerURI.value, blackPlayerURI.value];
  [blackExtraBook.value, whiteExtraBook.value] = [whiteExtraBook.value, blackExtraBook.value];
  if (setDifferentTime.value) {
    [hours.value, whiteHours.value] = [whiteHours.value, hours.value];
    [minutes.value, whiteMinutes.value] = [whiteMinutes.value, minutes.value];
    [byoyomi.value, whiteByoyomi.value] = [whiteByoyomi.value, byoyomi.value];
    [increment.value, whiteIncrement.value] = [whiteIncrement.value, increment.value];
  }
};

const openBlackBookSettings = () => {
  showBlackBookSettings.value = true;
};

const openWhiteBookSettings = () => {
  showWhiteBookSettings.value = true;
};

const onBlackBookSettingsOk = (config: USIEngineExtraBookConfig) => {
  blackExtraBook.value = config;
  showBlackBookSettings.value = false;
};

const onWhiteBookSettingsOk = (config: USIEngineExtraBookConfig) => {
  whiteExtraBook.value = config;
  showWhiteBookSettings.value = false;
};
</script>

<style scoped>
.top-label {
  text-align: center;
}
.full-column {
  width: 580px;
}
.half-column {
  width: 280px;
}
.players-control {
  width: 100%;
}
.players-control > * {
  margin-top: 5px;
}
input.time {
  text-align: right;
  width: 40px;
}
input.number {
  text-align: right;
  width: 80px;
}
.extra-book {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--control-border-color);
}
.extra-book .form-item-label {
  width: auto;
  margin-right: 10px;
  white-space: nowrap;
}
.extra-book .additional {
  margin-top: 5px;
}
.book-file-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.book-file-row > :first-child {
  flex: 1;
}
.book-settings-btn {
  flex-shrink: 0;
  padding: 4px 12px;
  font-size: 0.85em;
  background-color: var(--control-bg-color);
  color: var(--control-button-color);
  border: 1px solid var(--control-border-color);
  cursor: pointer;
  white-space: nowrap;
}
.book-settings-btn:hover {
  background-color: var(--selector-bg-color);
}
</style>
