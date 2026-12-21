import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SessionAgentActivity } from "../../contracts/agent-activity.js";
import { normalizeHookEvent } from "../sideband/sideband-receiver.js";
import { toActivityEvent, type ActivityEvent } from "./activity-event.js";
import { FINISHED_AGENT_TTL_MS, PULSE_MS, RECENT_CALLS_LIMIT, reduceAgentActivity } from "./activity-reducer.js";

const SESSION = "tab-1";

const hook = (raw: Record<string, unknown>) => normalizeHookEvent(raw);

const event = (raw: Record<string, unknown>): ActivityEvent => {
  const parsed = toActivityEvent(hook(raw));
  if (!parsed) throw new Error(`not an activity event: ${JSON.stringify(raw)}`);
  return parsed;
};

const apply = (events: readonly ActivityEvent[], start: SessionAgentActivity = {}, now = 1_000): SessionAgentActivity =>
  events.reduce((agents, e, i) => reduceAgentActivity(agents, SESSION, e, now + i), start);

const start = (id: string, type = "Explore") => event({ hook: "SubagentStart", agent_id: id, agent_type: type });
const pre = (id: string, tool: string, input: Record<string, unknown>, toolUseId: string, type = "Explore") =>
  event({ hook: "PreToolUse", agent_id: id, agent_type: type, tool_name: tool, tool_input: input, tool_use_id: toolUseId });
const post = (id: string, toolUseId: string, type = "Explore") =>
  event({ hook: "PostToolUse", agent_id: id, agent_type: type, tool_use_id: toolUseId });
const failure = (id: string, toolUseId: string, type = "Explore") =>
  event({ hook: "PostToolUseFailure", agent_id: id, agent_type: type, tool_use_id: toolUseId, error: "exit 1" });
const stop = (id: string, type = "Explore") => event({ hook: "SubagentStop", agent_id: id, agent_type: type });

