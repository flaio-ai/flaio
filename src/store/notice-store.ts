import { createStore } from "zustand/vanilla";

interface NoticeState {
  /** A short message shown in the status bar for a moment, or null. */
  notice: string | null;
}

export const noticeStore = createStore<NoticeState>(() => ({ notice: null }));

let timer: ReturnType<typeof setTimeout> | null = null;

/** Show a short message in the status bar; it clears itself. */
export function showNotice(text: string, durationMs: number = 2000): void {
  if (timer) clearTimeout(timer);
  noticeStore.setState({ notice: text });
  timer = setTimeout(() => {
    timer = null;
    noticeStore.setState({ notice: null });
  }, durationMs);
  timer.unref();
}
