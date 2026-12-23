// ---------------------------------------------------------------------------
// Integration: real AgentSessions (real PTYs) on a fake driver, the real app
// store, the real tool registry and MCP bridge, a session-bound token for the
// `orchestrator` toolset, the real session monitor and inbox. Only the agent
// CLI is fake: a small node script that prints a prompt and echoes its input.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerDriver } from "../agents/agent-registry.js";
import { BaseDriver, type AgentStatus, type ModelInfo, type SpawnConfig } from "../agents/drivers/base-driver.js";
import type { OrchestratorConfig } from "../config/config.js";
import { FLAIO_MCP_PENDING_TOOLS, offeredTools } from "../contracts/mcp-tools.js";
import { handleMcpToolCall, type McpToolCallResult } from "../mcp/bridge.js";
import { _clearMcpSessions } from "../mcp/session-registry.js";
import { disposeMcpSpawnConfig, getSessionMcpSpawnConfig, type McpSpawnConfig } from "../mcp/spawn-config.js";
import { _clearToolHandlers, servableTools } from "../mcp/tool-registry.js";
import { appStore, getSessionInstance } from "../store/app-store.js";
import { ActivityLog } from "./activity-log.js";
import { appInboxTarget, appToolDeps } from "./index.js";
import { OrchestratorInbox } from "./inbox.js";
import { orchestratorStore } from "./orchestrator-store.js";
import { SessionMonitor } from "./sources.js";
import { _clearStartedByOrchestrator, registerOrchestratorTools, wasStartedByOrchestrator } from "./tools.js";

const FAKE_AGENT = `
process.stdout.write("fake agent ready\\n> ");
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).replace(/\\r/g, "");
    buf = buf.slice(i + 1);
    if (line === "quit") process.exit(3);
    process.stdout.write("echo:" + line + "\\n> ");
  }
});
`;

/** An "agent CLI" that shows a prompt and echoes each submitted line. */
class FakeEchoDriver extends BaseDriver {
  readonly name = "fake-echo";
  readonly displayName = "Fake Echo";
  readonly command = "node";
  constructor(private readonly script: string) {
    super();
  }
  async checkInstalled(): Promise<boolean> {
    return true;
  }
  protected defaultModels(): ModelInfo[] {
    return [];
  }
  override resolveCommand(): string {
    return process.execPath;
  }
  buildSpawnArgs(): SpawnConfig {
    return { command: process.execPath, args: [this.script] };
  }
  buildResumeArgs(): SpawnConfig {
    return this.buildSpawnArgs();
  }
  buildContinueArgs(): SpawnConfig {
    return this.buildSpawnArgs();
  }
  detectStatus(recentOutput: string): AgentStatus {
    return />\s*$/.test(this.stripAnsi(recentOutput)) ? "waiting_input" : "running";
  }
}

let root: string;
let allowed: string;
let outside: string;
let orchestratorId: string;
let workerId: string;
let mcp: McpSpawnConfig;
let sessionToolsetMcp: McpSpawnConfig;
let log: ActivityLog;
let monitor: SessionMonitor;
let inbox: OrchestratorInbox;
let offTools: () => void;
const notified: Array<{ message: string; urgency: string }> = [];

const config: OrchestratorConfig = {
  enabled: true,
  driver: "fake-echo",
  allowedDirs: [],
  wakeOn: ["session_waiting_input", "session_exited"],
  dailyWakeLimit: 50,
};

/** An MCP config written now, after the handlers were attached (as the supervisor writes the orchestrator's). */
function getSessionMcpSpawnConfigForTest(): McpSpawnConfig {
  const cfg = getSessionMcpSpawnConfig("session-probe", "orchestrator", { cwd: root, socketPath: path.join(root, "no.sock") });
  probes.push(cfg);
  return cfg;
}
const probes: McpSpawnConfig[] = [];

function call(tool: string, input: unknown = {}, token: string = mcp.token): Promise<McpToolCallResult> {
  return handleMcpToolCall({ token, tool, input });
}

async function ok<T = Record<string, unknown>>(tool: string, input: unknown = {}): Promise<T> {
  const res = await call(tool, input);
  if (!res.ok) throw new Error(`${tool} failed: ${res.code} ${res.error}`);
  return res.result as T;
}

