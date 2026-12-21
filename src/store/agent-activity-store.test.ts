import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeHookEvent } from "../agents/sideband/sideband-receiver.js";
import { FINISHED_AGENT_TTL_MS, PULSE_MS, STALE_AGENT_MS } from "../agents/activity/activity-reducer.js";
import {
  agentActivityStore,
  pruneAgentActivity,
  recordAgentActivity,
  removeSessionActivity,
  sessionAgentActivities,
} from "./agent-activity-store.js";

const hook = (raw: Record<string, unknown>) => normalizeHookEvent(raw);
const startHook = (id: string) => hook({ hook: "SubagentStart", agent_id: id, agent_type: "Explore" });
const stopHook = (id: string) => hook({ hook: "SubagentStop", agent_id: id, agent_type: "Explore" });

afterEach(() => {
  vi.useRealTimers();
  agentActivityStore.setState({ sessions: {} });
});

describe("agentActivityStore", () => {
  it("keeps each session's subagents apart", () => {
    recordAgentActivity("tab-1", startHook("a1"), 1_000);
    recordAgentActivity("tab-2", startHook("b1"), 1_000);
    const state = agentActivityStore.getState();
    expect(sessionAgentActivities(state, "tab-1").map((a) => a.id)).toEqual(["a1"]);
    expect(sessionAgentActivities(state, "tab-2").map((a) => a.id)).toEqual(["b1"]);
    expect(sessionAgentActivities(state, "tab-3")).toEqual([]);
  });

  it("does not touch state for hooks that are not subagent activity", () => {
    const before = agentActivityStore.getState();
    recordAgentActivity("tab-1", hook({ hook: "PreToolUse", tool_name: "Read" }), 1_000);
    recordAgentActivity("tab-1", hook({ hook: "SubagentStop", agent_id: "internal", agent_type: "" }), 1_000);
    expect(agentActivityStore.getState().sessions["tab-1"] ?? {}).toEqual({});
    expect(before.sessions).toEqual({});
  });

  it("forgets a session when it closes", () => {
    recordAgentActivity("tab-1", startHook("a1"), 1_000);
    recordAgentActivity("tab-2", startHook("b1"), 1_000);
    removeSessionActivity("tab-1");
    expect(Object.keys(agentActivityStore.getState().sessions)).toEqual(["tab-2"]);
  });

  it("prunes finished agents and empty sessions", () => {
    recordAgentActivity("tab-1", startHook("a1"), 1_000);
    recordAgentActivity("tab-1", stopHook("a1"), 2_000);
    recordAgentActivity("tab-2", startHook("b1"), 1_000);
    pruneAgentActivity(2_000 + FINISHED_AGENT_TTL_MS);
    expect(Object.keys(agentActivityStore.getState().sessions)).toEqual(["tab-2"]);
  });

  it("schedules a prune when a subagent finishes, so its row goes away without further events", () => {
    vi.useFakeTimers();
    recordAgentActivity("tab-1", startHook("a1"));
    recordAgentActivity("tab-1", stopHook("a1"));
    expect(sessionAgentActivities(agentActivityStore.getState(), "tab-1")).toHaveLength(1);
    vi.advanceTimersByTime(FINISHED_AGENT_TTL_MS + 200);
    expect(sessionAgentActivities(agentActivityStore.getState(), "tab-1")).toEqual([]);
  });
});

describe("agentActivityStore stale agents", () => {
  const blockHook = (id: string) => hook({ hook: "PermissionRequest", agent_id: id, agent_type: "Explore", tool_name: "Bash" });
  const sessionStart = (source: string) => hook({ hook: "SessionStart", source });

  it("clears a session's subagents when /clear or /resume starts a new conversation", () => {
    recordAgentActivity("tab-1", startHook("a1"), 1_000);
    recordAgentActivity("tab-2", startHook("b1"), 1_000);
    recordAgentActivity("tab-1", sessionStart("clear"), 2_000);
    expect(sessionAgentActivities(agentActivityStore.getState(), "tab-1")).toEqual([]);
    expect(sessionAgentActivities(agentActivityStore.getState(), "tab-2")).toHaveLength(1);
    recordAgentActivity("tab-2", sessionStart("resume"), 2_000);
    expect(agentActivityStore.getState().sessions).toEqual({});
  });

  it("keeps subagents across a compact, which happens mid-turn", () => {
    recordAgentActivity("tab-1", startHook("a1"), 1_000);
    recordAgentActivity("tab-1", sessionStart("compact"), 2_000);
    expect(sessionAgentActivities(agentActivityStore.getState(), "tab-1")).toHaveLength(1);
  });

  it("keeps working subagents after the parent's Stop, since background agents outlive the turn", () => {
    recordAgentActivity("tab-1", startHook("a1"), 1_000);
    recordAgentActivity("tab-1", hook({ hook: "Stop" }), 2_000);
    expect(sessionAgentActivities(agentActivityStore.getState(), "tab-1").map((a) => a.state)).toEqual(["working"]);
  });

  it("drops an interrupted subagent that never sends a stop once it has been quiet too long", () => {
    vi.useFakeTimers({ now: 10_000 });
    recordAgentActivity("tab-1", startHook("a1"));
    recordAgentActivity("tab-1", blockHook("a1"));
    expect(sessionAgentActivities(agentActivityStore.getState(), "tab-1").map((a) => a.state)).toEqual(["blocked"]);
    vi.advanceTimersByTime(STALE_AGENT_MS - 1_000);
    expect(sessionAgentActivities(agentActivityStore.getState(), "tab-1")).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    expect(agentActivityStore.getState().sessions).toEqual({});
  });

  it("sweeps a quiet session's stale subagents when another session reports activity", () => {
    recordAgentActivity("tab-1", startHook("a1"), 1_000);
    recordAgentActivity("tab-2", startHook("b1"), 1_000 + STALE_AGENT_MS);
    expect(Object.keys(agentActivityStore.getState().sessions)).toEqual(["tab-2"]);
  });

  it("keeps a subagent that is still active past the stale window", () => {
    recordAgentActivity("tab-1", startHook("a1"), 1_000);
    recordAgentActivity("tab-1", hook({ hook: "PreToolUse", agent_id: "a1", agent_type: "Explore", tool_name: "Read", tool_input: {} }), STALE_AGENT_MS);
    pruneAgentActivity(STALE_AGENT_MS + 5_000);
    expect(sessionAgentActivities(agentActivityStore.getState(), "tab-1")).toHaveLength(1);
  });
});

describe("agentActivityStore clock", () => {
  it("moves the clock on each event and again when a tool pulse ends, so rows stop pulsing on their own", () => {
    vi.useFakeTimers({ now: 10_000 });
    recordAgentActivity("tab-1", startHook("a1"));
    recordAgentActivity("tab-1", hook({ hook: "PreToolUse", agent_id: "a1", agent_type: "Explore", tool_name: "Read", tool_input: {} }));
    const [agent] = sessionAgentActivities(agentActivityStore.getState(), "tab-1");
    expect(agentActivityStore.getState().clock).toBeLessThan(agent?.pulseUntil ?? 0);
    vi.advanceTimersByTime(PULSE_MS + 100);
    expect(agentActivityStore.getState().clock).toBeGreaterThanOrEqual(agent?.pulseUntil ?? Infinity);
  });
});
