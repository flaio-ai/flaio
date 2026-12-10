import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OrchestratorConfig } from "../config/config.js";
import { handleToolCall, type ToolContext } from "../mcp/tool-handlers.js";
import { _clearToolHandlers } from "../mcp/tool-registry.js";
import type { SessionState } from "../store/app-store.js";
import { ActivityLog } from "./activity-log.js";
import {
  _clearStartedByOrchestrator,
  createOrchestratorTools,
  looksLikePermissionPrompt,
  MAX_ORCHESTRATOR_SESSIONS,
  NOTIFY_PER_HOUR,
  OrchestratorRefusal,
  registerOrchestratorTools,
  START_PROMPT_MAX,
  wasStartedByOrchestrator,
  type OrchestratorToolDeps,
  type SessionHandle,
} from "./tools.js";

const ORCH = "session-1";
const ctx: ToolContext = { ticketId: null, jobId: null, sessionId: ORCH, worktreePath: "/orch", toolset: "orchestrator" };

class FakeSession implements SessionHandle {
  status: SessionState["status"] = "idle";
  detailedStatus: SessionHandle["detailedStatus"] = { state: "idle" };
  screen: string[] = [];
  writes: string[] = [];
  started: Array<{ prompt?: string; model?: string } | undefined> = [];
  failStart = false;
  constructor(readonly id: string) {}
  getPlainText(maxLines?: number): string[] {
    return maxLines ? this.screen.slice(-maxLines) : [...this.screen];
  }
  write(data: string): void {
    this.writes.push(data);
  }
  async start(options?: { prompt?: string; model?: string }): Promise<void> {
    if (this.failStart) throw new Error("spawn ENOENT");
    this.started.push(options);
    this.status = "running";
  }
}

interface World {
  deps: OrchestratorToolDeps;
  tools: ReturnType<typeof createOrchestratorTools>;
  log: ActivityLog;
  config: OrchestratorConfig;
  states: SessionState[];
  handles: Map<string, FakeSession>;
  closed: string[];
  expected: string[];
  notified: Array<{ message: string; urgency: string }>;
  add(id: string, patch?: Partial<SessionState>): FakeSession;
  clock: { now: number };
  failNextStart: { value: boolean };
  installed: { value: boolean };
}

let root: string;
let allowed: string;
let w: World;

function world(): World {
  const log = new ActivityLog({ filePath: null });
  const config: OrchestratorConfig = {
    enabled: true,
    driver: "claude",
    allowedDirs: [allowed],
    wakeOn: [],
    dailyWakeLimit: 50,
  };
  const states: SessionState[] = [];
  const handles = new Map<string, FakeSession>();
  const closed: string[] = [];
  const expected: string[] = [];
  const notified: Array<{ message: string; urgency: string }> = [];
  const clock = { now: 1_000_000 };
  const failNextStart = { value: false };
  const installed = { value: true };
  let next = 2;
  const add = (id: string, patch: Partial<SessionState> = {}): FakeSession => {
    const handle = new FakeSession(id);
    handle.status = patch.status ?? "running";
    handles.set(id, handle);
    states.push({ id, driverName: "claude", displayName: "Claude Code", cwd: "/work/app", status: handle.status, ...patch });
    return handle;
  };
  const deps: OrchestratorToolDeps = {
    getConfig: () => config,
    getOrchestratorSessionId: () => ORCH,
    listSessions: () => states,
    getSession: (id) => handles.get(id) ?? null,
    createSession: (driverName, cwd) => {
      const handle = add(`session-${next++}`, { driverName, cwd, status: "idle" });
      handle.failStart = failNextStart.value;
      failNextStart.value = false;
      return handle;
    },
    closeSession: (id) => {
      closed.push(id);
      handles.delete(id);
      const i = states.findIndex((s) => s.id === id);
      if (i >= 0) states.splice(i, 1);
    },
    getDriver: (name) => (name === "claude" || name === "codex" ? { name, checkInstalled: async () => installed.value } : undefined),
    getTicketId: (id) => (id === "session-9" ? "T-9" : undefined),
    lastActivityAt: (id) => (id === "session-9" ? 42 : null),
    expectExit: (id) => expected.push(id),
    notify: async (n) => {
      notified.push(n);
    },
    log,
    started: new Set<string>(),
    now: () => clock.now,
    submitDelayMs: 1,
  };
  add(ORCH, { displayName: "Orchestrator (Claude Code)", isOrchestrator: true, cwd: "/orch", status: "running" });
  return { deps, tools: createOrchestratorTools(deps), log, config, states, handles, closed, expected, notified, add, clock, failNextStart, installed };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-orch-tools-")));
  allowed = path.join(root, "work");
  fs.mkdirSync(path.join(allowed, "app"), { recursive: true });
  fs.mkdirSync(path.join(root, "private"), { recursive: true });
  _clearToolHandlers();
  _clearStartedByOrchestrator();
  w = world();
});

