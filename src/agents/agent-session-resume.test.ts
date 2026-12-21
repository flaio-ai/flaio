import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// AgentSession spawns a PTY: stand in for it, keep the env (it names the sideband dir).
const spawnedEnvs: Array<Record<string, string>> = [];
const ptys: EventEmitter[] = [];
vi.mock("../terminal/pty-manager.js", () => ({
  PtyManager: class extends EventEmitter {
    pid = 4242;
    constructor() {
      super();
      ptys.push(this);
    }
    spawn(options: { env?: Record<string, string> }) {
      spawnedEnvs.push(options.env ?? {});
    }
    write() {}
    resize() {}
    kill() {}
  },
}));

import { AgentSession } from "./agent-session.js";
import { BaseDriver, type AgentStatus, type ModelInfo, type SpawnConfig } from "./drivers/base-driver.js";
import type { DetailedStatus } from "./sideband/status-resolver.js";
import { agentActivityStore, sessionAgentActivities } from "../store/agent-activity-store.js";

/** A driver named "claude" (Claude hook resolver) that never reads status off the screen. */
class ClaudeLikeDriver extends BaseDriver {
  readonly name = "claude";
  readonly displayName = "Claude";
  readonly command = "claude";
  async checkInstalled(): Promise<boolean> {
    return true;
  }
  protected defaultModels(): ModelInfo[] {
    return [];
  }
  override resolveCommand(): string {
    return this.command;
  }
  buildSpawnArgs(): SpawnConfig {
    return { command: this.command, args: [] };
  }
  buildResumeArgs(): SpawnConfig {
    return { command: this.command, args: ["--resume"] };
  }
  buildContinueArgs(): SpawnConfig {
    return { command: this.command, args: ["--continue"] };
  }
  detectStatus(): AgentStatus {
    return "running";
  }
}

// Hook events reach the session through the file watcher or, failing that, the safety poll.
const SETTLE = { timeout: 5_000 };

const sessions: AgentSession[] = [];

beforeEach(() => {
  spawnedEnvs.length = 0;
  ptys.length = 0;
});

afterEach(() => {
  sessions.splice(0).forEach((s) => s.kill());
});

async function startSession(): Promise<{ session: AgentSession; hook: (hook: string, payload: Record<string, unknown>) => void }> {
  const session = new AgentSession(new ClaudeLikeDriver(), { cwd: "/work/app" });
  sessions.push(session);
  await session.start();
  const dir = spawnedEnvs.at(-1)?.FLAIO_SIDEBAND_DIR ?? "";
  const eventsPath = path.join(dir, "events.jsonl");
  // What relay-hook.sh appends for each Claude Code hook.
  const hook = (name: string, payload: Record<string, unknown>) =>
    fs.appendFileSync(eventsPath, `${JSON.stringify({ hook: name, ...payload })}\n`);
  return { session, hook };
}

function recordStatuses(session: AgentSession): AgentStatus[] {
  const seen: AgentStatus[] = [];
  session.on("status", (s: AgentStatus) => seen.push(s));
  return seen;
}

const OLD = { session_id: "conv-old", transcript_path: "/t/conv-old.jsonl" };
const NEW = { session_id: "conv-new", transcript_path: "/t/conv-new.jsonl" };

