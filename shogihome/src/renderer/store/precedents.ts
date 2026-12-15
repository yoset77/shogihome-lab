import { onBeforeUnmount, ref, watch } from "vue";
import type { KifuPrecedents } from "@/common/file/kifu_statistics";
import { ApiResponseError } from "@/renderer/api/client";
import api from "@/renderer/ipc/api";

const DEBOUNCE_MS = 300;
const MIN_INTERVAL_MS = 1_000;
const INDEX_POLL_MS = 2_000;

export function usePrecedents(position: () => string | undefined) {
  const result = ref<KifuPrecedents>();
  const status = ref<"waiting" | "success" | "error" | "rateLimited">("waiting");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0;
  let nextSearchAt = 0;
  let retryAfterUntil = 0;

  function cancel() {
    version++;
    clearTimeout(timer);
  }

  function schedule(delay = 0) {
    cancel();
    result.value = undefined;
    const sfen = position();
    if (!sfen) return;
    const token = version;
    const now = Date.now();
    const wait = Math.max(nextSearchAt, retryAfterUntil) - now;
    status.value = now < retryAfterUntil ? "rateLimited" : "waiting";
    timer = setTimeout(() => search(sfen, token), Math.max(delay, wait));
  }

  async function search(sfen: string, token: number) {
    const now = Date.now();
    // A previous position may have returned 429 after this search was scheduled.
    if (now < retryAfterUntil) {
      schedule();
      return;
    }
    nextSearchAt = now + MIN_INTERVAL_MS;
    status.value = "waiting";
    try {
      const response = await api.getServerKifuPrecedents(sfen);
      if (token !== version) return;
      result.value = response;
      status.value = "success";
      if (response.indexing) timer = setTimeout(() => pollIndex(token), INDEX_POLL_MS);
    } catch (e) {
      if (e instanceof ApiResponseError && e.status === 429) {
        const delay = Math.max(MIN_INTERVAL_MS, e.retryAfterMs ?? 10_000);
        retryAfterUntil = Math.max(retryAfterUntil, Date.now() + delay);
        if (token === version) schedule();
      } else if (token === version) {
        status.value = "error";
      }
    }
  }

  async function pollIndex(token: number) {
    try {
      const { isIndexing, total, indexed } = await api.getServerKifuIndexStatus();
      if (token !== version || !result.value) return;
      if (!isIndexing) {
        schedule();
        return;
      }
      result.value.indexing = { total, indexed };
    } catch {
      // Keep the current results and retry the status check.
    }
    if (token === version) timer = setTimeout(() => pollIndex(token), INDEX_POLL_MS);
  }

  watch(position, () => schedule(DEBOUNCE_MS), { immediate: true });
  onBeforeUnmount(cancel);
  return { result, status, retry: () => schedule() };
}