afterEach(() => {
  _clearToolHandlers();
  fs.rmSync(root, { recursive: true, force: true });
});

const last = () => w.log.entries().at(-1);

describe("caller check", () => {
  it("refuses every tool to a session that is not the running orchestrator, and logs it", async () => {
    const other: ToolContext = { ...ctx, sessionId: "session-7" };
    await expect(w.tools.list_sessions(other, {})).rejects.toThrow(OrchestratorRefusal);
    await expect(w.tools.stop_session({ ...ctx, toolset: "session" }, { sessionId: "session-9" })).rejects.toThrow(/only the running orchestrator/);
    await expect(w.tools.notify_user({ ...ctx, sessionId: null }, { message: "x", urgency: "normal" })).rejects.toThrow(OrchestratorRefusal);
    expect(w.log.entries().map((e) => [e.action, e.outcome])).toEqual([
      ["list_sessions", "refused"],
      ["stop_session", "refused"],
      ["notify_user", "refused"],
    ]);
    expect(w.closed).toEqual([]);
    expect(w.notified).toEqual([]);
  });

  it("refuses when no orchestrator session is running", async () => {
    w.deps.getOrchestratorSessionId = () => null;
    const tools = createOrchestratorTools(w.deps);
    await expect(tools.list_sessions(ctx, {})).rejects.toThrow(OrchestratorRefusal);
  });
});

describe("list_sessions", () => {
  it("reports every session with nulls for unknown values and flags the orchestrator", async () => {
    w.add("session-9", {
      driverName: "codex",
      displayName: "Codex",
      cwd: "/work/api",
      status: "waiting_input",
      detailedStatus: { state: "waiting_input", detail: "prompt" },
      currentTool: "Bash",
      modelId: "gpt-x",
      totalCostUsd: 1.25,
      usedPercentage: 40,
      totalLinesAdded: 10,
      totalLinesRemoved: 2,
    });
    const { sessions } = await w.tools.list_sessions(ctx, {});
    expect(sessions).toEqual([
      {
        sessionId: ORCH,
        driver: "claude",
        displayName: "Orchestrator (Claude Code)",
        cwd: "/orch",
        status: "running",
        detailedStatus: null,
        currentTool: null,
        model: null,
        costUsd: null,
        contextUsedPercent: null,
        linesAdded: null,
        linesRemoved: null,
        ticketId: null,
        lastActivityAt: w.clock.now,
        isOrchestrator: true,
      },
      {
        sessionId: "session-9",
        driver: "codex",
        displayName: "Codex",
        cwd: "/work/api",
        status: "waiting_input",
        detailedStatus: "prompt",
        currentTool: "Bash",
        model: "gpt-x",
        costUsd: 1.25,
        contextUsedPercent: 40,
        linesAdded: 10,
        linesRemoved: 2,
        ticketId: "T-9",
        lastActivityAt: 42,
        isOrchestrator: false,
      },
    ]);
    expect(last()).toMatchObject({ type: "tool", action: "list_sessions", outcome: "ok", detail: "2 session(s)" });
  });
});

