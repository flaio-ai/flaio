import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_TICKET_CAPABILITIES, type BaseDriver, type TicketCapabilities, type TicketSpawnConfig, type TicketSpawnOptions } from "../agents/drivers/base-driver.js";
import type { OrchestratorConfig } from "../config/config.js";
import type { FlaioMcpToolName } from "../contracts/mcp-tools.js";
import type { McpSpawnConfig } from "../mcp/spawn-config.js";
import { ActivityLog } from "./activity-log.js";
import { orchestratorStore } from "./orchestrator-store.js";
import { MAX_RESTARTS, OrchestratorSupervisor, type OrchestratorSessionHandle, type SupervisorSeams } from "./supervisor.js";

const CLAUDE_CAPS: TicketCapabilities = {
  presetSessionId: true,
  resume: true,
  fork: true,
  permissionModes: true,
  mcpConfig: true,
  appendSystemPrompt: true,
};

function driver(name: string, caps: TicketCapabilities, installed = true): BaseDriver {
  return {
    name,
    displayName: name === "claude" ? "Claude Code" : name,
    command: name,
    ticketCapabilities: caps,
    checkInstalled: async () => installed,
  } as unknown as BaseDriver;
}

class FakeSession extends EventEmitter implements OrchestratorSessionHandle {
  spawns: Array<{ options: Omit<TicketSpawnOptions, "cwd">; env?: Record<string, string> }> = [];
  failStart = false;
  constructor(readonly id: string) {
    super();
  }
  async startTicket(options: Omit<TicketSpawnOptions, "cwd">, env?: Record<string, string>): Promise<TicketSpawnConfig> {
    if (this.failStart) throw new Error("spawn failed");
    this.spawns.push({ options, env });
    return { command: "x", args: [], agentSessionId: options.sessionId, resumed: options.resume };
  }
}

interface Rig {
  supervisor: OrchestratorSupervisor;
  config: OrchestratorConfig;
  log: ActivityLog;
  sessions: FakeSession[];
  open: Set<string>;
  marked: Array<[string, string]>;
  mcp: Array<{ sessionId: string; cwd: string; permissions: { allow: string[]; deny: string[] } }>;
  disposed: string[];
  drivers: Map<string, BaseDriver>;
  playbook: { text: string | null };
  offered: { tools: FlaioMcpToolName[] };
  failNextStart: { value: boolean };
  /** The agent process exits by itself (what AgentSession + the app store do). */
  exit(session: FakeSession, code: number | undefined): void;
  /** The user closes the tab: the session vanishes without an exit event. */
  userCloses(session: FakeSession): void;
}

