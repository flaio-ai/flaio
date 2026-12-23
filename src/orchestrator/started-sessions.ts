/** Ids of the sessions the orchestrator started (start_session), kept after they ended. */
export const startedByOrchestrator = new Set<string>();

/**
 * True when the orchestrator started this session. Stays true after the
 * session ended, so a session summary can say `startedBy: "orchestrator"`.
 */
export function wasStartedByOrchestrator(sessionId: string): boolean {
  return startedByOrchestrator.has(sessionId);
}

export function markStartedByOrchestrator(sessionId: string): void {
  // eslint-disable-next-line functional/immutable-data -- in-memory registry of this process: edge state
  startedByOrchestrator.add(sessionId);
}

/** Test helper. */
export function _clearStartedByOrchestrator(): void {
  // eslint-disable-next-line functional/immutable-data -- in-memory registry of this process: edge state
  startedByOrchestrator.clear();
}
