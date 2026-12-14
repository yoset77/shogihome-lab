<template>
  <div
    class="full column book-tab-content"
    :style="{ width: `${size.width}px`, height: `${size.height}px` }"
  >
    <div v-if="bookStore.hasActiveBook" class="column full">
      <div class="row book-header">
        <div class="book-path grow">{{ bookStore.path || t.newBook }}</div>
        <div class="row header-controls">
          <button class="thin" @click="isMenuVisible = true">
            {{ t.edit }}
          </button>
          <button class="thin" :title="t.close" :aria-label="t.close" @click="onCloseBook">
            &#x2715;
          </button>
        </div>
      </div>
      <BookView
        style="flex: 1; min-height: 0"
        :position="store.record.position"
        :moves="bookStore.moves"
        :search-error="bookStore.searchError"
        :format="bookStore.format"
        :playable="store.isMovableByUser"
        :editable="bookEditable"
        @retry="onRetryBookSearch"
        @play="onPlayBookMove"
        @edit="editBookMove"
        @remove="removeBookMove"
        @order="updateBookMoveOrder"
      />
      <BookMoveDialog
        v-if="editingData"
        :move="editingData.move"
        :score="editingData.score"
        :depth="editingData.depth"
        :count="editingData.count"
        :comment="editingData.comment"
        :evaluation="editingData.evaluation"
        :format="editingData.format"
        :book-path="editingData.bookPath"
        @ok="onEditBookMove"
        @cancel="onCancelEditBookMove"
      />
      <BookMenu
        v-if="isMenuVisible"
        :is-book-operational="isBookOperational"
        :flipped-book="appSettings.flippedBook"
        @close="isMenuVisible = false"
        @open="onOpenBook"
        @save-as="onSaveBook"
        @add-moves="onAddBookMoves"
        @clear="onResetBook"
        @toggle-flipped-book="onUpdateFlippedBook(!appSettings.flippedBook)"
      />
    </div>
    <div
      v-else
      class="full row center"
      style="display: flex; align-items: center; justify-content: center"
    >
      <button class="thin" @click="onOpenBook">{{ t.openBook }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { BookFormat } from "@/common/book";
import { RectSize } from "@/common/assets/geometry";
import { AppState } from "@/common/control/state";
import { t } from "@/common/i18n";
import { useStore } from "@/renderer/store";
import { type DisplayedBookMove, useBookStore } from "@/renderer/store/book";
import BookView from "@/renderer/view/primitive/BookView.vue";
import { formatMove, Move } from "tsshogi";
import { computed, ref } from "vue";
import BookMoveDialog, { Result as EditResult } from "@/renderer/view/dialog/BookMoveDialog.vue";
import { useConfirmationStore } from "@/renderer/store/confirm";
import { useErrorStore } from "@/renderer/store/error";
import { useAppSettings } from "@/renderer/store/settings";
import BookMenu from "@/renderer/view/menu/BookMenu.vue";

defineProps({
  size: {
    type: RectSize,
    required: true,
  },
});

const store = useStore();
const bookStore = useBookStore();
const appSettings = useAppSettings();

const isBookOperational = computed(() => store.appState === AppState.NORMAL);
const bookEditable = computed(() => bookStore.hasActiveBook);
const editingData = ref<
  DisplayedBookMove & {
    move: string;
    bookId?: string;
    bookPath?: string;
    format: BookFormat;
  }
>();
const isMenuVisible = ref(false);

const onRetryBookSearch = () => {
  bookStore.reloadBookMoves(bookStore.activeBook);
};

const onPlayBookMove = (move: Move) => {
  if (store.appState === AppState.GAME) {
    store.doGameMove(move);
  } else {
    store.doMove(move);
  }
};

const onOpenBook = () => {
  bookStore.openBookFile();
};

const onCloseBook = () => {
  const sessionId = bookStore.activeBookId;
  if (sessionId) {
    bookStore.closeBook(sessionId);
  } else {
    bookStore.closeNewBook();
  }
};

const onResetBook = () => {
  bookStore.reset();
};

const onSaveBook = () => {
  bookStore.saveBookFileAs();
};

const onAddBookMoves = () => {
  store.showAddBookMovesDialog();
};

const onUpdateFlippedBook = (value: boolean) => {
  appSettings.updateAppSettings({ flippedBook: value }).then(() => {
    bookStore.reloadBookMoves();
  });
};

const editBookMove = (move: Move, bookMove: DisplayedBookMove) => {
  editingData.value = {
    move: formatMove(store.record.position, move),
    bookId: bookStore.activeBookId,
    bookPath: bookStore.path,
    format: bookStore.format,
    ...bookMove,
  };
};

const removeBookMove = (move: Move, bookMove: DisplayedBookMove) => {
  const { sfen, usi } = bookMove.source;
  const bookId = bookStore.activeBookId;
  const name = formatMove(store.record.position, move);
  useConfirmationStore().show({
    message: t.doYouReallyWantToRemoveBookMove(name),
    onOk: () => {
      bookStore.removeMove(sfen, usi, bookId);
    },
  });
};

const updateBookMoveOrder = (bookMove: DisplayedBookMove, order: number) => {
  const { sfen, usi } = bookMove.source;
  bookStore.updateMoveOrder(sfen, usi, order, bookStore.activeBookId);
};

const onEditBookMove = async (data: EditResult) => {
  if (!editingData.value) {
    return;
  }
  try {
    const { sfen, ...move } = editingData.value.source;
    await bookStore.updateMove(sfen, { ...move, ...data }, editingData.value.bookId);
    editingData.value = undefined;
  } catch (e) {
    useErrorStore().add(e);
  }
};

const onCancelEditBookMove = () => {
  editingData.value = undefined;
};
</script>

<style scoped>
.book-tab-content {
  overflow: hidden;
  background-color: var(--text-bg-color);
}

.book-header {
  padding: 5px;
  background-color: var(--text-bg-color);
  border-bottom: 1px solid var(--text-separator-color);
  align-items: center;
}

.book-path {
  font-size: 0.9em;
  font-weight: bold;
  color: var(--text-color);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-right: 10px;
}

.header-controls {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 4px;
}

.header-controls > button {
  height: 25px;
  padding: 2px 10px;
  white-space: nowrap;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
}
</style>