function rig(): Rig {
  const config: OrchestratorConfig = { enabled: true, driver: "claude", allowedDirs: ["/work"], wakeOn: [], dailyWakeLimit: 50 };
  const log = new ActivityLog({ filePath: null });
  const sessions: FakeSession[] = [];
  const open = new Set<string>();
  const marked: Array<[string, string]> = [];
  const mcp: Rig["mcp"] = [];
  const disposed: string[] = [];
  const listeners = new Set<() => void>();
  const drivers = new Map<string, BaseDriver>([
    ["claude", driver("claude", CLAUDE_CAPS)],
    ["gemini", driver("gemini", { ...NO_TICKET_CAPABILITIES, resume: true })],
    ["plain", driver("plain", { ...NO_TICKET_CAPABILITIES, mcpConfig: true })],
    ["missing", driver("missing", CLAUDE_CAPS, false)],
  ]);
  const playbook = { text: null as string | null };
  // What Flaio can serve the orchestrator: its session tools, handoff and team memory.
  const offered = {
    tools: [
      "list_sessions",
      "read_session",
      "start_session",
      "send_to_session",
      "stop_session",
      "notify_user",
      "handoff_session",
      "search_team_memory",
      "propose_memory",
    ] as FlaioMcpToolName[],
  };
  const failNextStart = { value: false };
  const notify = () => {
    for (const l of listeners) l();
  };
  const seams: SupervisorSeams = {
    getDriver: (name) => drivers.get(name),
    createSession: (_driverName, _cwd) => {
      const s = new FakeSession(`session-${sessions.length + 1}`);
      s.failStart = failNextStart.value;
      failNextStart.value = false;
      sessions.push(s);
      open.add(s.id);
      notify();
      return s;
    },
    closeSession: (id) => {
      open.delete(id);
      notify();
    },
    markOrchestrator: (id, displayName) => marked.push([id, displayName]),
    sessionExists: (id) => open.has(id),
    subscribeSessions: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    offeredTools: () => [...offered.tools],
    getMcpConfig: (sessionId, cwd, permissions) => {
      mcp.push({ sessionId, cwd, permissions });
      return { mcpConfigPath: `/tmp/${sessionId}/mcp.json`, settingsPath: `/tmp/${sessionId}/settings.json`, env: {}, token: "t".repeat(64), dir: `/tmp/${sessionId}` } satisfies McpSpawnConfig;
    },
    disposeMcpConfig: (_cfg, sessionId) => disposed.push(sessionId),
    loadPlaybook: () => playbook.text,
    ensureWorkspace: () => {},
  };
  const supervisor = new OrchestratorSupervisor({ getConfig: () => config, log, seams, workspaceDir: "/cfg/orchestrator/workspace" });
  return {
    supervisor, config, log, sessions, open, marked, mcp, disposed, drivers, playbook, offered, failNextStart,
    exit: (session, code) => {
      // Same order as the app: the store's own exit listener removes the session first.
      open.delete(session.id);
      notify();
      session.emit("exit", code);
    },
    userCloses: (session) => {
      open.delete(session.id);
      notify();
    },
  };
}

let r: Rig;
const store = () => orchestratorStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  orchestratorStore.setState({ phase: "off", sessionId: null, message: null, activity: [] });
  r = rig();
});

afterEach(() => {
  r.supervisor.stop();
  vi.useRealTimers();
});