async function waitFor(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const statusOf = (id: string) => appStore.getState().sessions.find((s) => s.id === id)?.status;
const screenOf = (id: string) => (getSessionInstance(id)?.getPlainText() ?? []).join("\n");

async function startFakeSession(cwd: string): Promise<string> {
  const session = appStore.getState().createSession("fake-echo", cwd);
  if (!session) throw new Error("fake driver not registered");
  await session.start();
  return session.id;
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-orch-int-")));
  allowed = path.join(root, "work");
  outside = path.join(root, "outside");
  fs.mkdirSync(path.join(allowed, "app"), { recursive: true });
  fs.mkdirSync(outside);
  const script = path.join(root, "fake-agent.cjs");
  fs.writeFileSync(script, FAKE_AGENT);
  config.allowedDirs = [allowed];

  _clearMcpSessions();
  _clearToolHandlers();
  _clearStartedByOrchestrator();
  registerDriver(new FakeEchoDriver(script));

  // The orchestrator session itself is a real session too (on the fake agent).
  orchestratorId = await startFakeSession(root);
  appStore.setState((prev) => ({
    sessions: prev.sessions.map((s) => (s.id === orchestratorId ? { ...s, isOrchestrator: true } : s)),
  }));
  orchestratorStore.setState({ phase: "running", sessionId: orchestratorId, message: null });
  mcp = getSessionMcpSpawnConfig(orchestratorId, "orchestrator", { cwd: root, socketPath: path.join(root, "no.sock") });
  sessionToolsetMcp = getSessionMcpSpawnConfig("session-other", "session", { cwd: root, socketPath: path.join(root, "no.sock") });

  log = new ActivityLog({ filePath: path.join(root, "activity.jsonl") });
  inbox = new OrchestratorInbox({
    target: appInboxTarget(),
    getWakeOn: () => config.wakeOn,
    getDailyLimit: () => config.dailyWakeLimit,
    log,
    statePath: null,
    debounceMs: 100,
    maxWaitMs: 500,
    retryMs: 100,
    minGapMs: 0,
    cooldownMs: 0,
  });
  monitor = new SessionMonitor({ push: (e) => inbox.push(e) });
  monitor.start();
  offTools = registerOrchestratorTools(
    appToolDeps({
      log,
      getConfig: () => config,
      lastActivityAt: (id) => monitor.lastActivityAt(id),
      expectExit: (id) => monitor.expectExit(id),
      notify: async (n) => {
        notified.push(n);
      },
    }),
  );

  // A session the user started themselves.
  workerId = await startFakeSession(path.join(allowed, "app"));
  await waitFor("both fake agents to show their prompt", () => statusOf(orchestratorId) === "waiting_input" && statusOf(workerId) === "waiting_input");
}, 30_000);

