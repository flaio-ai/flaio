// ---------------------------------------------------------------------------
// `flaio daemon`: the observed-sessions daemon. Headless like `flaio runner`
// (no Ink, no TTY): a unix socket for the hooks, one relay connection with
// the user's stored login, and the ObservedSessions state. Started by the
// launchd / systemd user service that `flaio setup --global` installs.
// ---------------------------------------------------------------------------

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defaultDaemonSocketPath } from "../agents/sideband/hook-scripts.js";
import { refreshAuthTokenDetailed, getTokenExpiry } from "../relay/relay-auth.js";
import { connectRelay } from "../runner/relay-link.js";
import { settingsStore } from "../store/settings-store.js";
import { ObservedSessions, type GitRemoteInfo } from "./observed-sessions.js";
import { DaemonRelayConnection } from "./relay-connection.js";
import { DaemonSocketServer } from "./socket-server.js";
import { buildObservedSummary, loadSummarizer } from "./summary.js";
import { readTranscriptFrom } from "./transcript.js";
import { isUserMcpRegistered } from "./global-setup.js";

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
export async function startDaemon(opts: { socketPath?: string } = {}): Promise<DaemonHandle> {
  if (!settingsStore.getState().loaded) settingsStore.getState().load();
  const socketPath = opts.socketPath ?? process.env.FLAIO_DAEMON_SOCKET ?? defaultDaemonSocketPath();
  const toolsAvailable = await isUserMcpRegistered().catch(() => false);
  const summarizerPromise = loadSummarizer();

  // eslint-disable-next-line prefer-const -- assigned after `sessions`, which needs it
  let relay: DaemonRelayConnection;
  const sessions = new ObservedSessions({
    send: (msg) => relay.send(msg),
    relayReady: () => relay.ready,
    now: () => Date.now(),
    isAlive: isProcessAlive,
    readTranscript: (p, offset) => readTranscriptFrom(p, offset),
    gitInfo: gitRemoteInfo,
    toolsAvailable,
    log,
    onSessionEnded: (ended) => {
      void (async () => {
        const msg = await buildObservedSummary(ended, await summarizerPromise);
        if (msg && !relay.send(msg)) log(`summary for ${ended.sessionId} dropped: relay not connected`);
      })().catch((err: unknown) => log(`summary failed: ${err instanceof Error ? err.message : String(err)}`));
    },
  });

  relay = new DaemonRelayConnection({
    connect: connectRelay,
    relayUrl: () => process.env.RELAY_URL || settingsStore.getState().config.relay.relayUrl,
    getToken: () => {
      settingsStore.getState().reloadTokens();
      return settingsStore.getState().config.relay.authToken ?? null;
    },
    refreshToken: async () => {
      const r = await refreshAuthTokenDetailed();
      return r.ok ? { ok: true, token: r.token } : { ok: false, reason: r.reason };
    },
    tokenExpiry: (token) => getTokenExpiry(token),
    onMessage: (msg) => {
      sessions.handleRelayMessage(msg);
    },
    onReady: () => sessions.onRelayReady(),
    log,
  });

  const server = new DaemonSocketServer({
    socketPath,
    onRequest: (msg, conn) => sessions.handleHook(msg, conn),
    log,
  });
  await server.start();
  relay.start();
  const sweep = setInterval(() => sessions.sweep(), LIVENESS_INTERVAL_MS);
  log(`listening on ${socketPath}`);

  return {
    socketPath,
    async stop() {
      clearInterval(sweep);
      sessions.shutdown();
      await server.stop();
      relay.stop();
    },
  };
}

/** `flaio daemon`: run until SIGINT/SIGTERM. Resolves with the exit code. */
export async function runDaemon(): Promise<number> {
  let handle: DaemonHandle;
  try {
    handle = await startDaemon();
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    return 1;
  }
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  log("shutting down");
  await handle.stop().catch((err: unknown) => log(`stop failed: ${err instanceof Error ? err.message : String(err)}`));
  return 0;
}
