<template>
  <div class="root">
    <!-- NOTE: 背景だけを透過させるために背景専用の要素を作る。 -->
    <div class="background" :style="{ opacity }"></div>
    <div ref="main" class="full main">
      <div v-if="path" class="path">
        <span>{{ path }}</span>
      </div>
      <div v-if="searchError" class="search-failed">
        <div>{{ searchError }}</div>
        <button class="large" @click="emit('retry')">{{ t.search }}</button>
      </div>
      <table v-else class="list">
        <thead>
          <tr>
            <td class="order">No.</td>
            <td class="move">{{ t.bookMove }}</td>
            <td v-show="playable" class="menu">{{ t.play }}</td>
            <td v-show="editable" class="menu">{{ t.edit }}</td>
            <td v-show="editable" class="menu">{{ t.remove }}</td>
            <td v-if="props.format !== 'sbk'" class="number">{{ t.score }}</td>
            <td v-if="props.format === 'yane2016' || props.format === 'ybb'" class="number">
              {{ t.depth }}
            </td>
            <td v-if="props.format !== 'ybb'" class="number">{{ t.freq }}</td>
            <td v-if="props.format !== 'ybb'" class="number"></td>
            <td v-if="props.format !== 'apery' && props.format !== 'ybb'" class="text">
              {{ t.comments }}
            </td>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(entry, index) of moveList" :key="entry.bookMove.usi">
            <td class="order">
              <select
                v-if="editable"
                :value="index"
                @change="
                  (elem) =>
                    emit('order', entry.bookMove, Number((elem.target as HTMLSelectElement).value))
                "
              >
                <option v-for="i in moveList.length" :key="`${index}${i}`" :value="i - 1">
                  {{ i }}
                </option>
              </select>
              <span v-else>{{ index + 1 }}.</span>
            </td>
            <td class="move">
              <span>{{ formatMove(position, entry.move) }}</span>
            </td>
            <td v-show="playable" class="menu">
              <button @click="emit('play', entry.move)">
                <Icon :icon="IconType.PLAY" />
              </button>
            </td>
            <td v-show="editable" class="menu">
              <button @click="emit('edit', entry.move, entry.bookMove)">
                <Icon :icon="IconType.EDIT" />
              </button>
            </td>
            <td v-show="editable" class="menu">
              <button @click="emit('remove', entry.move, entry.bookMove)">
                <Icon :icon="IconType.TRASH" />
              </button>
            </td>
            <td v-if="props.format !== 'sbk'" class="number">
              <span>{{ entry.bookMove.score }}</span>
            </td>
            <td v-if="props.format === 'yane2016' || props.format === 'ybb'" class="number">
              <span>{{ entry.bookMove.depth }}</span>
            </td>
            <td v-if="props.format !== 'ybb'" class="number">
              <span>{{ entry.bookMove.count }}</span>
            </td>
            <td v-if="props.format !== 'ybb'" class="number small">
              <span v-if="entry.percentage !== undefined">({{ entry.percentage }}%)</span>
            </td>
            <td v-if="props.format !== 'apery' && props.format !== 'ybb'" class="text">
              <span
                v-if="entry.evaluationLabel"
                class="in-comment-label"
                :class="entry.evaluationClass"
                >{{ entry.evaluationLabel }}</span
              >
              <span v-if="entry.bookMove.repetition" class="in-comment-label">
                {{ t.repetition }}
              </span>
              <span>{{ entry.bookMove.comment }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { BookFormat, SbkMoveEvaluation } from "@/common/book";
import type { DisplayedBookMove } from "@/renderer/store/book";
import { formatMove, ImmutablePosition, Move } from "tsshogi";
import { computed, onUpdated, PropType, ref } from "vue";
import Icon from "@/renderer/view/primitive/Icon.vue";
import { IconType } from "@/renderer/assets/icons";
import { t } from "@/common/i18n";

const main = ref<HTMLElement | null>(null);

onUpdated(() => {
  if (main.value) {
    main.value.scrollTop = 0;
  }
});

const props = defineProps({
  position: {
    type: Object as PropType<ImmutablePosition>,
    required: true,
  },
  moves: {
    type: Array as PropType<DisplayedBookMove[]>,
    required: true,
  },
  opacity: {
    type: Number,
    required: false,
    default: 1.0,
  },
  playable: {
    type: Boolean,
    required: false,
    default: true,
  },
  editable: {
    type: Boolean,
    required: false,
    default: true,
  },
  path: {
    type: String,
    required: false,
    default: undefined,
  },
  searchError: {
    type: String,
    required: false,
    default: undefined,
  },
  format: {
    type: String as PropType<BookFormat>,
    required: false,
    default: "yane2016",
  },
});

const emit = defineEmits<{
  retry: [];
  play: [move: Move];
  edit: [move: Move, bookMove: DisplayedBookMove];
  remove: [move: Move, bookMove: DisplayedBookMove];
  order: [bookMove: DisplayedBookMove, order: number];
}>();

const evaluationLabels: Partial<Record<number, string>> = {
  [SbkMoveEvaluation.Forced]: t.forced,
  [SbkMoveEvaluation.Good]: t.goodMove,
  [SbkMoveEvaluation.Bad]: t.dubious,
  [SbkMoveEvaluation.Blunder]: t.mistake,
};

const evaluationClasses: Partial<Record<number, string>> = {
  [SbkMoveEvaluation.Forced]: "evaluation-forced",
  [SbkMoveEvaluation.Good]: "evaluation-good",
  [SbkMoveEvaluation.Bad]: "evaluation-bad",
  [SbkMoveEvaluation.Blunder]: "evaluation-blunder",
};

const moveList = computed(() => {
  const list = [];
  let totalCount = 0;
  for (const entry of props.moves) {
    totalCount += entry.count || 0;
  }
  for (const entry of props.moves) {
    const move = props.position.createMoveByUSI(entry.usi);
    if (move !== null) {
      const evaluationLabel = entry.evaluation && evaluationLabels[entry.evaluation];
      const evaluationClass = entry.evaluation ? evaluationClasses[entry.evaluation] : undefined;
      list.push({
        move,
        bookMove: entry,
        percentage:
          entry.count !== undefined && totalCount > 0
            ? Math.round((entry.count / totalCount) * 100)
            : undefined,
        evaluationLabel,
        evaluationClass,
      });
    }
  }
  return list;
});
</script>

<style scoped>
.root {
  position: relative;
  width: 100%;
  height: 100%;
}
.background {
  position: absolute;
  z-index: -1;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background-color: var(--text-bg-color);
}
.main {
  display: flex;
  flex-direction: column;
  margin-top: 1px;
  overflow-y: auto;
  overflow-x: auto;
  color: var(--text-color);
  font-size: 0.85em;
}
.path {
  padding: 0 5px;
  font-size: 0.8em;
  opacity: 0.7;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.search-failed {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 10px;
  text-align: center;
  color: var(--text-color);
}
.search-failed button.large {
  padding: 8px 16px;
  height: auto;
  font-size: 16px;
}
table.list {
  /* The flex cross-axis stretch would otherwise widen the table to the pane width. */
  align-self: flex-start;
  margin-top: 2px;
}
table.list > thead > tr > td {
  background-color: var(--text-bg-color);
  position: sticky;
  top: 0;
  left: 0;
  font-size: 0.9em;
  white-space: nowrap;
  overflow: hidden;
  margin: 0;
  padding: 0 0 0 2px;
}
table.list > tbody > tr > td {
  white-space: nowrap;
  overflow: hidden;
  margin: 0;
  padding: 0 0 0 2px;
  vertical-align: middle;
}
table.list > tbody > tr > td > * {
  vertical-align: middle;
}
td.menu {
  text-align: center;
}
td.order {
  text-align: right;
  width: 3em;
}
td.move {
  text-align: left;
  width: 8em;
}
td.text {
  text-align: left;
}
td.number {
  text-align: right;
}
td.small {
  font-size: 0.85em;
  line-height: 1.2em;
}
button > .icon {
  height: 1.4em;
}
.in-comment-label {
  display: inline-block;
  height: 100%;
  color: var(--main-color);
  background-color: var(--main-bg-color);
  padding-left: 5px;
  padding-right: 5px;
  margin-right: 5px;
  box-sizing: border-box;
  border: 1px solid var(--text-separator-color);
  border-radius: 5px;
}
.evaluation-forced {
  color: #fff;
  background-color: #1976d2;
  border-color: #004a94;
}
.evaluation-good {
  color: #fff;
  background-color: #388e3c;
  border-color: #116d16;
}
.evaluation-bad {
  color: #fff;
  background-color: #cf6800;
  border-color: #bc5e00;
}
.evaluation-blunder {
  color: #fff;
  background-color: #d32f2f;
  border-color: #b00e0e;
}
</style>
