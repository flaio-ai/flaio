import { createStore } from "zustand/vanilla";
import type { AgentActivity, SessionAgentActivity } from "../contracts/agent-activity.js";
import { toActivityEvent, type ActivityEvent } from "../agents/activity/activity-event.js";
import { FINISHED_AGENT_TTL_MS, PULSE_MS, pruneFinishedAgents, reduceAgentActivity } from "../agents/activity/activity-reducer.js";
import type { HookEvent } from "../agents/sideband/status-resolver.js";

export interface AgentActivityStoreState {
  sessions: Readonly<Record<string, SessionAgentActivity>>;
  clock: number;
}

export const agentActivityStore = createStore<AgentActivityStoreState>(() => ({ sessions: {}, clock: Date.now() }));

const finishes = (event: ActivityEvent): boolean => event.kind === "stop" || event.kind === "fail";

const hasAgents = (agents: SessionAgentActivity): boolean => Object.keys(agents).length > 0;

export function pruneAgentActivity(now: number = Date.now()): void {
  agentActivityStore.setState((state) => ({
    clock: now,
    sessions: Object.fromEntries(
      Object.entries(state.sessions)
        .map(([sessionId, agents]) => [sessionId, pruneFinishedAgents(agents, now)] as const)
        .filter(([, agents]) => hasAgents(agents)),
    ),
  }));
}

export function tickAgentActivityClock(now: number = Date.now()): void {
  agentActivityStore.setState({ clock: now });
}

const schedulePrune = (): void => {
  setTimeout(() => pruneAgentActivity(), FINISHED_AGENT_TTL_MS + 100).unref();
};

const schedulePulseEnd = (): void => {
  setTimeout(() => tickAgentActivityClock(), PULSE_MS + 50).unref();
};

export function recordAgentActivity(sessionId: string, hook: HookEvent, now: number = Date.now()): void {
  const event = toActivityEvent(hook);
  if (!event) return;
  agentActivityStore.setState((state) => ({
    clock: now,
    sessions: { ...state.sessions, [sessionId]: reduceAgentActivity(state.sessions[sessionId] ?? {}, sessionId, event, now) },
  }));
  if (finishes(event)) schedulePrune();
  if (event.kind === "tool_start") schedulePulseEnd();
}

export function removeSessionActivity(sessionId: string): void {
  agentActivityStore.setState((state) => ({
    sessions: Object.fromEntries(Object.entries(state.sessions).filter(([id]) => id !== sessionId)),
  }));
}

export const sessionAgentActivities = (state: Pick<AgentActivityStoreState, "sessions">, sessionId: string): AgentActivity[] =>
  Object.values(state.sessions[sessionId] ?? {});