afterAll(() => {
  inbox?.stop();
  monitor?.stop();
  offTools?.();
  for (const s of [...appStore.getState().sessions]) appStore.getState().closeSession(s.id);
  if (mcp) disposeMcpSpawnConfig(mcp);
  if (sessionToolsetMcp) disposeMcpSpawnConfig(sessionToolsetMcp);
  for (const probe of probes) disposeMcpSpawnConfig(probe);
  orchestratorStore.setState({ phase: "off", sessionId: null, message: null, activity: [] });
  _clearToolHandlers();
  _clearMcpSessions();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

// Ordered: the last test audits the activity log the earlier calls wrote, so
// this suite is never shuffled, even under --sequence.shuffle.
describe("orchestrator tools over the MCP bridge with a session-bound token", { shuffle: false }, () => {
  it("offers exactly the implemented tools and keeps the schedule tools pending", () => {
    // This build: the session tools, handoff (src/handoff) and team memory (src/memory).
    expect(offeredTools("orchestrator").sort()).toEqual(
      [
        "ask_product",
        "cite_team_memory",
        "create_ticket",
        "handoff_session",
        "list_sessions",
        "notify_user",
        "propose_memory",
        "read_session",
        "search_team_memory",
        "send_to_session",
        "start_session",
        "stop_session",
      ].sort(),
    );
    for (const tool of ["schedule", "list_schedules", "cancel_schedule"] as const) {
      expect(FLAIO_MCP_PENDING_TOOLS).toContain(tool);
    }
    // This process attached only the session tools: that is what an orchestrator started here is offered.
    expect(servableTools("orchestrator").sort()).toEqual(
      ["list_sessions", "notify_user", "read_session", "send_to_session", "start_session", "stop_session"].sort(),
    );
    const env = JSON.parse(fs.readFileSync(getSessionMcpSpawnConfigForTest().mcpConfigPath, "utf-8")).mcpServers.flaio.env;
    expect((env.FLAIO_MCP_TOOLS as string).split(",").sort()).toEqual(servableTools("orchestrator").sort());
  });

  it("list_sessions shows every session and flags the caller as the orchestrator", async () => {
    const { sessions } = await ok<{ sessions: Array<Record<string, unknown>> }>("list_sessions");
    expect(sessions.map((s) => [s.sessionId, s.isOrchestrator])).toEqual([
      [orchestratorId, true],
      [workerId, false],
    ]);
    const worker = sessions[1] as Record<string, unknown>;
    expect(worker).toMatchObject({
      driver: "fake-echo",
      displayName: "Fake Echo",
      cwd: path.join(allowed, "app"),
      status: "waiting_input",
      ticketId: null,
      model: null,
      costUsd: null,
    });
    expect(typeof worker.lastActivityAt).toBe("number");
    expect(Date.now() - (worker.lastActivityAt as number)).toBeLessThan(30_000);
  });

  it("read_session returns the session's terminal text", async () => {
    const out = await ok<{ lines: string[]; truncated: boolean }>("read_session", { sessionId: workerId });
    expect(out.lines[0]).toBe("fake agent ready");
    expect(out.lines.at(-1)).toMatch(/^>\s*$/);
    expect(out.truncated).toBe(false);
    const tail = await ok<{ lines: string[]; truncated: boolean }>("read_session", { sessionId: workerId, maxLines: 1 });
    expect(tail).toMatchObject({ lines: [expect.stringMatching(/^>/)], truncated: true });
  });

  it("send_to_session types into the session and submits", async () => {
    await expect(call("send_to_session", { sessionId: workerId, text: "hello from the orchestrator" })).resolves.toEqual({ ok: true, result: { ok: true } });
    await waitFor("the fake agent to echo the text", () => screenOf(workerId).includes("echo:hello from the orchestrator"));
    // control characters never reach the terminal as key presses
    await ok("send_to_session", { sessionId: workerId, text: "safe\x03\x1b[A text" });
    await waitFor("the cleaned text to be echoed", () => screenOf(workerId).includes("echo:safe[A text"));
    expect(statusOf(workerId)).not.toBe("exited");
  });

  it("refuses to send input to a session that is waiting for a permission", async () => {
    appStore.getState().updateSessionStatus(workerId, "waiting_permission");
    const before = screenOf(workerId);
    const res = await call("send_to_session", { sessionId: workerId, text: "1" });
    expect(res).toMatchObject({ ok: false, code: "error", error: expect.stringMatching(/Refused: .*waiting for a permission decision/) });
    await new Promise((r) => setTimeout(r, 300));
    expect(screenOf(workerId)).toBe(before);
    appStore.getState().updateSessionStatus(workerId, "waiting_input");
  });

  it("start_session starts a real session inside allowedDirs without taking the user's focus", async () => {
    appStore.getState().switchSession(workerId);
    const { sessionId } = await ok<{ sessionId: string }>("start_session", { driver: "fake-echo", cwd: `${allowed}/app/../app` });
    expect(appStore.getState().sessions.find((s) => s.id === sessionId)).toMatchObject({ driverName: "fake-echo", cwd: path.join(allowed, "app") });
    expect(appStore.getState().activeSessionId).toBe(workerId);
    expect(wasStartedByOrchestrator(sessionId)).toBe(true);
    expect(wasStartedByOrchestrator(workerId)).toBe(false);
    // What the session's summary (cli_session_summary) reports as startedBy.
    const startedBy = (id: string) => appStore.getState().sessions.find((s) => s.id === id)?.startedBy;
    expect(startedBy(sessionId)).toBe("orchestrator");
    expect(startedBy(workerId)).toBe("user");
    for (const s of appStore.getState().sessions) expect(s.startedBy === "orchestrator").toBe(wasStartedByOrchestrator(s.id));
    await waitFor("the started session to show its prompt", () => screenOf(sessionId).includes("fake agent ready"));

    // ...and stop_session ends it
    await expect(call("stop_session", { sessionId })).resolves.toEqual({ ok: true, result: { ok: true } });
    expect(appStore.getState().sessions.some((s) => s.id === sessionId)).toBe(false);
    expect(getSessionInstance(sessionId)).toBeNull();
  });

  it("refuses start_session outside allowedDirs, by traversal and through a symlink", async () => {
    const count = appStore.getState().sessions.length;
    fs.symlinkSync(outside, path.join(allowed, "escape"));
    for (const cwd of [outside, `${allowed}/../outside`, path.join(allowed, "escape"), os.homedir()]) {
      const res = await call("start_session", { driver: "fake-echo", cwd });
      expect(res).toMatchObject({ ok: false, code: "error", error: expect.stringMatching(/Refused: .*outside orchestrator\.allowedDirs/) });
    }
    expect(appStore.getState().sessions).toHaveLength(count);
  });

  it("never stops or messages the orchestrator session itself", async () => {
    await expect(call("stop_session", { sessionId: orchestratorId })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/cannot stop the orchestrator/) });
    await expect(call("send_to_session", { sessionId: orchestratorId, text: "x" })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/your own session/) });
    expect(appStore.getState().sessions.some((s) => s.id === orchestratorId)).toBe(true);
  });

  it("notify_user reaches the notifier", async () => {
    await ok("notify_user", { message: "The login fix is ready for review", urgency: "high" });
    expect(notified.at(-1)).toEqual({ message: "The login fix is ready for review", urgency: "high" });
  });

  it("rejects bad tokens, other toolsets, invalid input and tools without a handler", async () => {
    await expect(call("list_sessions", {}, "f".repeat(64))).resolves.toMatchObject({ ok: false, code: "unauthorized" });
    // a plain session's token (toolset "session") cannot reach the orchestrator tools
    await expect(call("list_sessions", {}, sessionToolsetMcp.token)).resolves.toMatchObject({ ok: false, code: "unknown_tool" });
    await expect(call("stop_session", { sessionId: workerId }, sessionToolsetMcp.token)).resolves.toMatchObject({ ok: false, code: "unknown_tool" });
    await expect(call("read_session", { sessionId: workerId, maxLines: 9999 })).resolves.toMatchObject({ ok: false, code: "invalid_input" });
    await expect(call("send_to_session", { sessionId: workerId, text: "x".repeat(16_001) })).resolves.toMatchObject({ ok: false, code: "invalid_input" });
    await expect(call("schedule", { when: "0 9 * * *", instruction: "Check" })).resolves.toMatchObject({ ok: false, code: "not_implemented" });
    expect(appStore.getState().sessions.some((s) => s.id === workerId)).toBe(true);
  });

  it("a token of an earlier orchestrator session no longer works once another session is the orchestrator", async () => {
    orchestratorStore.setState({ sessionId: "session-someone-else" });
    await expect(call("list_sessions")).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/only the running orchestrator/) });
    orchestratorStore.setState({ sessionId: orchestratorId });
    await expect(call("list_sessions")).resolves.toMatchObject({ ok: true });
  });

  it("wrote every call, refusals included, to the activity log file", () => {
    const lines = fs.readFileSync(path.join(root, "activity.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    const tools = lines.filter((l) => l.type === "tool");
    expect(tools.filter((l) => l.action === "start_session" && l.outcome === "refused")).toHaveLength(4);
    expect(tools.some((l) => l.action === "send_to_session" && l.outcome === "refused")).toBe(true);
    expect(tools.some((l) => l.action === "stop_session" && l.outcome === "ok")).toBe(true);
    expect(tools.some((l) => l.action === "stop_session" && l.outcome === "refused")).toBe(true);
    expect(tools.some((l) => l.action === "notify_user" && l.outcome === "ok")).toBe(true);
    // calls rejected before a handler ran (bad token, wrong toolset, invalid input) are not the orchestrator's actions
    expect(tools.some((l) => l.action === "schedule")).toBe(false);
  });
});

