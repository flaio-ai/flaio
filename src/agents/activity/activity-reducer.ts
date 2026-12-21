import type { AgentActivity, AgentToolCall, SessionAgentActivity } from "../../contracts/agent-activity.js";
import type { ActivityEvent } from "./activity-event.js";
import { classifyToolIo } from "./tool-io.js";
import { toolSubject } from "./tool-subject.js";

export const RECENT_CALLS_LIMIT = 12;
export const FINISHED_AGENT_TTL_MS = 60_000;
export const STALE_AGENT_MS = 10 * 60_000;
export const PULSE_MS = 1_500;

type ToolStart = Extract<ActivityEvent, { kind: "tool_start" }>;
type ToolEnd = Extract<ActivityEvent, { kind: "tool_end" }>;

const newAgent = (sessionId: string, event: ActivityEvent, now: number): AgentActivity => ({
  id: event.agentId,
  parentSessionId: sessionId,
  type: event.agentType,
  state: "working",
  calls: 0,
  errors: 0,
  lastTool: null,
  lastSubject: null,
  lastIo: null,
  startedAt: now,
  endedAt: null,
  lastEventAt: now,
  pulseUntil: null,
  recentCalls: [],
});

const knownOrTyped = (
  agents: SessionAgentActivity,
  sessionId: string,
  event: ActivityEvent,
  now: number,
): AgentActivity | null => {
  const known = agents[event.agentId];
  if (known) return { ...known, type: known.type ?? event.agentType };
  return event.agentType ? newAgent(sessionId, event, now) : null;
};

const finish = (agent: AgentActivity, state: "done" | "failed", now: number): AgentActivity => ({
  ...agent,
  state,
  endedAt: agent.endedAt ?? now,
});

const startCall = (agent: AgentActivity, event: ToolStart, now: number): AgentActivity => {
  const call: AgentToolCall = {
    toolUseId: event.toolUseId,
    tool: event.tool,
    subject: toolSubject(event.tool, event.input),
    io: classifyToolIo(event.tool, event.input),
    startedAt: now,
    endedAt: null,
    failed: false,
  };
  return {
    ...agent,
    state: "working",
    endedAt: null,
    calls: agent.calls + 1,
    lastTool: call.tool,
    lastSubject: call.subject,
    lastIo: call.io,
    pulseUntil: now + PULSE_MS,
    recentCalls: [...agent.recentCalls, call].slice(-RECENT_CALLS_LIMIT),
  };
};

const openCallIndex = (calls: readonly AgentToolCall[], toolUseId: string | null): number => {
  const matches = calls.map((call, i) => ({ call, i })).filter(({ call }) => call.endedAt === null);
  const match = toolUseId ? matches.find(({ call }) => call.toolUseId === toolUseId) : matches.at(-1);
  return match?.i ?? -1;
};

const endCall = (agent: AgentActivity, event: ToolEnd, now: number): AgentActivity => {
  const index = openCallIndex(agent.recentCalls, event.toolUseId);
  return {
    ...agent,
    state: agent.state === "blocked" ? "working" : agent.state,
    errors: agent.errors + (event.failed ? 1 : 0),
    recentCalls: agent.recentCalls.map((call, i) => (i === index ? { ...call, endedAt: now, failed: event.failed } : call)),
  };
};

const nextAgent = (agent: AgentActivity, event: ActivityEvent, now: number): AgentActivity => {
  switch (event.kind) {
    case "start":
      return agent;
    case "stop":
      return finish(agent, "done", now);
    case "fail":
      return finish(agent, "failed", now);
    case "blocked":
      return { ...agent, state: "blocked" };
    case "tool_start":
      return startCall(agent, event, now);
    case "tool_end":
      return endCall(agent, event, now);
  }
};

const isCurrent = (agent: AgentActivity, now: number): boolean =>
  agent.endedAt === null ? now - agent.lastEventAt < STALE_AGENT_MS : now - agent.endedAt < FINISHED_AGENT_TTL_MS;

export const pruneFinishedAgents = (agents: SessionAgentActivity, now: number): SessionAgentActivity =>
  Object.fromEntries(Object.entries(agents).filter(([, agent]) => isCurrent(agent, now)));

export const reduceAgentActivity = (
  agents: SessionAgentActivity,
  sessionId: string,
  event: ActivityEvent,
  now: number,
): SessionAgentActivity => {
  const agent = knownOrTyped(agents, sessionId, event, now);
  const updated = agent ? { ...agents, [agent.id]: { ...nextAgent(agent, event, now), lastEventAt: now } } : agents;
  return pruneFinishedAgents(updated, now);
};
