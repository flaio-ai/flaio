// ---------------------------------------------------------------------------
// Lifecycle of the pinned orchestrator session.
//
// One ordinary agent session, started when Flaio starts (if
// `orchestrator.enabled`), in its own workspace directory, with:
//   - a session-bound MCP binding for the `orchestrator` toolset
//     (getSessionMcpSpawnConfig), so the Flaio tools reach this process;
//   - a system prompt (role, tools, rules) plus the user's playbook;
//   - the default permission mode: anything beyond the Flaio tools asks the
//     user, as in any other session.
// If the agent process exits with an error it is started again, resuming its
// conversation when the driver can, a bounded number of times. A clean exit
// (the user quit it) or the user closing the tab stops it until Flaio restarts.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDriver } from "../agents/agent-registry.js";
import { isSafeAgentArg, type BaseDriver, type TicketSpawnConfig, type TicketSpawnOptions } from "../agents/drivers/base-driver.js";
import type { OrchestratorConfig } from "../config/config.js";
import { FLAIO_MCP_SERVER_NAME, type FlaioMcpToolName } from "../contracts/mcp-tools.js";
import { servableTools } from "../mcp/tool-registry.js";
import { ORCHESTRATOR_TOOLS_2A } from "./tools.js";
import { revokeMcpSessionsForSession } from "../mcp/session-registry.js";
import { disposeMcpSpawnConfig, getSessionMcpSpawnConfig, type McpSpawnConfig } from "../mcp/spawn-config.js";
import { appStore } from "../store/app-store.js";
import { orchestratorDir, type ActivityLog } from "./activity-log.js";
import { orchestratorStore } from "./orchestrator-store.js";
import { buildOrchestratorSystemPrompt, loadPlaybook, ORCHESTRATOR_START_PROMPT, restartPrompt } from "./prompt.js";

/** Restarts after an unexpected exit, within RESTART_WINDOW_MS, before giving up. */
export const MAX_RESTARTS = 3;
export const RESTART_WINDOW_MS = 10 * 60 * 1000;
export const RESTART_BACKOFF_MS = [2000, 10_000, 30_000] as const;
/** A resumed session that dies this quickly is not resumed again (the conversation may be gone). */
const RESUME_FAILED_WITHIN_MS = 15_000;

/** The orchestrator's working directory: its own, so it is never confused with a project session. */
export function orchestratorWorkspaceDir(): string {
  return path.join(orchestratorDir(), "workspace");
}

/**
 * Tools the orchestrator may call without a permission prompt: the session
 * tools of this module, search_team_memory, which only reads approved
 * notes, cite_team_memory, which only records notes the session used, and
 * ask_product, which asks one question and returns reference text.
 * Not pre-approved, so they ask the user like anything else the agent
 * does: handoff_session (it ends one session and starts another) and
 * propose_memory (it sends agent-written text to the platform).
 */
const PRE_APPROVED_TOOLS: readonly FlaioMcpToolName[] = [...ORCHESTRATOR_TOOLS_2A, "search_team_memory", "cite_team_memory", "ask_product"];

export function isPreApprovedTool(tool: FlaioMcpToolName): boolean {
  return PRE_APPROVED_TOOLS.includes(tool);
}

/** The part of an AgentSession the supervisor uses. */
export interface OrchestratorSessionHandle {
  readonly id: string;
  startTicket(options: Omit<TicketSpawnOptions, "cwd">, extraEnv?: Record<string, string>): Promise<TicketSpawnConfig>;
  on(event: "exit", listener: (code?: number) => void): unknown;
  on(event: "agent_session_info", listener: (info: { agentSessionId?: string }) => void): unknown;
}

/** Everything the supervisor touches outside itself (replaced in tests). */
export interface SupervisorSeams {
  getDriver(name: string): BaseDriver | undefined;
  /** Create the session without starting it. */
  createSession(driverName: string, cwd: string): OrchestratorSessionHandle | null;
  closeSession(sessionId: string): void;
  /** Flag the session as the orchestrator in the app store and pin it first. */
  markOrchestrator(sessionId: string, displayName: string): void;
  sessionExists(sessionId: string): boolean;
  subscribeSessions(listener: () => void): () => void;
  /**
   * The tools the orchestrator is offered: the tools of its toolset this Flaio
   * can serve now (what its MCP config names in FLAIO_MCP_TOOLS).
   */
  offeredTools(): FlaioMcpToolName[];
  getMcpConfig(sessionId: string, cwd: string, permissions: { allow: string[]; deny: string[] }): McpSpawnConfig;
  disposeMcpConfig(cfg: McpSpawnConfig, sessionId: string): void;
  loadPlaybook(): string | null;
  ensureWorkspace(dir: string): void;
}