describe("read_session", () => {
  it("returns the last lines without the blank rows at the end of the buffer", async () => {
    const s = w.add("session-9");
    s.screen = ["one", "two", "", "three", "", ""];
    await expect(w.tools.read_session(ctx, { sessionId: "session-9", maxLines: 100 })).resolves.toEqual({
      sessionId: "session-9",
      lines: ["one", "two", "", "three"],
      truncated: false,
    });
    await expect(w.tools.read_session(ctx, { sessionId: "session-9", maxLines: 2 })).resolves.toEqual({
      sessionId: "session-9",
      lines: ["", "three"],
      truncated: true,
    });
  });

  it("cuts very long lines", async () => {
    w.add("session-9").screen = ["x".repeat(5000)];
    const out = await w.tools.read_session(ctx, { sessionId: "session-9", maxLines: 10 });
    expect(out.lines[0]?.length).toBe(1001);
  });

  it("refuses an unknown session", async () => {
    await expect(w.tools.read_session(ctx, { sessionId: "session-404", maxLines: 10 })).rejects.toThrow(/no session session-404/);
    expect(last()).toMatchObject({ action: "read_session", outcome: "refused" });
  });
});

describe("start_session", () => {
  const start = (input: Partial<{ driver: string; cwd: string; prompt: string; model: string }> = {}) =>
    w.tools.start_session(ctx, { driver: "claude", cwd: path.join(allowed, "app"), ...input });

  it("starts a session in an allowed directory and remembers it started it", async () => {
    const { sessionId } = await start({ prompt: "Fix the login bug\x1b[0m", model: "claude-sonnet-4-6" });
    const handle = w.handles.get(sessionId);
    expect(handle?.started).toEqual([{ prompt: "Fix the login bug[0m", model: "claude-sonnet-4-6" }]);
    expect(w.states.find((s) => s.id === sessionId)?.cwd).toBe(path.join(allowed, "app"));
    expect(w.deps.started?.has(sessionId)).toBe(true);
    expect(last()).toMatchObject({ action: "start_session", outcome: "ok" });
    expect(last()?.detail).toContain(sessionId);
  });

  it("records sessions it started in the process-wide registry by default", async () => {
    const tools = createOrchestratorTools({ ...w.deps, started: undefined });
    const { sessionId } = await tools.start_session(ctx, { driver: "claude", cwd: allowed });
    expect(wasStartedByOrchestrator(sessionId)).toBe(true);
    expect(wasStartedByOrchestrator("session-404")).toBe(false);
  });

  it("refuses when the orchestrator is disabled", async () => {
    w.config.enabled = false;
    await expect(start()).rejects.toThrow(/disabled/);
  });

  it("refuses directories outside allowedDirs, traversal and symlink escapes", async () => {
    await expect(start({ cwd: path.join(root, "private") })).rejects.toThrow(/outside orchestrator\.allowedDirs/);
    await expect(start({ cwd: `${allowed}/app/../../private` })).rejects.toThrow(/outside/);
    fs.symlinkSync(path.join(root, "private"), path.join(allowed, "link"));
    await expect(start({ cwd: path.join(allowed, "link") })).rejects.toThrow(/outside/);
    await expect(start({ cwd: "app" })).rejects.toThrow(/absolute/);
    await expect(start({ cwd: path.join(allowed, "missing") })).rejects.toThrow(/does not exist/);
    w.config.allowedDirs = [];
    await expect(start()).rejects.toThrow(/no directories are allowed/);
    expect(w.states).toHaveLength(1);
    expect(w.log.entries().every((e) => e.action === "start_session" && e.outcome === "refused")).toBe(true);
    expect(w.log.entries()).toHaveLength(6);
  });

  it("refuses unknown or unsafe drivers and unsafe models", async () => {
    await expect(start({ driver: "nope" })).rejects.toThrow(/unknown driver/);
    await expect(start({ driver: "--dangerously" })).rejects.toThrow(/invalid driver/);
    await expect(start({ model: "--dangerously-skip-permissions" })).rejects.toThrow(/invalid model/);
    await expect(start({ model: "a b" })).rejects.toThrow(/invalid model/);
    expect(w.states).toHaveLength(1);
  });

  it("refuses a driver that is not installed", async () => {
    w.installed.value = false;
    await expect(start()).rejects.toThrow(/not installed/);
    expect(w.states).toHaveLength(1);
  });

  it("refuses prompts that are too long, empty after cleaning, or look like a flag", async () => {
    await expect(start({ prompt: "x".repeat(START_PROMPT_MAX + 1) })).rejects.toThrow(/longer than/);
    await expect(start({ prompt: "\x1b\x07" })).rejects.toThrow(/empty/);
    await expect(start({ prompt: "  --dangerously-skip-permissions" })).rejects.toThrow(/must not start with/);
    expect(w.states).toHaveLength(1);
  });

  it("caps the sessions it started that are still running", async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_ORCHESTRATOR_SESSIONS; i++) ids.push((await start()).sessionId);
    // sessions started by the user do not count
    w.add("session-90");
    await expect(start()).rejects.toThrow(new RegExp(`limit ${MAX_ORCHESTRATOR_SESSIONS}`));
    expect(last()).toMatchObject({ action: "start_session", outcome: "refused" });

    // an exited one frees a slot, and so does a closed one
    const first = w.states.find((s) => s.id === ids[0]);
    if (first) first.status = "exited";
    await expect(start()).resolves.toMatchObject({ sessionId: expect.any(String) });
    await expect(start()).rejects.toThrow(/limit/);
    w.deps.closeSession(ids[1] as string);
    await expect(start()).resolves.toMatchObject({ sessionId: expect.any(String) });
  });

  it("closes the session and reports an error when the agent fails to start", async () => {
    w.failNextStart.value = true;
    await expect(start()).rejects.toThrow(/failed to start: spawn ENOENT/);
    expect(w.states).toHaveLength(1);
    expect(w.closed).toHaveLength(1);
    expect(w.deps.started?.size).toBe(0);
    expect(last()).toMatchObject({ action: "start_session", outcome: "error" });
  });
});

