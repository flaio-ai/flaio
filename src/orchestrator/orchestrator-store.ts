import { createStore } from "zustand/vanilla";

// ---------------------------------------------------------------------------
// Orchestrator state for the UI (zustand vanilla, like the other stores).
// ---------------------------------------------------------------------------

export type OrchestratorPhase = "off" | "starting" | "running" | "restarting" | "stopped" | "error";

/** One line of the activity feed. */
export interface ActivityLine {
  /** epoch ms */
  at: number;
  text: string;
  level: "info" | "refused" | "error";
}

/** Lines kept for the feed (the JSONL file keeps everything). */
export const ACTIVITY_FEED_MAX = 30;

export interface OrchestratorState {
  phase: OrchestratorPhase;
  /** Flaio session id of the pinned orchestrator session, while it runs. */
  sessionId: string | null;
  /** Why the orchestrator is not running (phase "error" or "stopped"). */
  message: string | null;
  feedVisible: boolean;
  activity: ActivityLine[];
  toggleFeed: () => void;
  pushActivity: (line: ActivityLine) => void;
}

export const orchestratorStore = createStore<OrchestratorState>((set) => ({
  phase: "off",
  sessionId: null,
  message: null,
  feedVisible: true,
  activity: [],
  toggleFeed: () => set((prev) => ({ feedVisible: !prev.feedVisible })),
  pushActivity: (line) =>
    set((prev) => ({ activity: [...prev.activity, line].slice(-ACTIVITY_FEED_MAX) })),
}));

/** Flaio session id of the running orchestrator session, or null. */
export function getOrchestratorSessionId(): string | null {
  return orchestratorStore.getState().sessionId;
}
