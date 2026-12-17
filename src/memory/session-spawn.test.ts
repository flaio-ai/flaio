import fs from "node:fs";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// AgentSession.start() spawns a PTY: stand in for it.
const ptySpawns: Array<{ command: string; args: string[] }> = [];
vi.mock("../terminal/pty-manager.js", () => ({
  PtyManager: class extends EventEmitter {
    pid = null;
    spawn(options: { command: string; args: string[] }) {
      ptySpawns.push({ command: options.command, args: options.args });
    }
    write() {}
    resize() {}
    kill() {}
  },
}));

import { AgentSession, setSessionSpawnExtender } from "../agents/agent-session.js";
import {
  BaseDriver,
  NO_TICKET_CAPABILITIES,
  type AgentStatus,
  type ModelInfo,
  type SessionSpawnCapabilities,
  type SpawnConfig,
  type TicketCapabilities,
} from "../agents/drivers/base-driver.js";
import { ClaudeDriver } from "../agents/drivers/claude-driver.js";
import { getAllDrivers } from "../agents/agent-registry.js";
import type { TeamMemoryItem } from "../contracts/supervisor.js";
import { _clearMcpSessions, resolveMcpSession } from "../mcp/session-registry.js";
import { TeamMemoryStore } from "./memory-store.js";
import { contextCounts, createContextTracker } from "./context-tracker.js";
import { createMemorySpawnExtender, forgetMemoryDelivery, getMemoryDelivery, MEMORY_AUTO_ALLOWED_TOOLS } from "./session-spawn.js";

type SpawnOptions = Parameters<BaseDriver["buildSpawnArgs"]>[0];

class FakeDriver extends BaseDriver {
  readonly name = "fake";
  readonly displayName = "Fake";
  readonly command = "fake-agent";
  override readonly ticketCapabilities: TicketCapabilities;
  override readonly sessionSpawnCapabilities: SessionSpawnCapabilities;
  readonly spawns: SpawnOptions[] = [];
  failSpawn = false;

  constructor(caps: { mcp?: boolean; prompt?: boolean; ticketMcp?: boolean; ticketPrompt?: boolean } = {}) {
    super();
    this.ticketCapabilities = {
      ...NO_TICKET_CAPABILITIES,
      mcpConfig: caps.ticketMcp ?? caps.mcp ?? false,
      appendSystemPrompt: caps.ticketPrompt ?? caps.prompt ?? false,
    };
    this.sessionSpawnCapabilities = { mcpConfig: caps.mcp ?? false, appendSystemPrompt: caps.prompt ?? false };
  }

  async checkInstalled(): Promise<boolean> {
    return true;
  }
  protected defaultModels(): ModelInfo[] {
    return [];
  }
  override resolveCommand(): string {
    return this.command;
  }
  buildSpawnArgs(options: SpawnOptions): SpawnConfig {
    this.spawns.push(options);
    if (this.failSpawn) throw new Error("spawn args failed");
    return { command: this.command, args: [] };
  }
  buildResumeArgs(): SpawnConfig {
    return { command: this.command, args: ["resume"] };
  }
  buildContinueArgs(): SpawnConfig {
    return { command: this.command, args: ["continue"] };
  }
  detectStatus(): AgentStatus {
    return "running";
  }
}

function item(id: string, title: string, body = "body"): TeamMemoryItem {
  return { id, title, body, scope: "repo", updatedAt: 1 };
}

const CWD = "/work/api";
let store: TeamMemoryStore;
let state: { enabled: boolean; connected: boolean };
const sessions: AgentSession[] = [];

function extender() {
  return createMemorySpawnExtender({
    store,
    isEnabled: () => state.enabled,
    isRelayConnected: () => state.connected,
  });
}

/** Run the extender the way AgentSession.start does. */
function extend(driver: BaseDriver, id = "s1", mode: "interactive" | "print" = "interactive") {
  const extras = extender()({ id, cwd: CWD, driver, mode });
  return extras;
}

beforeEach(() => {
  store = new TeamMemoryStore();
  state = { enabled: true, connected: true };
  ptySpawns.length = 0;
  _clearMcpSessions();
});

afterEach(() => {
  setSessionSpawnExtender(null);
  for (const s of sessions.splice(0)) s.kill();
  for (const id of ["s1", "s2", "s3"]) forgetMemoryDelivery(id);
  _clearMcpSessions();
});