export const appSupervisorSeams: SupervisorSeams = {
  getDriver,
  createSession: (driverName, cwd) => {
    const store = appStore.getState();
    const previousActive = store.activeSessionId;
    const session = store.createSession(driverName, cwd);
    // Creating a session focuses it; a (re)started orchestrator must not take
    // the keyboard away from the session the user is typing in.
    if (session && previousActive) appStore.getState().switchSession(previousActive);
    return session;
  },
  closeSession: (sessionId) => appStore.getState().closeSession(sessionId),
  markOrchestrator: (sessionId, displayName) => {
    appStore.setState((prev) => {
      const own = prev.sessions.find((s) => s.id === sessionId);
      if (!own) return prev;
      return {
        sessions: [{ ...own, displayName, isOrchestrator: true }, ...prev.sessions.filter((s) => s.id !== sessionId)],
      };
    });
  },
  sessionExists: (sessionId) => appStore.getState().sessions.some((s) => s.id === sessionId),
  subscribeSessions: (listener) => appStore.subscribe(listener),
  offeredTools: () => servableTools("orchestrator"),
  getMcpConfig: (sessionId, cwd, permissions) => getSessionMcpSpawnConfig(sessionId, "orchestrator", { cwd, permissions }),
  disposeMcpConfig: (cfg, sessionId) => {
    disposeMcpSpawnConfig(cfg);
    revokeMcpSessionsForSession(sessionId);
  },
  loadPlaybook: () => loadPlaybook(),
  ensureWorkspace: (dir) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  },
};

export interface SupervisorOptions {
  getConfig: () => OrchestratorConfig;
  log: ActivityLog;
  seams?: SupervisorSeams;
  workspaceDir?: string;
  now?: () => number;
}

interface Current {
  sessionId: string;
  mcp: McpSpawnConfig | null;
  startedAt: number;
  resumed: boolean;
}

export class OrchestratorSupervisor {
  private readonly getConfig: () => OrchestratorConfig;
  private readonly log: ActivityLog;
  private readonly seams: SupervisorSeams;
  private readonly workspaceDir: string;
  private readonly now: () => number;

  private current: Current | null = null;
  /** The agent CLI's own session id of the orchestrator conversation, for resuming. */
  private agentSessionId: string | null = null;
  private restartTimes: number[] = [];
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeSessions: (() => void) | null = null;
  private stopping = false;

  constructor(options: SupervisorOptions) {
    this.getConfig = options.getConfig;
    this.log = options.log;
    this.seams = options.seams ?? appSupervisorSeams;
    this.workspaceDir = options.workspaceDir ?? orchestratorWorkspaceDir();
    this.now = options.now ?? Date.now;
  }

  /** Flaio session id of the running orchestrator session. */
  get sessionId(): string | null {
    return this.current?.sessionId ?? null;
  }

  /** Start the orchestrator session if it is enabled. Never throws: problems end up in the store and the log. */
  async start(): Promise<void> {
    this.stopping = false;
    if (!this.getConfig().enabled) {
      orchestratorStore.setState({ phase: "off", sessionId: null, message: null });
      return;
    }
    this.unsubscribeSessions ??= this.seams.subscribeSessions(() => this.onSessionsChanged());
    await this.spawn(0);
  }

  /** Stop for good (Flaio is shutting down). */
  stop(): void {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.unsubscribeSessions?.();
    this.unsubscribeSessions = null;
    const cur = this.current;
    this.current = null;
    if (cur) {
      if (cur.mcp) this.seams.disposeMcpConfig(cur.mcp, cur.sessionId);
      this.seams.closeSession(cur.sessionId);
    }
    orchestratorStore.setState({ phase: "off", sessionId: null, message: null });
  }

  private fail(message: string): void {
    orchestratorStore.setState({ phase: "error", sessionId: null, message });
    this.log.record({ type: "lifecycle", action: "orchestrator", outcome: "error", detail: message });
  }

