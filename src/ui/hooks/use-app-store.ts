import { useSyncExternalStore } from "react";
import { appStore, type AppState, type SessionState } from "../../store/app-store.js";

/** A value of the app store, live. Store actions are selected the same way. */
export function useAppStore<T>(selector: (state: AppState) => T): T {
  return useSyncExternalStore(appStore.subscribe, () => selector(appStore.getState()));
}

/** The display name of a session, empty when it is not listed. */
export function sessionDisplayName(sessions: readonly SessionState[], sessionId: string | null): string {
  return sessions.find((s) => s.id === sessionId)?.displayName ?? "";
}

export function useSessionDisplayName(sessionId: string | null): string {
  return useAppStore((state) => sessionDisplayName(state.sessions, sessionId));
}
