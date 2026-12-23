// ---------------------------------------------------------------------------
// `flaio daemon`: the observed-sessions daemon. Headless like `flaio runner`
// (no Ink, no TTY): a unix socket for the hooks, one relay connection with
// the user's stored login, and the ObservedSessions state. Started by the
// launchd / systemd user service that `flaio setup --global` installs.
// ---------------------------------------------------------------------------

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defaultDaemonSocketPath } from "../agents/sideband/hook-scripts.js";
import { refreshAuthTokenDetailed, getTokenExpiry, extractUidFromToken } from "../relay/relay-auth.js";
import { answerPolicyFor, teamSharingFields } from "../relay/team-sharing.js";
import { loadConfig } from "../config/config.js";
import { cachedRunnerId } from "../relay/runner-id-file.js";
import { connectRelay } from "../runner/relay-link.js";
import { settingsStore } from "../store/settings-store.js";
import { ObservedSessions, type GitRemoteInfo } from "./observed-sessions.js";
import { DaemonRelayConnection } from "./relay-connection.js";
import { DaemonSocketServer } from "./socket-server.js";
import { buildObservedSummary, defaultSummarizer } from "./summary.js";
import { readTranscriptFrom } from "./transcript.js";
import { isUserMcpRegistered } from "./global-setup.js";
import { DaemonMcpBridge } from "./mcp-bridge.js";
import { TeamMemory } from "../memory/team-memory.js";
import { relayEndpoint } from "../relay/endpoints.js";
import { createTicketFromTool, relayTicketDeps } from "../work-items/index.js";

const execFileAsync = promisify(execFile);

/** How often dead claude processes are looked for (SessionEnd does not fire on kill). */
export const LIVENESS_INTERVAL_MS = 30_000;

function log(line: string): void {
  process.stderr.write(`[flaio daemon] ${new Date().toISOString()} ${line}\n`);
}

/** kill(pid, 0): alive when it succeeds or fails with EPERM (someone else's process). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Branch and origin URL of a working directory (repo detection only; nothing else is read). */
export async function gitRemoteInfo(cwd: string): Promise<GitRemoteInfo> {
  const run = async (args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync("git", args, { cwd, timeout: 5_000 });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  };
  const [branch, remoteUrl] = await Promise.all([run(["rev-parse", "--abbrev-ref", "HEAD"]), run(["remote", "get-url", "origin"])]);
  return { branch, remoteUrl };
}

export interface DaemonHandle {
  socketPath: string;
  stop(): Promise<void>;
}

/** Start the daemon. Resolves once the socket listens; rejects if another daemon owns it. */
export async function startDaemon(opts: { version: string; socketPath?: string }): Promise<DaemonHandle> {
  if (!settingsStore.getState().loaded) settingsStore.getState().load();
  const socketPath = opts.socketPath ?? process.env.FLAIO_DAEMON_SOCKET ?? defaultDaemonSocketPath();
  const toolsAvailable = await isUserMcpRegistered().catch(() => false);

  const storedToken = (): string | null => {
    settingsStore.getState().reloadTokens();
    return settingsStore.getState().config.relay.authToken ?? null;
  };
  const ownUid = (): string | null => {
    const token = storedToken();
    return token ? extractUidFromToken(token) : null;
  };

  // Its callbacks reach `sessions` and `memory`, which exist before `relay.start()` runs.
  const relay = new DaemonRelayConnection({
    connect: connectRelay,
    relayUrl: () => relayEndpoint(settingsStore.getState().config.relay.relayUrl),
    getToken: storedToken,
    refreshToken: async () => {
      const r = await refreshAuthTokenDetailed();
      return r.ok ? { ok: true, token: r.token } : { ok: false, reason: r.reason };
    },
    tokenExpiry: (token) => getTokenExpiry(token),
    onMessage: (msg) => {
      sessions.handleRelayMessage(msg);
      if (msg.type === "relay_team_memory") memory.handleTeamMemory(msg);
      else if (msg.type === "relay_memory_search_result") memory.handleSearchResult(msg);
      else if (msg.type === "relay_memory_propose_result") memory.handleProposeResult(msg);
    },
    onReady: () => {
      sessions.onRelayReady();
      memory.relayConnected();
    },
    log,
  });

  const memoryEnabled = () => settingsStore.getState().config.memory?.enabled !== false;
  const sessions = new ObservedSessions({
    send: (msg) => relay.send(msg),
    relayReady: () => relay.ready,
    now: () => Date.now(),
    isAlive: isProcessAlive,
    readTranscript: (p, offset) => readTranscriptFrom(p, offset),
    gitInfo: gitRemoteInfo,
    toolsAvailable,
    runnerId: cachedRunnerId(),
    answerPolicy: () => answerPolicyFor(loadConfig().relay, ownUid()),
    teamSharing: () => teamSharingFields(loadConfig().relay),
    log,
    onSessionEnded: (ended) => {
      memory.sessionClosed(ended.sessionId);
      void (async () => {
        const msg = await buildObservedSummary(ended, defaultSummarizer);
        if (msg && !relay.send(msg)) log(`summary for ${ended.sessionId} dropped: relay not connected`);
      })().catch((err: unknown) => log(`summary failed: ${err instanceof Error ? err.message : String(err)}`));
    },
  });

  // Tools of the user-scope flaio MCP server (src/daemon/mcp-bridge.ts).
  const memory = new TeamMemory({
    isEnabled: memoryEnabled,
    isRelayConnected: () => relay.ready,
    getSessionCwd: (id) => sessions.sessionCwd(id),
    getDetectedRepo: (id) => sessions.sessionRepo(id),
  });
  memory.setSender((msg) => {
    if (!relay.send(msg)) log(`${msg.type} dropped: relay not connected`);
  });
  const ticketDeps = relayTicketDeps(() => loadConfig().workspace);
  const mcpBridge = new DaemonMcpBridge({
    memory,
    findSession: (pid, cwd) => sessions.findSession(pid, cwd),
    isEnabled: memoryEnabled,
    canCreateTickets: () => ownUid() !== null,
    createTicket: (caller, input) => {
      storedToken();
      return createTicketFromTool(ticketDeps, caller, input);
    },
  });

  const server = new DaemonSocketServer({
    socketPath,
    onRequest: (msg, conn) => sessions.handleHook(msg, conn),
    onMcpRequest: (msg) => mcpBridge.handle(msg),
    version: opts.version,
    log,
  });
  await server.start();
  relay.start();
  const sweep = setInterval(() => sessions.sweep(), LIVENESS_INTERVAL_MS);
  log(`listening on ${socketPath} (v${opts.version})`);

  return {
    socketPath,
    async stop() {
      clearInterval(sweep);
      sessions.shutdown();
      memory.dispose();
      await server.stop();
      relay.stop();
    },
  };
}

/** `flaio daemon`: run (as CLI `version`) until SIGINT/SIGTERM. Resolves with the exit code. */
export async function runDaemon(version: string): Promise<number> {
  const handle = await startDaemon({ version }).catch((err: unknown) => {
    log(err instanceof Error ? err.message : String(err));
    return null;
  });
  if (!handle) return 1;
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  log("shutting down");
  await handle.stop().catch((err: unknown) => log(`stop failed: ${err instanceof Error ? err.message : String(err)}`));
  return 0;
}
