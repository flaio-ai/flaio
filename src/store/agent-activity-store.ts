import { createStore } from "zustand/vanilla";
import type { AgentActivity, SessionAgentActivity } from "../contracts/agent-activity.js";
import { toActivityEvent, type ActivityEvent } from "../agents/activity/activity-event.js";
import {
  FINISHED_AGENT_TTL_MS,
  PULSE_MS,
  STALE_AGENT_MS,
  pruneFinishedAgents,
  reduceAgentActivity,
} from "../agents/activity/activity-reducer.js";
import type { HookEvent } from "../agents/sideband/status-resolver.js";

export interface AgentActivityStoreState {
  sessions: Readonly<Record<string, SessionAgentActivity>>;
  clock: number;
}

export const agentActivityStore = createStore<AgentActivityStoreState>(() => ({ sessions: {}, clock: Date.now() }));

const finishes = (event: ActivityEvent): boolean => event.kind === "stop" || event.kind === "fail";

const hasAgents = (agents: SessionAgentActivity): boolean => Object.keys(agents).length > 0;

const prunedSessions = (
  sessions: Readonly<Record<string, SessionAgentActivity>>,
  now: number,
): Record<string, SessionAgentActivity> =>
  Object.fromEntries(
    Object.entries(sessions)
      .map(([sessionId, agents]) => [sessionId, pruneFinishedAgents(agents, now)] as const)
      .filter(([, agents]) => hasAgents(agents)),
  );

export function pruneAgentActivity(now: number = Date.now()): void {
  agentActivityStore.setState((state) => ({ clock: now, sessions: prunedSessions(state.sessions, now) }));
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

const staleSweep: { timer: NodeJS.Timeout | null } = { timer: null };

const scheduleStaleSweep = (): void => {
  if (staleSweep.timer) clearTimeout(staleSweep.timer);
  // eslint-disable-next-line functional/immutable-data -- one debounced sweep timer held at the store edge
  staleSweep.timer = setTimeout(() => pruneAgentActivity(), STALE_AGENT_MS + 100).unref();
};

const startsNewConversation = (hook: HookEvent): boolean =>
  hook.hook === "SessionStart" && hook.raw?.source !== "compact";

export function recordAgentActivity(sessionId: string, hook: HookEvent, now: number = Date.now()): void {
  if (startsNewConversation(hook)) {
    removeSessionActivity(sessionId);
    return;
  }
  const event = toActivityEvent(hook);
  if (!event) return;
  agentActivityStore.setState((state) => ({
    clock: now,
    sessions: prunedSessions(
      { ...state.sessions, [sessionId]: reduceAgentActivity(state.sessions[sessionId] ?? {}, sessionId, event, now) },
      now,
    ),
  }));
  if (finishes(event)) schedulePrune();
  if (event.kind === "tool_start") schedulePulseEnd();
  scheduleStaleSweep();
}

export function removeSessionActivity(sessionId: string): void {
  agentActivityStore.setState((state) => ({
    sessions: Object.fromEntries(Object.entries(state.sessions).filter(([id]) => id !== sessionId)),
  }));
}

export const sessionAgentActivities = (state: Pick<AgentActivityStoreState, "sessions">, sessionId: string): AgentActivity[] =>
  Object.values(state.sessions[sessionId] ?? {});