describe("AgentSession: /resume inside a running Claude Code session", () => {
  it("does not go to exited on the old conversation's SessionEnd and tracks the resumed one", async () => {
    const { session, hook } = await startSession();
    const seen = recordStatuses(session);

    hook("SessionStart", { ...OLD, source: "startup" });
    hook("UserPromptSubmit", { ...OLD, prompt: "/resume" });
    await vi.waitFor(() => expect(session.status).toBe("running"), SETTLE);

    // /resume: Claude ends the current conversation and starts the picked one, same process.
    hook("SessionEnd", { ...OLD, reason: "resume" });
    hook("SessionStart", { ...NEW, source: "resume" });
    await vi.waitFor(() => expect(session.agentInfo.agentSessionId).toBe("conv-new"), SETTLE);
    expect(session.status).toBe("waiting_input");
    expect(session.agentInfo.transcriptPath).toBe("/t/conv-new.jsonl");

    // The agent keeps working in the resumed conversation: statuses keep tracking it.
    hook("UserPromptSubmit", { ...NEW, prompt: "carry on" });
    hook("PreToolUse", { ...NEW, tool_name: "Edit" });
    await vi.waitFor(() => expect(session.detailedStatus).toEqual({ state: "running", detail: "writing" }), SETTLE);
    expect(session.currentTool).toBe("Edit");
    hook("Stop", { ...NEW });
    await vi.waitFor(() => expect(session.status).toBe("waiting_input"), SETTLE);

    expect(seen).not.toContain("exited");
  });

  it("goes to exited when the claude process itself exits", async () => {
    const { session, hook } = await startSession();
    hook("SessionStart", { ...OLD, source: "startup" });
    hook("SessionEnd", { ...OLD, reason: "prompt_input_exit" });
    await vi.waitFor(() => expect(session.agentInfo.agentSessionId).toBe("conv-old"), SETTLE);
    expect(session.status).not.toBe("exited");

    ptys.at(-1)?.emit("exit", 0, undefined);
    expect(session.status).toBe("exited");
    expect(session.detailedStatus).toEqual({ state: "exited" });
  });
});

describe("AgentSession: detail changes within one status", () => {
  it("emits detail_change when the detail moves but the status stays running", async () => {
    const { session, hook } = await startSession();
    const details: DetailedStatus[] = [];
    session.on("detail_change", (d: DetailedStatus) => details.push(d));

    hook("UserPromptSubmit", { ...OLD, prompt: "go" });
    hook("SubagentStart", { ...OLD });
    hook("SubagentStop", { ...OLD });
    // The session is already "running" from the spawn: every one of these is a detail change.
    await vi.waitFor(() => expect(details).toHaveLength(3), SETTLE);
    expect(details).toEqual([
      { state: "running", detail: "thinking" },
      { state: "running", detail: "subagent" },
      { state: "running", detail: "thinking" },
    ]);
  });

  it("sends no detail_change for a hook that changes nothing", async () => {
    const { session, hook } = await startSession();
    const details: DetailedStatus[] = [];
    session.on("detail_change", (d: DetailedStatus) => details.push(d));

    hook("PostToolUse", { ...OLD });
    hook("PostToolUse", { ...OLD });
    hook("PostToolUse", { ...OLD });
    hook("Stop", { ...OLD });
    await vi.waitFor(() => expect(session.status).toBe("waiting_input"), SETTLE);
    // One move from the spawn's detail to thinking; Stop changes the status itself.
    expect(details).toEqual([{ state: "running", detail: "thinking" }]);
  });
});

describe("AgentSession: per-subagent activity", () => {
  afterEach(() => agentActivityStore.setState({ sessions: {} }));

  it("records each subagent's tool calls in the activity store and keeps the status word", async () => {
    const { session, hook } = await startSession();
    hook("SessionStart", { ...OLD, source: "startup" });
    hook("SubagentStart", { ...OLD, agent_id: "a1", agent_type: "Explore" });
    hook("PreToolUse", { ...OLD, agent_id: "a1", agent_type: "Explore", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/work/app/a.ts" } });
    await vi.waitFor(() => expect(sessionAgentActivities(agentActivityStore.getState(), session.id)).toHaveLength(1), SETTLE);

    const [agent] = sessionAgentActivities(agentActivityStore.getState(), session.id);
    expect(agent).toMatchObject({ type: "Explore", state: "working", calls: 1, lastTool: "Read", lastSubject: "/work/app/a.ts", lastIo: "read" });
    await vi.waitFor(() => expect(session.detailedStatus).toEqual({ state: "running", detail: "tool_use" }), SETTLE);
  });

  it("clears the session's subagents when the session is closed", async () => {
    const { session, hook } = await startSession();
    hook("SubagentStart", { ...OLD, agent_id: "a1", agent_type: "Explore" });
    await vi.waitFor(() => expect(sessionAgentActivities(agentActivityStore.getState(), session.id)).toHaveLength(1), SETTLE);
    session.kill();
    expect(agentActivityStore.getState().sessions[session.id]).toBeUndefined();
  });
});
