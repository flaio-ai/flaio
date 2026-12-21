import { useSyncExternalStore } from "react";
import { agentActivityStore, type AgentActivityStoreState } from "../../store/agent-activity-store.js";

export function useAgentActivity(): AgentActivityStoreState {
  return useSyncExternalStore(agentActivityStore.subscribe, agentActivityStore.getState);
}
