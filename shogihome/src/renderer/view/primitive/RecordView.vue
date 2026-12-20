<template>
  <div class="full column record-view" :class="{ limited: showTopControl }">
    <div v-show="showTopControl" class="row control">
      <button :disabled="!operational" :data-hotkey="shortcutKeys.Begin" @click="goBegin">
        <Icon :icon="IconType.FIRST" />
      </button>
      <button :disabled="!operational" :data-hotkey="shortcutKeys.Back" @click="goBack()">
        <Icon :icon="IconType.BACK" />
      </button>
      <button :disabled="!operational" :data-hotkey="shortcutKeys.Forward" @click="goForward">
        <Icon :icon="IconType.NEXT" />
      </button>
      <button :disabled="!operational" :data-hotkey="shortcutKeys.End" @click="goEnd">
        <Icon :icon="IconType.LAST" />
      </button>
    </div>
    <div class="move-list-area">
      <!-- NOTE: 背景だけを透過させるために背景専用の要素を作る。 -->
      <div class="move-list-background" :style="{ opacity }"></div>
      <div ref="moveList" class="move-list">
        <div
          v-for="move in record.moves"
          :key="move.ply"
          class="row move-element"
          :class="{ 'has-branch': move.hasBranch, selected: move.ply === record.current.ply }"
          @click="changePly(move.ply)"
          @contextmenu.prevent="openBranchPopup(move, $event)"
        >
          <div class="move-number">
            {{ move.ply !== 0 ? move.ply : "" }}
          </div>
          <div class="move-text">{{ move.displayText }}</div>
          <div v-if="showElapsedTime" class="move-time">{{ move.ply ? move.timeText : "" }}</div>
          <div v-if="showComment" class="move-comment">
            <button
              v-if="operational && (positionCounts.get(move.sfen) || 0) >= 2"
              class="duplicate"
              @click.stop="emit('showDuplicatePositions', move.sfen)"
            >
              {{ t.duplicatePos }}
            </button>
            <span v-if="move.bookmark" class="bookmark">{{ move.bookmark }}</span>
            {{ move.comment }}
          </div>
        </div>
      </div>
    </div>
    <div v-if="showSubArea" class="row sub-area">
      <slot name="sub-area"></slot>
    </div>
    <div
      v-else-if="showBranchArea"
      class="row branch-list-area"
      :class="{ 'back-only': autoCollapseBranchList && !hasBranches }"
    >
      <!-- NOTE: 背景だけを透過させるために背景専用の要素を作る。 -->
      <div class="move-list-background" :style="{ opacity }"></div>
      <div class="auto column regular-interval branch-list-main">
        <div v-if="showBranchList" ref="branchList" class="auto full branch-list">
          <div
            v-for="(branch, index) in branches"
            :key="index"
            class="row move-element"
            :class="{
              selected:
                (branchListMode !== BranchListMode.NEXT_MOVE && branch.activeBranch) ||
                (branchListMode === BranchListMode.NEXT_MOVE && selectedNextBranchIndex === index),
            }"
            @click="changeBranch(index)"
          >
            <div class="move-text">{{ branch.displayText }}</div>
            <div v-if="showComment" class="move-comment">
              <button
                v-if="operational && (positionCounts.get(branch.sfen) || 0) >= 2"
                class="duplicate"
                @click.stop="emit('showDuplicatePositions', branch.sfen)"
              >
                {{ t.duplicatePos }}
              </button>
              <span v-if="branch.bookmark" class="bookmark">{{ branch.bookmark }}</span>
              {{ branch.comment }}
            </div>
          </div>
        </div>
        <div v-if="!isMainBranch">
          <button
            class="branch-bottom-control"
            :disabled="!operational"
            @click="emit('backToMainBranch')"
          >
            {{ backToMainBranchLabel }}
          </button>
        </div>
      </div>
      <div v-if="showBranchList" class="column branch-side-control">
        <button :disabled="!operational || !editable" @click="swapWithPreviousBranch()">
          <Icon :icon="IconType.ARROW_UP" />
        </button>
        <button :disabled="!operational || !editable" @click="swapWithNextBranch()">
          <Icon :icon="IconType.ARROW_DROP" />
        </button>
      </div>
    </div>
    <div v-if="showBottomControl" class="row wrap options">
      <div v-if="subAreaToggleLabel" class="option">
        <ToggleButton v-model:value="showSubArea" :label="subAreaToggleLabel" />
      </div>
      <div v-if="elapsedTimeToggleLabel" class="option">
        <ToggleButton
          :label="elapsedTimeToggleLabel"
          :value="showElapsedTime"
          @update:value="(enabled: boolean) => emit('toggleShowElapsedTime', enabled)"
        />
      </div>
      <div v-if="commentToggleLabel" class="option">
        <ToggleButton
          :label="commentToggleLabel"
          :value="showComment"
          @update:value="(enabled: boolean) => emit('toggleShowComment', enabled)"
        />
      </div>
    </div>
    <BranchPopup
      v-if="branchPopup"
      :branches="branchPopup.branches"
      :selected-branch-index="branchPopup.target.branchIndex"
      :x="branchPopup.x"
      :y="branchPopup.y"
      :show-comment="showComment"
      @select="selectBranchNode"
      @close="closeBranchPopup"
    />
  </div>
