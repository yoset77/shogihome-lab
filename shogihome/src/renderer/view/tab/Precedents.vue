<template>
  <div class="column root" :style="{ width: `${size.width}px`, height: `${size.height}px` }">
    <div v-if="!store.isServerSideKifuEnabled" class="message empty-message">
      {{ t.noKifuFoundCheckKifuDir }}
    </div>
    <div v-else-if="store.appState !== AppState.NORMAL" class="message empty-message">
      {{ t.precedentsPaused }}
    </div>
    <div v-else-if="status === 'rateLimited'" class="message empty-message">
      {{ t.precedentsRetrying }}
    </div>
    <div v-else-if="status === 'error'" class="message empty-message">
      <div>{{ t.precedentsSearchFailed }}</div>
      <button @click="retry">{{ t.search }}</button>
    </div>
    <div v-else-if="!result" class="message">{{ t.processingPleaseWait }}</div>
    <template v-else>
      <div class="row headers">
        <div class="header">
          {{ t.nPrecedentGames(result.total) }}
          <template v-if="result.total > result.results.length">
            ({{ t.showingFirstKifu(result.results.length) }})
          </template>
        </div>
        <div v-if="result.indexing" class="header">
          {{ t.indexingKifuProgress(result.indexing.total, result.indexing.indexed) }}
        </div>
        <div class="header summary" :title="outcomeSummary">{{ outcomeSummary }}</div>
      </div>
      <div class="column list-area">
        <div v-if="result.nextMoves.length" class="next-moves">
          <span v-for="(m, i) of result.nextMoves.slice(0, 50)" :key="i" class="next-move">
            <span>{{ getKifuNextMoveName(m.move) }}</span>
            <span class="next-move-stats">{{ t.nPrecedentGames(m.count) }}</span>
          </span>
        </div>
        <div v-if="result.outcomes.unindexed" class="note">
          {{ t.kifuOutcomeUnindexed(result.outcomes.unindexed) }}
        </div>
        <div v-if="!result.total" class="message empty-message">{{ t.noPrecedents }}</div>
        <div v-else class="list">
          <div class="row list-header">
            <span class="date">{{ t.gameDate }}</span>
            <span class="black">{{ t.sente }}</span>
            <span class="white">{{ t.gote }}</span>
            <span class="move">{{ t.nextMoves }}</span>
            <span class="result">{{ t.kifuOutcome }}</span>
            <span class="tournament">{{ t.tournament }}</span>
            <span class="path">{{ t.file }}</span>
          </div>
          <div
            v-for="(item, index) of result.results"
            :key="item.id"
            class="row list-item"
            @click="openPreview(index)"
          >
            <span class="date" :title="item.start_date || t.unknown">
              {{ item.start_date || t.unknown }}
            </span>
            <span class="black" :title="item.black_name || '?'">{{ item.black_name || "?" }}</span>
            <span class="white" :title="item.white_name || '?'">{{ item.white_name || "?" }}</span>
            <span class="move" :title="getKifuNextMoveName(item.next_move)">
              {{ getKifuNextMoveName(item.next_move) }}
            </span>
            <span
              class="result"
              :title="item.outcome ? getKifuOutcomeName(item.outcome) : t.unknown"
            >
              {{ item.outcome ? getKifuOutcomeName(item.outcome) : t.unknown }}
            </span>
            <span class="tournament" :title="item.event || t.unknown">
              {{ item.event || t.unknown }}
            </span>
            <span class="path" :title="item.file_path">{{ item.file_path }}</span>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { getKifuNextMoveName, getKifuOutcomeName, t } from "@/common/i18n";
import { RectSize } from "@/common/assets/geometry";
import { AppState } from "@/common/control/state";
import { useStore } from "@/renderer/store";
import { usePrecedents } from "@/renderer/store/precedents";

const props = defineProps({
  size: { type: RectSize, required: true },
});
const store = useStore();
const { result, status, retry } = usePrecedents(() => {
  if (!store.isServerSideKifuEnabled || store.appState !== AppState.NORMAL) return;
  if (props.size.height <= 30 || props.size.width <= 0) return;
  return store.record.position.sfen;
});

const outcomeSummary = computed(() => {
  const outcomes = result.value?.outcomes;
  if (!outcomes) return "";
  return [
    `${t.blackWin} ${outcomes.blackWin}`,
    `${t.whiteWin} ${outcomes.whiteWin}`,
    `${t.draw} ${outcomes.draw}`,
    `${t.kifuOutcomeNone} ${outcomes.none}`,
  ].join(" / ");
});

function openPreview(index: number) {
  if (!result.value) return;
  const { results, sfen } = result.value;
  const targets = results.map((item) => ({
    path: item.file_path,
    matchedPly: item.matched_ply,
    matchedSfen: sfen,
  }));
  store.showKifuPreviewDialog({ ...targets[index], targets, targetIndex: index });
}
</script>

<style scoped>
.root {
  background-color: var(--tab-content-bg-color);
  font-size: 12px;
}
.headers {
  flex: none;
  height: 22px;
  text-align: left;
}
.header {
  flex: none;
  margin: 2px 2px 0 2px;
  padding: 0 5px;
  color: var(--text-color);
  background-color: var(--text-bg-color);
  white-space: nowrap;
}
.summary {
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
}
.list-area,
.message {
  flex: 1 1 0;
  min-height: 0;
  color: var(--text-color);
  background-color: var(--text-bg-color);
}
.message {
  padding: 8px;
  text-align: left;
}
.empty-message {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 10px;
  padding: 1rem;
  text-align: center;
}
.empty-message button {
  height: auto;
  padding: 8px 16px;
  font-size: 16px;
}
.note {
  flex: none;
  padding: 2px 8px;
  text-align: left;
}
.next-moves {
  flex: none;
  padding: 2px 8px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: left;
}
.next-move {
  margin-right: 12px;
}
.next-move-stats {
  margin-left: 3px;
  font-size: 10px;
  vertical-align: baseline;
}
.list {
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
}
.list-header,
.list-item {
  min-width: 60em;
  align-items: center;
}
.list-header {
  position: sticky;
  top: 0;
  height: 16px;
  background-color: var(--text-bg-color);
}
.list-item {
  height: 24px;
  cursor: pointer;
}
.list-item:hover {
  background-color: var(--text-bg-color-selected);
}
.list-header > span,
.list-item > span {
  box-sizing: border-box;
  padding-left: 8px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: left;
}
.date {
  flex: none;
  width: 7.5em;
}
.black,
.white {
  flex: none;
  width: 9em;
}
.result {
  flex: none;
  width: 7em;
}
.move {
  flex: none;
  width: 9em;
}
.tournament {
  flex: none;
  width: 11em;
}
.path {
  flex: 1;
  min-width: 0;
}
</style>