describe("OrchestratorSupervisor", () => {
  it("does nothing while the orchestrator is disabled", async () => {
    r.config.enabled = false;
    await r.supervisor.start();
    expect(r.sessions).toEqual([]);
    expect(store()).toMatchObject({ phase: "off", sessionId: null });
  });

  it("starts one pinned session bound to the orchestrator toolset", async () => {
    r.config.model = "claude-opus-4-6";
    r.playbook.text = "Never stop my sessions.";
    await r.supervisor.start();

    expect(r.sessions).toHaveLength(1);
    const session = r.sessions[0] as FakeSession;
    expect(r.marked).toEqual([[session.id, "Orchestrator (Claude Code)"]]);
    expect(store()).toMatchObject({ phase: "running", sessionId: session.id, message: null });
    expect(r.supervisor.sessionId).toBe(session.id);

    // session-bound MCP binding; the session tools and the read-only memory search are pre-approved.
    // handoff_session and propose_memory are offered but ask the user.
    expect(r.mcp).toHaveLength(1);
    expect(r.mcp[0]).toMatchObject({ sessionId: session.id, cwd: "/cfg/orchestrator/workspace" });
    expect(r.mcp[0]?.permissions.deny).toEqual([]);
    expect(r.mcp[0]?.permissions.allow.sort()).toEqual(
      ["list_sessions", "notify_user", "read_session", "search_team_memory", "send_to_session", "start_session", "stop_session"].map(
        (t) => `mcp__flaio__${t}`,
      ),
    );

    const { options } = session.spawns[0] as FakeSession["spawns"][number];
    expect(options).toMatchObject({
      resume: false,
      permissionMode: "default",
      model: "claude-opus-4-6",
      mcpConfigPath: `/tmp/${session.id}/mcp.json`,
      settingsPath: `/tmp/${session.id}/settings.json`,
    });
    expect(options.sessionId).toMatch(/^[0-9a-f-]{36}$/); // preset agent session id, for resuming later
    expect(options.prompt).toMatch(/Do not call any tool in this turn/);
    expect(options.appendSystemPrompt).toMatch(/You are the Flaio orchestrator/);
    expect(options.appendSystemPrompt).toMatch(/- handoff_session: /);
    expect(options.appendSystemPrompt).toMatch(/Other Flaio tools you are offered \(search_team_memory, propose_memory\)/);
    expect(options.appendSystemPrompt).toMatch(/- \/work/);
    expect(options.appendSystemPrompt).toMatch(/Never stop my sessions\.$/);
    expect(options.untrustedWorkspace).toBeUndefined();
    expect(r.log.entries().at(-1)).toMatchObject({ type: "lifecycle", outcome: "info", detail: "started (claude)" });
  });

  it("pre-approves and describes only the tools this Flaio can serve", async () => {
    // Team memory off and no handoff handler: the orchestrator is offered its session tools only.
    r.offered.tools = ["list_sessions", "read_session", "send_to_session", "notify_user"];
    await r.supervisor.start();
    expect(r.mcp[0]?.permissions.allow.sort()).toEqual(
      ["list_sessions", "notify_user", "read_session", "send_to_session"].map((t) => `mcp__flaio__${t}`),
    );
    const prompt = (r.sessions[0] as FakeSession).spawns[0]?.options.appendSystemPrompt ?? "";
    expect(prompt).toMatch(/- list_sessions: /);
    expect(prompt).not.toMatch(/- start_session: |- stop_session: |- handoff_session: |search_team_memory|propose_memory/);
  });

  it("shows a clear error for a driver that cannot take an MCP config", async () => {
    r.config.driver = "gemini";
    await r.supervisor.start();
    expect(r.sessions).toEqual([]);
    expect(store().phase).toBe("error");
    expect(store().message).toMatch(/gemini driver cannot run the orchestrator: it takes no MCP config/);
    expect(store().message).toMatch(/orchestrator\.driver/);
    expect(r.log.entries().at(-1)).toMatchObject({ outcome: "error" });
  });

  it("shows a clear error for an unknown driver, a missing CLI and an unsafe model", async () => {
    r.config.driver = "nope";
    await r.supervisor.start();
    expect(store().message).toMatch(/Unknown driver "nope"/);

    r.config.driver = "missing";
    await r.supervisor.start();
    expect(store().message).toMatch(/is not installed/);

    r.config.driver = "claude";
    r.config.model = "--dangerously-skip-permissions";
    await r.supervisor.start();
    expect(store().message).toMatch(/not a valid model name/);
    expect(r.sessions).toEqual([]);
  });

  it("cleans up when the session fails to start", async () => {
    r.failNextStart.value = true;
    await r.supervisor.start();
    expect(store().phase).toBe("error");
    expect(store().message).toMatch(/failed to start: spawn failed/);
    expect(store().sessionId).toBeNull();
    expect(r.open.size).toBe(0);
    expect(r.disposed).toEqual(["session-1"]);
  });

  it("restarts after an unexpected exit, resuming the same agent conversation", async () => {
    await r.supervisor.start();
    const first = r.sessions[0] as FakeSession;
    const agentId = first.spawns[0]?.options.sessionId;

    r.exit(first, 1);
    expect(store()).toMatchObject({ phase: "restarting", sessionId: null });
    expect(r.disposed).toEqual([first.id]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(r.sessions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(r.sessions).toHaveLength(2);
    const second = r.sessions[1] as FakeSession;
    expect(second.spawns[0]?.options).toMatchObject({ resume: true, sessionId: agentId });
    expect(second.spawns[0]?.options.prompt).toMatch(/restarted your session after it exited unexpectedly \(restart 1\)/);
    expect(store()).toMatchObject({ phase: "running", sessionId: second.id });
    expect(r.marked.map(([id]) => id)).toEqual([first.id, second.id]);
    expect(r.mcp.map((m) => m.sessionId)).toEqual([first.id, second.id]);
  });

  it("resumes with the id the agent reported when the driver cannot preset one", async () => {
    r.drivers.set("claude", driver("claude", { ...CLAUDE_CAPS, presetSessionId: false }));
    await r.supervisor.start();
    const first = r.sessions[0] as FakeSession;
    expect(first.spawns[0]?.options.sessionId).toBeNull();
    first.emit("agent_session_info", { agentSessionId: "agent-abc" });
    r.exit(first, 137);
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.sessions[1]?.spawns[0]?.options).toMatchObject({ resume: true, sessionId: "agent-abc" });
  });

  it("starts fresh on restart when the driver cannot resume", async () => {
    r.config.driver = "plain";
    await r.supervisor.start();
    r.exit(r.sessions[0] as FakeSession, 1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.sessions[1]?.spawns[0]?.options).toMatchObject({ resume: false, sessionId: null });
    expect(r.sessions[1]?.spawns[0]?.options.prompt).toMatch(/could not be resumed/);
  });

  it("stops resuming when a resumed session dies at once", async () => {
    await r.supervisor.start();
    r.exit(r.sessions[0] as FakeSession, 1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.sessions[1]?.spawns[0]?.options.resume).toBe(true);
    r.exit(r.sessions[1] as FakeSession, 1); // right away
    await vi.advanceTimersByTimeAsync(10_000);
    const third = r.sessions[2]?.spawns[0]?.options;
    expect(third?.resume).toBe(false);
    expect(third?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("gives up after a bounded number of restarts", async () => {
    await r.supervisor.start();
    for (let i = 0; i < MAX_RESTARTS; i++) {
      r.exit(r.sessions.at(-1) as FakeSession, 1);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(r.sessions).toHaveLength(MAX_RESTARTS + 1);
    expect(store().phase).toBe("running");

    r.exit(r.sessions.at(-1) as FakeSession, 1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(r.sessions).toHaveLength(MAX_RESTARTS + 1);
    expect(store().phase).toBe("error");
    expect(store().message).toMatch(/exited unexpectedly 4 times within 10 minutes/);
    expect(store().sessionId).toBeNull();
  });

  it("forgets old restarts once the window has passed", async () => {
    await r.supervisor.start();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < MAX_RESTARTS; i++) {
        r.exit(r.sessions.at(-1) as FakeSession, 1);
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(store().phase).toBe("running");
      await vi.advanceTimersByTimeAsync(11 * 60_000);
    }
    expect(r.sessions).toHaveLength(1 + 3 * MAX_RESTARTS);
  });

  it("does not restart after a clean exit", async () => {
    await r.supervisor.start();
    r.exit(r.sessions[0] as FakeSession, 0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.sessions).toHaveLength(1);
    expect(store()).toMatchObject({ phase: "stopped", sessionId: null });
    expect(store().message).toMatch(/exit code 0/);
    expect(r.disposed).toEqual(["session-1"]);
  });

  it("does not restart when the user closes the tab", async () => {
    await r.supervisor.start();
    r.userCloses(r.sessions[0] as FakeSession);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.sessions).toHaveLength(1);
    expect(store()).toMatchObject({ phase: "stopped", sessionId: null });
    expect(store().message).toMatch(/was closed/);
    expect(r.disposed).toEqual(["session-1"]);
    expect(r.log.entries().at(-1)).toMatchObject({ detail: "closed by the user" });
  });

  it("stop() closes the session, revokes its tools and cancels a pending restart", async () => {
    await r.supervisor.start();
    r.supervisor.stop();
    expect(r.open.size).toBe(0);
    expect(r.disposed).toEqual(["session-1"]);
    expect(store()).toMatchObject({ phase: "off", sessionId: null });

    await r.supervisor.start();
    r.exit(r.sessions.at(-1) as FakeSession, 1);
    r.supervisor.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.sessions).toHaveLength(2);
  });
});
