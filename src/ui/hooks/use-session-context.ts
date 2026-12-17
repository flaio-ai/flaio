import { useSyncExternalStore } from "react";
import { contextTracker, type SessionContextView } from "../../memory/context-tracker.js";

/** The team memory context of a session, live; undefined while the session has none wired. */
export function useSessionContext(sessionId: string | null | undefined): SessionContextView | undefined {
  return useSyncExternalStore(contextTracker.subscribe, () =>
    sessionId ? contextTracker.getState().sessions[sessionId] : undefined,
  );
}

/** The Alt+K context list is open. */
export function useContextDetailOpen(): boolean {
  return useSyncExternalStore(contextTracker.subscribe, () => contextTracker.getState().detailOpen);
}

/** The store action that closes the Alt+K context list. */
export function useCloseContextDetail(): () => void {
  return useSyncExternalStore(contextTracker.subscribe, () => contextTracker.getState().closeDetail);
}