  private async spawn(attempt: number): Promise<void> {
    const config = this.getConfig();
    orchestratorStore.setState({ phase: attempt === 0 ? "starting" : "restarting", message: null });

    const driver = this.seams.getDriver(config.driver);
    if (!driver) {
      return this.fail(`Unknown driver "${config.driver}" in orchestrator.driver.`);
    }
    if (!driver.ticketCapabilities.mcpConfig) {
      return this.fail(
        `The ${driver.displayName} driver cannot run the orchestrator: it takes no MCP config on the command line, so it would get no Flaio tools. Set orchestrator.driver to a driver that can (for example "claude").`,
      );
    }
    if (config.model !== undefined && !isSafeAgentArg(config.model)) {
      return this.fail("orchestrator.model is not a valid model name.");
    }
    let installed: boolean;
    try {
      installed = await driver.checkInstalled();
    } catch {
      installed = false;
    }
    if (this.stopping) return;
    if (!installed) {
      return this.fail(`The ${driver.displayName} CLI (${driver.command}) is not installed, so the orchestrator cannot start.`);
    }

    let sessionId: string | null = null;
    let mcp: McpSpawnConfig | null = null;
    try {
      this.seams.ensureWorkspace(this.workspaceDir);
      const session = this.seams.createSession(driver.name, this.workspaceDir);
      if (!session) throw new Error(`could not create a ${driver.name} session`);
      sessionId = session.id;
      this.seams.markOrchestrator(session.id, `Orchestrator (${driver.displayName})`);

      const tools = this.seams.offeredTools();
      // The orchestrator's own tools and the read-only memory search are
      // pre-approved; everything else the agent might do asks the user.
      mcp = this.seams.getMcpConfig(session.id, this.workspaceDir, {
        allow: tools.filter(isPreApprovedTool).map((tool) => `mcp__${FLAIO_MCP_SERVER_NAME}__${tool}`),
        deny: [],
      });

      const caps = driver.ticketCapabilities;
      const resume = attempt > 0 && caps.resume && !!this.agentSessionId;
      const presetId = !resume && caps.presetSessionId ? randomUUID() : null;
      const current: Current = { sessionId: session.id, mcp, startedAt: this.now(), resumed: resume };
      this.current = current;
      orchestratorStore.setState({ sessionId: session.id });

      session.on("agent_session_info", (info) => {
        if (info.agentSessionId && this.current === current) this.agentSessionId = info.agentSessionId;
      });
      session.on("exit", (code) => this.onExit(current, code));

      const spawned = await session.startTicket(
        {
          sessionId: resume ? this.agentSessionId : presetId,
          resume,
          permissionMode: "default",
          prompt: attempt === 0 ? ORCHESTRATOR_START_PROMPT : restartPrompt(attempt, resume),
          model: config.model ?? null,
          mcpConfigPath: mcp.mcpConfigPath,
          settingsPath: mcp.settingsPath,
          appendSystemPrompt: buildOrchestratorSystemPrompt({
            tools,
            allowedDirs: config.allowedDirs,
            playbook: this.seams.loadPlaybook(),
          }),
        },
        mcp.env,
      );
      if (this.current !== current) return; // exited or stopped while starting
      if (spawned.agentSessionId) this.agentSessionId = spawned.agentSessionId;
      orchestratorStore.setState({ phase: "running", sessionId: session.id, message: null });
      this.log.record({
        type: "lifecycle",
        action: "orchestrator",
        outcome: "info",
        detail: attempt === 0 ? `started (${driver.name})` : `restarted (${resume ? "resumed" : "fresh"}, attempt ${attempt})`,
      });
    } catch (err) {
      if (this.current?.sessionId === sessionId) this.current = null;
      if (mcp && sessionId) this.seams.disposeMcpConfig(mcp, sessionId);
      if (sessionId) this.seams.closeSession(sessionId);
      this.fail(`The orchestrator session failed to start: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The agent process ended by itself. */
  private onExit(current: Current, code: number | undefined): void {
    if (this.current !== current) return;
    this.current = null;
    if (current.mcp) this.seams.disposeMcpConfig(current.mcp, current.sessionId);
    orchestratorStore.setState({ sessionId: null });
    if (this.stopping) return;

    if (code === 0) {
      const message = "The orchestrator session was ended (exit code 0). Restart Flaio to start it again.";
      orchestratorStore.setState({ phase: "stopped", message });
      this.log.record({ type: "lifecycle", action: "orchestrator", outcome: "info", detail: "ended by the user (exit code 0)" });
      return;
    }

    const now = this.now();
    // A resumed conversation that dies at once is probably gone: start fresh next time.
    if (current.resumed && now - current.startedAt < RESUME_FAILED_WITHIN_MS) this.agentSessionId = null;

    this.restartTimes = this.restartTimes.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.restartTimes.length >= MAX_RESTARTS) {
      this.fail(
        `The orchestrator session exited unexpectedly ${this.restartTimes.length + 1} times within ${RESTART_WINDOW_MS / 60_000} minutes (last exit code ${code ?? "unknown"}). It was not restarted again; restart Flaio to retry.`,
      );
      return;
    }
    this.restartTimes.push(now);
    const attempt = this.restartTimes.length;
    const delay = RESTART_BACKOFF_MS[Math.min(attempt, RESTART_BACKOFF_MS.length) - 1] ?? 30_000;
    orchestratorStore.setState({ phase: "restarting", message: `Exited unexpectedly (code ${code ?? "unknown"}); restarting…` });
    this.log.record({
      type: "lifecycle",
      action: "orchestrator",
      outcome: "error",
      detail: `exited unexpectedly (code ${code ?? "unknown"}); restart ${attempt}/${MAX_RESTARTS} in ${delay / 1000}s`,
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopping) void this.spawn(attempt);
    }, delay);
    this.restartTimer.unref?.();
  }

  /**
   * The orchestrator's tab disappeared from the store. When the process
   * exited, onExit runs in the same tick and handles it; if it did not, the
   * user closed the tab, which is respected until Flaio restarts.
   */
  private onSessionsChanged(): void {
    const cur = this.current;
    if (!cur || this.seams.sessionExists(cur.sessionId)) return;
    setTimeout(() => {
      if (this.current !== cur || this.stopping) return;
      this.current = null;
      if (cur.mcp) this.seams.disposeMcpConfig(cur.mcp, cur.sessionId);
      const message = "The orchestrator session was closed. Restart Flaio to start it again.";
      orchestratorStore.setState({ phase: "stopped", sessionId: null, message });
      this.log.record({ type: "lifecycle", action: "orchestrator", outcome: "info", detail: "closed by the user" });
    }, 0);
  }
}