describe("send_to_session", () => {
  it("types the text and presses Enter separately", async () => {
    const s = w.add("session-9", { status: "waiting_input" });
    await expect(w.tools.send_to_session(ctx, { sessionId: "session-9", text: "run the tests", submit: true })).resolves.toEqual({ ok: true });
    expect(s.writes).toEqual(["run the tests", "\r"]);
    expect(last()).toMatchObject({ action: "send_to_session", outcome: "ok", detail: "session-9 submitted" });
  });

  it("types without Enter when submit is false, and pastes several lines as one input", async () => {
    const s = w.add("session-9", { status: "waiting_input" });
    await w.tools.send_to_session(ctx, { sessionId: "session-9", text: "line 1\nline 2", submit: false });
    expect(s.writes).toEqual(["\x1b[200~line 1\rline 2\x1b[201~"]);
  });

  it("strips control characters so text can never be a key press", async () => {
    const s = w.add("session-9", { status: "waiting_input" });
    await w.tools.send_to_session(ctx, { sessionId: "session-9", text: "\x03abort\x1b[A\x04", submit: false });
    expect(s.writes).toEqual(["abort[A"]);
    await expect(w.tools.send_to_session(ctx, { sessionId: "session-9", text: "\x03\x1b", submit: true })).rejects.toThrow(/empty/);
    expect(s.writes).toHaveLength(1);
  });

  it("refuses a session that is waiting for a permission, whichever signal says so", async () => {
    const cases: Array<(s: FakeSession, st: SessionState) => void> = [
      (_s, st) => { st.status = "waiting_permission"; },
      (_s, st) => { st.detailedStatus = { state: "waiting_permission", detail: "tool_approval" }; },
      (s) => { s.status = "waiting_permission"; },
      (s) => { s.detailedStatus = { state: "waiting_permission", detail: "tool_approval" }; },
    ];
    for (const [i, arrange] of cases.entries()) {
      const id = `session-${20 + i}`;
      const s = w.add(id, { status: "running" });
      arrange(s, w.states.find((x) => x.id === id) as SessionState);
      await expect(w.tools.send_to_session(ctx, { sessionId: id, text: "1", submit: true })).rejects.toThrow(/waiting for a permission decision/);
      expect(s.writes).toEqual([]);
      expect(last()).toMatchObject({ action: "send_to_session", outcome: "refused" });
    }
  });

  it("refuses when the screen shows an approval dialog even though the status says waiting for input", async () => {
    const s = w.add("session-9", { status: "waiting_input" });
    s.screen = ["Bash(rm -rf build)", "Do you want to proceed?", "❯ 1. Yes", "  2. Yes, and don't ask again", "  3. No, and tell Claude what to do differently", "", ""];
    await expect(w.tools.send_to_session(ctx, { sessionId: "session-9", text: "1", submit: true })).rejects.toThrow(/approval or trust dialog/);
    expect(s.writes).toEqual([]);
  });

  it("does not press Enter when a permission prompt appears while typing", async () => {
    const s = w.add("session-9", { status: "waiting_input" });
    const state = w.states.find((x) => x.id === "session-9") as SessionState;
    s.write = (data: string) => {
      s.writes.push(data);
      state.status = "waiting_permission";
    };
    await expect(w.tools.send_to_session(ctx, { sessionId: "session-9", text: "go on", submit: true })).rejects.toThrow(/Enter was not pressed/);
    expect(s.writes).toEqual(["go on"]);
    expect(last()).toMatchObject({ outcome: "refused" });
  });

  it("refuses its own session, unknown, exited and non-interactive sessions", async () => {
    await expect(w.tools.send_to_session(ctx, { sessionId: ORCH, text: "hi", submit: true })).rejects.toThrow(/your own session/);
    await expect(w.tools.send_to_session(ctx, { sessionId: "session-404", text: "hi", submit: true })).rejects.toThrow(/no session/);
    w.add("session-8", { status: "exited" });
    await expect(w.tools.send_to_session(ctx, { sessionId: "session-8", text: "hi", submit: true })).rejects.toThrow(/has exited/);
    const print = w.add("session-7", { status: "running", interactive: false });
    await expect(w.tools.send_to_session(ctx, { sessionId: "session-7", text: "hi", submit: true })).rejects.toThrow(/non-interactive/);
    expect(print.writes).toEqual([]);
    expect(w.handles.get(ORCH)?.writes).toEqual([]);
  });
});