describe("team memory at session spawn", () => {
  it("attaches the session toolset and a pointer to the tools when the driver takes both", () => {
    const extras = extend(new FakeDriver({ mcp: true, prompt: true }));
    expect(extras?.mcpConfigPath).toBeTruthy();
    expect(extras?.settingsPath).toBeTruthy();
    if (!extras?.mcpConfigPath || !extras.settingsPath) return;

    const mcp = JSON.parse(fs.readFileSync(extras.mcpConfigPath, "utf-8"));
    const env = mcp.mcpServers.flaio.env;
    expect(env.FLAIO_MCP_TOOLSET).toBe("session");
    expect(env.FLAIO_SESSION_ID).toBe("s1");
    // The token is bound to this session and to the session toolset only.
    expect(resolveMcpSession(env.FLAIO_MCP_TOKEN)).toMatchObject({ ticketId: null, sessionId: "s1", toolset: "session", worktreePath: CWD });

    const settings = JSON.parse(fs.readFileSync(extras.settingsPath, "utf-8"));
    expect(settings).toEqual({ permissions: { allow: ["mcp__flaio__search_team_memory", "mcp__flaio__cite_team_memory"], deny: [] } });
    expect(MEMORY_AUTO_ALLOWED_TOOLS).not.toContain("mcp__flaio__propose_memory");

    // No entries are known for a first session: the prompt only points at the tools.
    expect(extras.appendSystemPrompt).toContain("search_team_memory");
    expect(extras.appendSystemPrompt).not.toContain("<team-note");
    expect(getMemoryDelivery("s1")).toEqual({ sessionId: "s1", driver: "fake", mcp: true, promptEntries: 0, promptOmitted: 0 });

    // Disposing revokes the token and deletes the files.
    const dir = extras.mcpConfigPath.replace(/\/mcp\.json$/, "");
    extras.dispose?.();
    expect(resolveMcpSession(env.FLAIO_MCP_TOKEN)).toBeNull();
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("puts the entries remembered for the working directory into the system prompt", () => {
    store.setForSession("earlier", { orgId: "o", repoFullName: "acme/api", entries: [item("m1", "Deploys", "Use the workflow.")], receivedAt: 1 }, CWD);
    store.clearSession("earlier");
    const extras = extend(new FakeDriver({ mcp: true, prompt: true }), "s2");
    expect(extras?.appendSystemPrompt).toContain('<team-note id="m1"');
    expect(extras?.appendSystemPrompt).toContain("Use the workflow.");
    expect(extras?.appendSystemPrompt).toContain("reference material");
    expect(getMemoryDelivery("s2")).toMatchObject({ mcp: true, promptEntries: 1, promptOmitted: 0 });
    extras?.dispose?.();
  });

  it("gives a driver without a system prompt the tools only", () => {
    const extras = extend(new FakeDriver({ mcp: true }));
    expect(extras?.mcpConfigPath).toBeTruthy();
    expect(extras?.appendSystemPrompt).toBeUndefined();
    expect(getMemoryDelivery("s1")).toMatchObject({ mcp: true, promptSkipped: "driver_unsupported" });
    extras?.dispose?.();
  });

  it("uses the relay's rendering of the remembered set when it sent one", () => {
    const relayPrompt = 'Team notes follow.\n\n<team-note author="Ana" kind="note" title="Deploys">\nUse the workflow.\n</team-note>';
    store.setForSession(
      "earlier",
      { orgId: "o", repoFullName: "acme/api", entries: [item("m1", "Deploys", "Use the workflow.")], receivedAt: 1, prompt: relayPrompt },
      CWD,
    );
    const extras = extend(new FakeDriver({ prompt: true }), "s3");
    expect(extras?.appendSystemPrompt).toContain(relayPrompt);
    expect(extras?.appendSystemPrompt).toContain("Note ids, in the order of the blocks above: m1 (repo).");
    expect(extras?.appendSystemPrompt).not.toContain('<team-note id="m1"');
    extras?.dispose?.();
  });

  it("gives a driver without MCP support the entries only, and nothing when there are none", () => {
    const driver = new FakeDriver({ prompt: true });
    expect(extend(driver)).toBeNull();
    expect(getMemoryDelivery("s1")).toMatchObject({ mcp: false, mcpSkipped: "driver_unsupported", promptSkipped: "nothing_to_say" });

    store.setForSession("earlier", { orgId: "o", repoFullName: "acme/api", entries: [item("m1", "Deploys")], receivedAt: 1 }, CWD);
    const extras = extend(driver, "s2");
    expect(extras?.mcpConfigPath).toBeUndefined();
    expect(extras?.dispose).toBeUndefined();
    expect(extras?.appendSystemPrompt).toContain('<team-note id="m1"');
    expect(extras?.appendSystemPrompt).not.toContain("search_team_memory");
  });

  it("does not attach the tools while the relay is not connected", () => {
    state.connected = false;
    const extras = extend(new FakeDriver({ mcp: true, prompt: true }));
    expect(extras).toBeNull();
    expect(getMemoryDelivery("s1")).toMatchObject({ mcp: false, mcpSkipped: "relay_disconnected", promptSkipped: "nothing_to_say" });
  });

  it("does nothing for a driver that supports neither, and records why", () => {
    expect(extend(new FakeDriver())).toBeNull();
    expect(getMemoryDelivery("s1")).toEqual({
      sessionId: "s1",
      driver: "fake",
      mcp: false,
      promptEntries: 0,
      promptOmitted: 0,
      skipped: "driver_unsupported",
    });
  });

  it("does nothing for a driver that takes an MCP config for ticket runs only", () => {
    // OpenCode: ticketCapabilities.mcpConfig, but no way to add one to a user's own session.
    expect(extend(new FakeDriver({ ticketMcp: true, ticketPrompt: true }))).toBeNull();
    expect(getMemoryDelivery("s1")?.skipped).toBe("driver_unsupported");
    // And the other way round: both capability sets must agree.
    const sessionOnly = new FakeDriver({ mcp: true, prompt: true, ticketMcp: false, ticketPrompt: false });
    expect(extend(sessionOnly, "s2")).toBeNull();
  });

  it("does nothing when memory is switched off or for a print-mode run", () => {
    const driver = new FakeDriver({ mcp: true, prompt: true });
    expect(extend(driver, "s1", "print")).toBeNull();
    expect(getMemoryDelivery("s1")?.skipped).toBe("print_mode");
    state.enabled = false;
    expect(extend(driver, "s2")).toBeNull();
    expect(getMemoryDelivery("s2")?.skipped).toBe("memory_disabled");
  });

  it("counts the notes written into the prompt as loaded, without the private team notes of an earlier session", () => {
    store.setForSession(
      "earlier",
      {
        orgId: "o",
        repoFullName: "acme/api",
        entries: [item("m1", "Deploys"), { ...item("p1", "Team only"), scope: "team", layer: "team", visibility: "team" }],
        receivedAt: 1,
      },
      CWD,
    );
    const tracker = createContextTracker();
    const ext = createMemorySpawnExtender({ store, isEnabled: () => true, isRelayConnected: () => false, tracker });
    const extras = ext({ id: "s7", cwd: CWD, driver: new FakeDriver({ prompt: true }), mode: "interactive" });
    expect(extras?.appendSystemPrompt).toContain('id="m1"');
    expect(extras?.appendSystemPrompt).not.toContain("Team only");
    expect(tracker.getState().sessions.s7?.loaded.map((n) => n.id)).toEqual(["m1"]);
  });

  it("marks a session with the tools but no notes as wired (0 loaded), and leaves unsupported drivers alone", () => {
    const tracker = createContextTracker();
    const ext = createMemorySpawnExtender({ store, isEnabled: () => true, isRelayConnected: () => true, tracker });
    ext({ id: "s8", cwd: "/nowhere", driver: new FakeDriver({ mcp: true }), mode: "interactive" });
    expect(contextCounts(tracker.getState().sessions.s8)).toEqual({ loaded: 0, used: 0 });
    ext({ id: "s9", cwd: CWD, driver: new FakeDriver(), mode: "interactive" });
    expect(tracker.getState().sessions.s9).toBeUndefined();
  });

  it("falls back to the prompt alone when the MCP config cannot be written", () => {
    store.setForSession("earlier", { orgId: "o", repoFullName: "acme/api", entries: [item("m1", "Deploys")], receivedAt: 1 }, CWD);
    const failing = createMemorySpawnExtender({
      store,
      isEnabled: () => true,
      isRelayConnected: () => true,
      getSpawnConfig: () => {
        throw new Error("disk full");
      },
    });
    const extras = failing({ id: "s1", cwd: CWD, driver: new FakeDriver({ mcp: true, prompt: true }), mode: "interactive" });
    expect(extras?.mcpConfigPath).toBeUndefined();
    expect(extras?.appendSystemPrompt).toContain('<team-note id="m1"');
    expect(getMemoryDelivery("s1")).toMatchObject({ mcp: false, mcpSkipped: "config_failed", promptEntries: 1 });
  });
});

describe("the real drivers", () => {
  it("only Claude Code takes team memory for its own sessions today", () => {
    const supported = getAllDrivers()
      .filter((d) => d.sessionSpawnCapabilities.mcpConfig || d.sessionSpawnCapabilities.appendSystemPrompt)
      .map((d) => d.name);
    expect(supported).toEqual(["claude"]);
  });

  it("Claude Code passes the extras as flags, before the prompt, and is unchanged without them", () => {
    const driver = new ClaudeDriver();
    vi.spyOn(driver, "resolveCommand").mockReturnValue("claude");
    expect(driver.buildSpawnArgs({ cwd: CWD, prompt: "hello", model: "claude-opus-4-6" }).args).toEqual(["--model", "claude-opus-4-6", "hello"]);
    expect(driver.buildSpawnArgs({ cwd: CWD }).args).toEqual([]);
    expect(
      driver.buildSpawnArgs({
        cwd: CWD,
        prompt: "hello",
        mcpConfigPath: "/tmp/x/mcp.json",
        settingsPath: "/tmp/x/settings.json",
        appendSystemPrompt: "  # Team memory  ",
      }).args,
    ).toEqual(["--append-system-prompt", "# Team memory", "--mcp-config=/tmp/x/mcp.json", "--settings", "/tmp/x/settings.json", "hello"]);
  });
});

describe("AgentSession.start with the extender", () => {
  function newSession(driver: BaseDriver) {
    const session = new AgentSession(driver, { cwd: CWD, cols: 80, rows: 24 });
    sessions.push(session);
    return session;
  }

  it("passes the extras to the driver and releases them when the session is killed", async () => {
    store.setForSession("earlier", { orgId: "o", repoFullName: "acme/api", entries: [item("m1", "Deploys")], receivedAt: 1 }, CWD);
    setSessionSpawnExtender(extender());
    const driver = new FakeDriver({ mcp: true, prompt: true });
    const session = newSession(driver);
    await session.start({ prompt: "hi" });

    expect(ptySpawns).toHaveLength(1);
    const options = driver.spawns[0];
    expect(options?.prompt).toBe("hi");
    expect(options?.appendSystemPrompt).toContain('<team-note id="m1"');
    expect(options?.mcpConfigPath && fs.existsSync(options.mcpConfigPath)).toBe(true);
    expect(getMemoryDelivery(session.id)).toMatchObject({ mcp: true, promptEntries: 1 });

    session.kill();
    expect(options?.mcpConfigPath && fs.existsSync(options.mcpConfigPath)).toBe(false);
    forgetMemoryDelivery(session.id);
  });

  it("spawns exactly as before for a driver that supports neither", async () => {
    setSessionSpawnExtender(extender());
    const driver = new FakeDriver();
    const session = newSession(driver);
    await session.start({ prompt: "hi", model: "m" });
    expect(driver.spawns[0]).toEqual({ cwd: CWD, prompt: "hi", mode: undefined, allowedTools: undefined, model: "m" });
    expect(getMemoryDelivery(session.id)?.skipped).toBe("driver_unsupported");
    forgetMemoryDelivery(session.id);
  });

  it("spawns exactly as before when no extender is set or the caller opts out", async () => {
    const plain = new FakeDriver({ mcp: true, prompt: true });
    await newSession(plain).start();
    expect(plain.spawns[0]).toEqual({ cwd: CWD, prompt: undefined, mode: undefined, allowedTools: undefined, model: undefined });

    setSessionSpawnExtender(extender());
    const optedOut = new FakeDriver({ mcp: true, prompt: true });
    await newSession(optedOut).start({ spawnExtras: false });
    expect(optedOut.spawns[0]?.mcpConfigPath).toBeUndefined();
    expect(optedOut.spawns[0]?.appendSystemPrompt).toBeUndefined();
  });

  it("releases the extras when the spawn fails", async () => {
    setSessionSpawnExtender(extender());
    const driver = new FakeDriver({ mcp: true, prompt: true });
    driver.failSpawn = true;
    const session = newSession(driver);
    await expect(session.start()).rejects.toThrow("spawn args failed");
    const path = driver.spawns[0]?.mcpConfigPath;
    expect(path).toBeTruthy();
    expect(path && fs.existsSync(path)).toBe(false);
    forgetMemoryDelivery(session.id);
  });

  it("starts the session even when the extender throws", async () => {
    setSessionSpawnExtender(() => {
      throw new Error("boom");
    });
    const driver = new FakeDriver({ mcp: true, prompt: true });
    await newSession(driver).start();
    expect(ptySpawns).toHaveLength(1);
    expect(driver.spawns[0]?.mcpConfigPath).toBeUndefined();
  });
});