</template>

<script setup lang="ts">
import { t } from "@/common/i18n";
import { ImmutableRecord, ImmutableNode } from "tsshogi";
import { computed, ref, PropType, onMounted, onUpdated, onBeforeUnmount, watch } from "vue";
import Icon from "@/renderer/view/primitive/Icon.vue";
import { IconType } from "@/renderer/assets/icons";
import ToggleButton from "./ToggleButton.vue";
import BranchPopup from "./BranchPopup.vue";
import { RecordShortcutKeys } from "./board/shortcut";
import { BranchListMode } from "@/common/settings/app";
import { getSiblingBranches } from "@/renderer/helpers/record";

const props = defineProps({
  record: {
    type: Object as PropType<ImmutableRecord>,
    required: true,
  },
  positionCounts: {
    type: Object as PropType<ReadonlyMap<string, number>>,
    default: () => new Map<string, number>(),
  },
  operational: {
    type: Boolean,
    required: false,
  },
  editable: {
    type: Boolean,
    default: true,
  },
  showElapsedTime: {
    type: Boolean,
    required: false,
  },
  showComment: {
    type: Boolean,
    required: false,
  },
  backToMainBranchLabel: {
    type: String,
    required: false,
    default: undefined,
  },
  subAreaToggleLabel: {
    type: String,
    required: false,
    default: undefined,
  },
  elapsedTimeToggleLabel: {
    type: String,
    required: false,
    default: undefined,
  },
  commentToggleLabel: {
    type: String,
    required: false,
    default: undefined,
  },
  opacity: {
    type: Number,
    required: false,
    default: 1.0,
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
  shortcutKeys: {
    type: Object as PropType<RecordShortcutKeys>,
    required: true,
  },
  branchListMode: {
    type: String as PropType<BranchListMode>,
    required: false,
    default: BranchListMode.SIBLING,
  },
});

const emit = defineEmits<{
  goBegin: [];
  goBack: [];
  goForward: [];
  goEnd: [];
  selectMove: [ply: number];
  selectBranch: [index: number];
  selectNextBranch: [index: number];
  backToMainBranch: [];
  swapWithPreviousBranch: [];
  swapWithNextBranch: [];
  swapNextWithPreviousBranch: [index: number];
  swapNextWithNextBranch: [index: number];
  selectBranchNode: [node: ImmutableNode];
  showDuplicatePositions: [sfen: string];
  toggleShowElapsedTime: [enabled: boolean];
  toggleShowComment: [enabled: boolean];
}>();

const moveList = ref(null as HTMLDivElement | null);
const branchList = ref(null as HTMLDivElement | null);
let resizeObserver: ResizeObserver | undefined;
const showSubArea = ref(false);
const selectedNextBranchIndex = ref(-1);
const branchPopup = ref(
  null as {
    branches: ImmutableNode[];
    target: ImmutableNode;
    x: number;
    y: number;
  } | null,
);

watch(
  () => props.record.current,
  () => {
    selectedNextBranchIndex.value = -1;
    branchPopup.value = null;
  },
);

const goBegin = () => {
  if (props.operational) {
    emit("goBegin");
  }
};

const goBack = () => {
  if (props.operational) {
    emit("goBack");
  }
};

const goForward = () => {
  if (props.operational) {
    emit("goForward");
  }
};

const goEnd = () => {
  if (props.operational) {
    emit("goEnd");
  }
};

const changePly = (number: number) => {
  if (props.operational) {
    emit("selectMove", Number(number));
  }
};

const openBranchPopup = (move: ImmutableNode, event: MouseEvent) => {
  if (!props.operational) {
    return;
  }
  const branches = getSiblingBranches(props.record, move);
  if (!branches) {
    return;
  }
  branchPopup.value = {
    branches,
    target: move,
    x: event.clientX,
    y: event.clientY,
  };
};

const closeBranchPopup = () => {
  branchPopup.value = null;
};

const selectBranchNode = (node: ImmutableNode) => {
  if (props.operational) {
    emit("selectBranchNode", node);
  }
  branchPopup.value = null;
};

const changeBranch = (index: number) => {
  if (props.operational) {
    if (props.branchListMode === BranchListMode.NEXT_MOVE) {
      if (selectedNextBranchIndex.value === index) {
        emit("selectNextBranch", Number(index));
      } else {
        selectedNextBranchIndex.value = index;
      }
    } else {
      emit("selectBranch", Number(index));
    }
  }
};

const swapWithPreviousBranch = () => {
  if (props.operational && props.editable) {
    if (props.branchListMode === BranchListMode.NEXT_MOVE) {
      if (selectedNextBranchIndex.value !== -1) {
        emit("swapNextWithPreviousBranch", selectedNextBranchIndex.value);
      }
    } else {
      emit("swapWithPreviousBranch");
    }
  }
};

const swapWithNextBranch = () => {
  if (props.operational && props.editable) {
    if (props.branchListMode === BranchListMode.NEXT_MOVE) {
      if (selectedNextBranchIndex.value !== -1) {
        emit("swapNextWithNextBranch", selectedNextBranchIndex.value);
      }
    } else {
      emit("swapWithNextBranch");
    }
  }
};

const isMainBranch = computed(() => {
  for (
    let node: ImmutableNode | null = props.record.first;
    node && node.activeBranch;
    node = node.next
  ) {
    if (node === props.record.current) {
      return true;
    }
  }
  return false;
});

const branches = computed(() => {
  if (props.branchListMode === BranchListMode.NEXT_MOVE) {
    // Show next move branches (children of current position)
    const next = props.record.current.next;
    if (!next || !next.branch) {
      // No branches or only one next move - don't show
      return null;
    }
    const ret: ImmutableNode[] = [];
    for (let p: ImmutableNode | null = next; p; p = p.branch) {
      ret.push(p);
    }
    return ret;
  } else {
    // Current behavior - show sibling branches
    if (!props.record.branchBegin.branch) {
      return null;
    }
    const ret: ImmutableNode[] = [];
    for (let p: ImmutableNode | null = props.record.branchBegin; p; p = p.branch) {
      ret.push(p);
    }
    return ret;
  }
});

const hasBranches = computed(() => (branches.value?.length ?? 0) > 0);

const showBranchList = computed(() => !props.autoCollapseBranchList || hasBranches.value);

const showBranchArea = computed(
  () => props.showBranches && (showBranchList.value || !isMainBranch.value),
);

const scrollSelectedItem = (list: HTMLElement | null) => {
  const selected = list?.querySelector<HTMLElement>(".selected");
  if (!list || !selected || list.clientHeight <= 0) return;

  const viewportTop = list.getBoundingClientRect().top + list.clientTop;
  const item = selected.getBoundingClientRect();
  const style = getComputedStyle(selected);
  const maxMargin = Math.max(0, (list.clientHeight - item.height) / 2);
  const top = item.top - Math.min(parseFloat(style.scrollMarginTop) || 0, maxMargin);
  const bottom = item.bottom + Math.min(parseFloat(style.scrollMarginBottom) || 0, maxMargin);
  // Scroll only this list, never ancestors containing the board or other controls.
  if (top < viewportTop) {
    list.scrollTop += top - viewportTop;
  } else if (bottom > viewportTop + list.clientHeight) {
    list.scrollTop += Math.min(item.top - viewportTop, bottom - viewportTop - list.clientHeight);
  }
};

const scrollSelectedItems = () => {
  // Do not scroll while a popup is open: its outside-scroll handler would close it.
  if (branchPopup.value) return;
  scrollSelectedItem(moveList.value);
  scrollSelectedItem(branchList.value);
};

onMounted(() => {
  resizeObserver = new ResizeObserver(scrollSelectedItems);
  if (moveList.value) resizeObserver.observe(moveList.value);
  if (branchList.value) resizeObserver.observe(branchList.value);
  scrollSelectedItems();
});
watch([moveList, branchList], (lists, previous) => {
  previous.forEach((list, index) => {
    if (list && list !== lists[index]) resizeObserver?.unobserve(list);
  });
  lists.forEach((list, index) => {
    if (list && list !== previous[index]) resizeObserver?.observe(list);
  });
});
onUpdated(scrollSelectedItems);
onBeforeUnmount(() => resizeObserver?.disconnect());
</script>

<style scoped>
.record-view {
  user-select: none;
}
.record-view.limited {
  max-width: calc(max(100vh, 600px));
}
.control {
  width: 100%;
  height: 8.6%;
  min-height: 23px;
}
.control button {
  height: 100%;
  width: 25%;
  padding: 0px;
}
.move-list-background {
  position: absolute;
  z-index: -1;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background-color: var(--text-bg-color);
}
.move-list-area {
  position: relative;
  z-index: 1;
  width: 100%;
  height: 0%;
  flex: auto;
}
.move-list {
  margin-top: 1px;
  width: 100%;
  height: 100%;
  overflow-x: hidden;
  overflow-y: auto;
  color: var(--text-color);
}
.sub-area {
  position: relative;
  z-index: 1;
  margin-top: 2px;
  width: 100%;
  height: calc(40% - 15px);
  min-height: 70px;
}
.branch-list-area {
  position: relative;
  z-index: 1;
  margin-top: 2px;
  width: 100%;
  height: calc(26.2% - 15px);
  min-height: 70px;
}
.branch-list-area.back-only {
  height: auto;
  min-height: 0;
}
.branch-list-area.back-only .branch-list-main {
  height: auto;
}
.branch-list-main {
  width: auto;
  height: 100%;
  overflow: hidden;
}
.branch-list {
  width: 100%;
  height: 100%;
  overflow-x: hidden;
  overflow-y: auto;
  color: var(--text-color);
}
.branch-bottom-control {
  width: 100%;
  padding: 2px;
}
.branch-side-control {
  width: 40px;
  height: 100%;
}
.branch-side-control button {
  height: 50%;
  width: 100%;
  padding: 0;
}
.branch-side-control button .icon {
  height: 40px;
  max-height: 100%;
}
.move-element {
  height: 1.4em;
  width: 100%;
  line-height: 1.4em;
  font-size: 0.85em;
  scroll-margin: 1em;
}
.move-element.has-branch:not(.selected) {
  background-color: var(--text-bg-color-warning);
}
.move-element.selected {
  background-color: var(--text-bg-color-selected);
}
.move-element:last-child {
  margin-bottom: 1em;
}
.move-number {
  min-width: 38px;
  height: 100%;
  padding-right: 5px;
  text-align: right;
  vertical-align: baseline;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: clip;
}
.move-text {
  min-width: 100px;
  height: 100%;
  padding-right: 5px;
  text-align: left;
  vertical-align: baseline;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: clip;
}
.move-time {
  min-width: fit-content;
  height: 100%;
  padding-right: 5px;
  text-align: left;
  vertical-align: baseline;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: clip;
}
.move-comment {
  height: 100%;
  text-align: left;
  vertical-align: baseline;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
button.duplicate {
  display: inline-block;
  height: 100%;
  font-size: 0.85em;
  padding-left: 5px;
  padding-right: 5px;
  box-sizing: border-box;
  margin: 0px 3px 0px 0px;
  vertical-align: top;
}
.bookmark {
  display: inline-block;
  height: 100%;
  color: var(--main-color);
  background-color: var(--main-bg-color);
  padding-left: 5px;
  padding-right: 5px;
  box-sizing: border-box;
  border: 1px solid var(--text-separator-color);
  border-radius: 5px;
  vertical-align: top;
}
.options {
  width: 100%;
  margin: 0;
  padding: 2px 0 0 0;
  color: var(--main-color);
  background-color: var(--main-bg-color);
}
.option {
  padding: 0 6px 0 6px;
  margin-right: 4px;
}
</style>
