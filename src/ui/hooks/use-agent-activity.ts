import { useSyncExternalStore } from "react";
import type { SessionAgentActivity } from "../../contracts/agent-activity.js";
import { agentActivityStore } from "../../store/agent-activity-store.js";

const agentActivitySessions = (): Readonly<Record<string, SessionAgentActivity>> => agentActivityStore.getState().sessions;

const agentActivityClock = (): number => agentActivityStore.getState().clock;

export function useAgentActivitySessions(): Readonly<Record<string, SessionAgentActivity>> {
  return useSyncExternalStore(agentActivityStore.subscribe, agentActivitySessions);
}

export function useAgentActivityClock(): number {
  return useSyncExternalStore(agentActivityStore.subscribe, agentActivityClock);
}