describe("toActivityEvent", () => {
  it("ignores the main session's own events and events without an agent id", () => {
    expect(toActivityEvent(hook({ hook: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/a" } }))).toBeNull();
    expect(toActivityEvent(hook({ hook: "SubagentStart", agent_id: "", agent_type: "Explore" }))).toBeNull();
    expect(toActivityEvent(hook({ hook: "Stop", agent_id: "a1" }))).toBeNull();
  });

  it("skips the harness hand-back call a subagent makes to deliver its report", () => {
    expect(toActivityEvent(hook({ hook: "PreToolUse", agent_id: "a1", tool_name: "SubagentHandback", tool_input: { message: "done" } }))).toBeNull();
    expect(toActivityEvent(hook({ hook: "PostToolUse", agent_id: "a1", tool_name: "SubagentHandback" }))).toBeNull();
  });

  it("drops a PreToolUse without a tool name and tolerates a malformed tool_input", () => {
    expect(toActivityEvent(hook({ hook: "PreToolUse", agent_id: "a1" }))).toBeNull();
    expect(event({ hook: "PreToolUse", agent_id: "a1", tool_name: "Bash", tool_input: "rm -rf /" })).toMatchObject({ input: {} });
  });

  it("strips terminal escapes from the agent type and tool name it will draw", () => {
    expect(
      event({ hook: "PreToolUse", agent_id: "a1", agent_type: "Exp\u001b[2Jlore\u0007", tool_name: "mcp__x\u001b]0;t\u0007", tool_input: {} }),
    ).toMatchObject({ agentType: "Explore", tool: "mcp__x" });
    expect(toActivityEvent(hook({ hook: "SubagentStart", agent_id: "a1", agent_type: "\u001b[2J" }))).toMatchObject({ agentType: null });
  });
});

describe("reduceAgentActivity", () => {
  it("tracks a subagent from start to stop", () => {
    const agents = apply([
      start("a1"),
      pre("a1", "Read", { file_path: "/repo/a.ts" }, "t1"),
      post("a1", "t1"),
      pre("a1", "Bash", { command: "rm -rf dist" }, "t2"),
      post("a1", "t2"),
      stop("a1"),
    ]);
    expect(agents.a1).toMatchObject({
      id: "a1",
      parentSessionId: SESSION,
      type: "Explore",
      state: "done",
      calls: 2,
      errors: 0,
      lastTool: "Bash",
      lastSubject: "rm -rf dist",
      lastIo: "write",
      startedAt: 1_000,
      endedAt: 1_005,
    });
    expect(agents.a1?.recentCalls.map((c) => [c.tool, c.io, c.endedAt !== null])).toEqual([
      ["Read", "read", true],
      ["Bash", "write", true],
    ]);
  });

  it("pulses on each tool call", () => {
    const agents = apply([start("a1"), pre("a1", "Read", { file_path: "/a" }, "t1")]);
    expect(agents.a1?.pulseUntil).toBe(1_001 + PULSE_MS);
  });

  it("counts failed calls as errors and marks the call failed", () => {
    const agents = apply([start("a1"), pre("a1", "Bash", { command: "npm test" }, "t1"), failure("a1", "t1")]);
    expect(agents.a1?.errors).toBe(1);
    expect(agents.a1?.recentCalls[0]).toMatchObject({ failed: true, endedAt: 1_002 });
  });

  it("keeps a call open when its PostToolUse never arrives", () => {
    const agents = apply([start("a1"), pre("a1", "Bash", { command: "ls" }, "t1"), pre("a1", "Read", { file_path: "/a" }, "t2"), post("a1", "t2")]);
    expect(agents.a1?.recentCalls.map((c) => c.endedAt)).toEqual([null, 1_003]);
  });

  it(`keeps only the last ${RECENT_CALLS_LIMIT} calls but counts all of them`, () => {
    const calls = Array.from({ length: 15 }, (_, i) => pre("a1", "Read", { file_path: `/f${i}` }, `t${i}`));
    const agents = apply([start("a1"), ...calls]);
    expect(agents.a1?.calls).toBe(15);
    expect(agents.a1?.recentCalls).toHaveLength(RECENT_CALLS_LIMIT);
    expect(agents.a1?.recentCalls[0]?.subject).toBe("/f3");
  });

  it("goes blocked on a permission request and back to working when the tool finishes", () => {
    const blocked = apply([start("a1"), pre("a1", "Bash", { command: "rm x" }, "t1"), event({ hook: "PermissionRequest", agent_id: "a1", agent_type: "Explore" })]);
    expect(blocked.a1?.state).toBe("blocked");
    expect(apply([post("a1", "t1")], blocked, 2_000).a1?.state).toBe("working");
  });

  it("marks a subagent failed on StopFailure", () => {
    expect(apply([start("a1"), event({ hook: "StopFailure", agent_id: "a1", agent_type: "Explore" })]).a1?.state).toBe("failed");
  });

  it("ignores stops and calls from untyped agents it never saw start", () => {
    const agents = apply([
      event({ hook: "SubagentStop", agent_id: "internal", agent_type: "" }),
      event({ hook: "PreToolUse", agent_id: "internal", tool_name: "Read", tool_input: {} }),
    ]);
    expect(agents).toEqual({});
  });

  it("adds a typed agent first seen mid-run, keeping unknown fields null", () => {
    const agents = apply([pre("late", "Grep", { pattern: "x" }, "t1", "general-purpose")]);
    expect(agents.late).toMatchObject({ type: "general-purpose", state: "working", calls: 1, lastIo: "read" });
    const untypedTool = apply([pre("late", "WebFetch", { url: "https://x" }, "t2")], agents, 2_000);
    expect(untypedTool.late).toMatchObject({ lastTool: "WebFetch", lastIo: null });
  });

  it(`drops finished agents ${FINISHED_AGENT_TTL_MS / 1000}s after they end, and keeps working ones`, () => {
    const agents = apply([start("a1"), start("a2"), stop("a1")]);
    const later = reduceAgentActivity(agents, SESSION, start("a3"), 1_002 + FINISHED_AGENT_TTL_MS);
    expect(Object.keys(later).sort()).toEqual(["a2", "a3"]);
  });

  it("attributes the interleaved calls of two parallel subagents from a real capture", () => {
    const events = readFileSync(new URL("../sideband/__fixtures__/subagent-parallel-events.jsonl", import.meta.url), "utf-8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => toActivityEvent(hook(JSON.parse(line) as Record<string, unknown>)))
      .filter((e): e is ActivityEvent => e !== null);
    const agents = apply(events);
    const byType = Object.values(agents).map((a) => [a.type, a.state, a.calls, a.errors]);
    expect(byType.sort()).toEqual([
      ["Explore", "done", 4, 0],
      ["general-purpose", "done", 4, 0],
    ]);
    Object.values(agents).forEach((agent) => {
      expect(agent.recentCalls.every((call) => call.subject !== null)).toBe(true);
      expect(agent.lastSubject).toMatch(/FLAIO-SPIKE-[AB]-done/);
      expect(agent.lastIo).toBe("read");
    });
  });
});