describe("stop_session", () => {
  it("closes the session and marks its exit as expected", async () => {
    w.add("session-9");
    await expect(w.tools.stop_session(ctx, { sessionId: "session-9" })).resolves.toEqual({ ok: true });
    expect(w.closed).toEqual(["session-9"]);
    expect(w.expected).toEqual(["session-9"]);
    expect(last()).toMatchObject({ action: "stop_session", outcome: "ok", detail: "session-9" });
  });

  it("never closes the orchestrator session", async () => {
    await expect(w.tools.stop_session(ctx, { sessionId: ORCH })).rejects.toThrow(/cannot stop the orchestrator/);
    expect(w.closed).toEqual([]);
    expect(last()).toMatchObject({ action: "stop_session", outcome: "refused" });
  });

  it("refuses an unknown session", async () => {
    await expect(w.tools.stop_session(ctx, { sessionId: "session-404" })).rejects.toThrow(/no session/);
    expect(w.closed).toEqual([]);
  });
});

describe("notify_user", () => {
  it("passes the cleaned message on and logs it", async () => {
    await expect(w.tools.notify_user(ctx, { message: "Build is green\x07 ", urgency: "high" })).resolves.toEqual({ ok: true });
    expect(w.notified).toEqual([{ message: "Build is green", urgency: "high" }]);
    expect(last()).toMatchObject({ action: "notify_user", outcome: "ok", detail: "[high] Build is green" });
  });

  it("refuses an empty message and more than the hourly limit", async () => {
    await expect(w.tools.notify_user(ctx, { message: "\x1b\x07", urgency: "normal" })).rejects.toThrow(/empty/);
    for (let i = 0; i < NOTIFY_PER_HOUR; i++) await w.tools.notify_user(ctx, { message: `m${i}`, urgency: "low" });
    await expect(w.tools.notify_user(ctx, { message: "one more", urgency: "low" })).rejects.toThrow(/notifications in the last hour/);
    expect(w.notified).toHaveLength(NOTIFY_PER_HOUR);
    w.clock.now += 60 * 60 * 1000;
    await expect(w.tools.notify_user(ctx, { message: "later", urgency: "low" })).resolves.toEqual({ ok: true });
  });

  it("logs a failing connector as an error", async () => {
    w.deps.notify = async () => {
      throw new Error("slack down");
    };
    const tools = createOrchestratorTools(w.deps);
    await expect(tools.notify_user(ctx, { message: "x", urgency: "normal" })).rejects.toThrow(/slack down/);
    expect(last()).toMatchObject({ action: "notify_user", outcome: "error", detail: "slack down" });
  });
});

