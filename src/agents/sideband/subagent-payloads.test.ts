import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface HookPayload {
  hook: string;
  agent_id?: string;
  agent_type?: string;
  tool_name?: string;
  tool_use_id?: string;
}

const events: HookPayload[] = readFileSync(new URL("./__fixtures__/subagent-parallel-events.jsonl", import.meta.url), "utf-8")
  .split("\n")
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line) as HookPayload);

const isToolEvent = (e: HookPayload) => e.hook === "PreToolUse" || e.hook === "PostToolUse";
const started = new Map(events.filter((e) => e.hook === "SubagentStart").map((e) => [e.agent_id, e.agent_type]));

describe("Claude Code subagent hook payloads (CC 2.1.353, two parallel Task subagents)", () => {
  it("starts each subagent with an agent_id and its type", () => {
    expect([...started.values()].toSorted()).toEqual(["Explore", "general-purpose"]);
  });

  it("tags every subagent tool call with the agent_id and agent_type of its SubagentStart", () => {
    const subagentTools = events.filter((e) => isToolEvent(e) && e.agent_id);
    expect(subagentTools.length).toBeGreaterThan(0);
    subagentTools.forEach((e) => expect(started.get(e.agent_id)).toBe(e.agent_type));
  });

  it("interleaves the two subagents' calls, so attribution needs agent_id, not order", () => {
    const owners = events.filter((e) => isToolEvent(e) && e.agent_id).map((e) => e.agent_id);
    const switches = owners.filter((id, i) => i > 0 && id !== owners[i - 1]).length;
    expect(switches).toBeGreaterThan(1);
  });

  it("leaves agent_id off the main session's own tool calls", () => {
    const agentCalls = events.filter((e) => isToolEvent(e) && e.tool_name === "Agent");
    expect(agentCalls.length).toBe(4);
    agentCalls.forEach((e) => expect(e.agent_id).toBeUndefined());
  });

  it("pairs Pre and Post by tool_use_id within one agent", () => {
    const posts = events.filter((e) => e.hook === "PostToolUse");
    posts.forEach((post) => {
      const pre = events.find((e) => e.hook === "PreToolUse" && e.tool_use_id === post.tool_use_id);
      expect(pre?.agent_id).toBe(post.agent_id);
    });
  });

  it("emits a SubagentStop with an empty agent_type and no SubagentStart for internal agents", () => {
    const internal = events.filter((e) => e.hook === "SubagentStop" && !e.agent_type);
    expect(internal.length).toBeGreaterThan(0);
    internal.forEach((e) => expect(started.has(e.agent_id)).toBe(false));
  });
});