describe("events reach the orchestrator session as one typed batch", () => {
  it("types a session's exit into the orchestrator session, and nothing about the orchestrator itself", async () => {
    // A user session that exits by itself with code 3 ...
    const doomed = await startFakeSession(path.join(allowed, "app"));
    await waitFor("the new session to wait for input", () => statusOf(doomed) === "waiting_input");
    getSessionInstance(doomed)?.write("quit\r");
    await waitFor("the session to exit", () => !appStore.getState().sessions.some((s) => s.id === doomed));

    await waitFor("the batch to be typed into the orchestrator", () => /echo:.*\d+\. session_exited/.test(screenOf(orchestratorId)), 20_000);
    const screen = screenOf(orchestratorId);
    expect(screen).toMatch(/\[Flaio events\] \d+ new events?\./);
    expect(screen).toMatch(new RegExp(`session_exited at=\\d\\d:\\d\\d:\\d\\d session=${doomed} driver=fake-echo dir=app exitCode=3`));
    // the orchestrator's own status changes (it just went running and back) never appear
    expect(screen).not.toContain(`session=${orchestratorId}`);
    expect(log.entries().some((e) => e.type === "wake")).toBe(true);
  }, 40_000);

  it("does not report the exit of a session the orchestrator stopped itself", async () => {
    const { sessionId } = await ok<{ sessionId: string }>("start_session", { driver: "fake-echo", cwd: allowed });
    await waitFor("the started session to wait for input", () => statusOf(sessionId) === "waiting_input");
    await ok("stop_session", { sessionId });
    // Long enough for a batch to go out (debounce 100ms, retries every 100ms).
    await new Promise((r) => setTimeout(r, 1500));
    expect(inbox.pending().some((e) => e.sessionId === sessionId && e.kind === "session_exited")).toBe(false);
    expect(screenOf(orchestratorId)).not.toMatch(new RegExp(`session_exited [^\\n]*session=${sessionId}\\b`));
  }, 30_000);
});