describe("through the tool registry", () => {
  it("validates input against the contract before a handler runs, with the schema limits", async () => {
    const off = registerOrchestratorTools(w.deps);
    w.add("session-9", { status: "waiting_input" });
    await expect(handleToolCall(ctx, "send_to_session", { sessionId: "session-9", text: "x".repeat(16_001) })).rejects.toThrow(/Invalid input/);
    await expect(handleToolCall(ctx, "read_session", { sessionId: "session-9", maxLines: 501 })).rejects.toThrow(/Invalid input/);
    await expect(handleToolCall(ctx, "notify_user", { message: "x".repeat(2001) })).rejects.toThrow(/Invalid input/);
    await expect(handleToolCall(ctx, "start_session", { driver: "x".repeat(65), cwd: allowed })).rejects.toThrow(/Invalid input/);
    expect(w.log.entries()).toEqual([]);

    // defaults: submit = true, urgency = normal, maxLines = 100
    await expect(handleToolCall(ctx, "send_to_session", { sessionId: "session-9", text: "hi" })).resolves.toEqual({ ok: true });
    expect(w.handles.get("session-9")?.writes).toEqual(["hi", "\r"]);
    await handleToolCall(ctx, "notify_user", { message: "done" });
    expect(w.notified).toEqual([{ message: "done", urgency: "normal" }]);

    // a ticket agent's toolset never reaches these handlers
    await expect(handleToolCall({ ...ctx, toolset: "ticket" }, "stop_session", { sessionId: "session-9" })).rejects.toThrow();
    expect(w.closed).toEqual([]);

    off();
    await expect(handleToolCall(ctx, "list_sessions", {})).rejects.toThrow(/not implemented/);
  });
});

describe("activity log", () => {
  it("caps logged inputs and writes one JSON line per call to the file", async () => {
    const file = path.join(root, "log", "activity.jsonl");
    const log = new ActivityLog({ filePath: file, ringSize: 2 });
    const tools = createOrchestratorTools({ ...w.deps, log });
    w.add("session-9", { status: "waiting_input" });
    await tools.send_to_session(ctx, { sessionId: "session-9", text: "y".repeat(2000), submit: false });
    await tools.stop_session(ctx, { sessionId: ORCH }).catch(() => {});
    await tools.list_sessions(ctx, {});

    const lines = fs.readFileSync(file, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.type, l.action, l.outcome])).toEqual([
      ["tool", "send_to_session", "ok"],
      ["tool", "stop_session", "refused"],
      ["tool", "list_sessions", "ok"],
    ]);
    expect(lines[0].input.text).toMatch(/^y{500}… \(2000 chars\)$/);
    expect(lines[1].detail).toMatch(/cannot stop the orchestrator/);
    expect(typeof lines[0].at).toBe("number");
    // the ring keeps only the newest entries
    expect(log.entries().map((e) => e.action)).toEqual(["stop_session", "list_sessions"]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("looksLikePermissionPrompt", () => {
  it("recognises approval and trust dialogs", () => {
    expect(looksLikePermissionPrompt(["Do you trust the files in this folder?", "❯ 1. Yes, proceed", "  2. No, exit"])).toBe(true);
    expect(looksLikePermissionPrompt(["Allow command?", "› Allow once", "  Allow always", "  Deny"])).toBe(true);
    expect(looksLikePermissionPrompt(["│ ● 1. Yes, allow once │"])).toBe(true);
    expect(looksLikePermissionPrompt(["Overwrite file? (y/n)"])).toBe(true);
    expect(looksLikePermissionPrompt(["Continue? [Y/n]"])).toBe(true);
  });

  it("does not trip on an agent's prose or an ordinary prompt", () => {
    expect(looksLikePermissionPrompt(["I updated the parser. Do you want to proceed with the refactor?", "", "❯ "])).toBe(false);
    expect(looksLikePermissionPrompt(["1. Read the config", "2. Update the tests", "> "])).toBe(false);
    expect(looksLikePermissionPrompt([])).toBe(false);
  });

  it("only looks at the bottom of the screen", () => {
    const old = ["❯ 1. Yes", ...Array.from({ length: 20 }, (_, i) => `output line ${i}`)];
    expect(looksLikePermissionPrompt(old)).toBe(false);
  });
});
