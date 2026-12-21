// ---------------------------------------------------------------------------
// After `npm i -g flaio-cli` the launchd / systemd service keeps running the
// old code until something restarts it. Every `flaio` start compares the
// daemon's version with its own and restarts the service when they differ.
//
// Only acts when the user ran `flaio setup --global` (a service file exists)
// and this process is the very install that service runs, so a dev checkout
// or npx run never bounces the global daemon. A stopped daemon stays stopped:
// the service manager owns that. The service file is never rewritten here.
// ---------------------------------------------------------------------------

import { requestDaemonVersion } from "./mcp-client.js";
import type { RunCommand } from "./global-setup.js";
import { LAUNCHD_LABEL, SYSTEMD_UNIT, serviceFilePath, serviceRunsScript, type ServicePlatform } from "./service.js";
import { isSocketLive } from "./socket-server.js";

export type DaemonVersionState = { state: "none" } | { state: "version"; version: string } | { state: "unknown" } | { state: "busy" };

export type FreshnessReason = "not-installed" | "other-installation" | "not-running" | "current" | "busy";

export interface FreshnessResult {
  action: "none" | "restarted" | "skipped-locked" | "failed";
  /** The version the daemon ran (when known). */
  from?: string;
  /** This CLI's version: what the daemon runs after a restart. */
  to: string;
  reason?: FreshnessReason | string;
}

export interface FreshnessDeps {
  home: string;
  uid: number;
  platform: ServicePlatform;
  run: RunCommand;
  ownVersion: string;
  socketPath: string;
  /** Real path of the CLI script this process runs; null when unknown. */
  entryScript: string | null;
  readServiceFile(filePath: string): Promise<string | null>;
  now(): number;
  acquireLock(home: string, now: number): Promise<boolean>;
  /** Longest wait for the daemon's answer. */
  queryTimeoutMs?: number;
  /** Longest the whole check may take. */
  budgetMs?: number;
}

/**
 * Ask the daemon which version it runs. A live socket closed without a valid
 * reply is a daemon that predates the request; one that does not answer in
 * time is busy and is left alone.
 */
export async function queryDaemonVersion(socketPath: string, timeoutMs: number): Promise<DaemonVersionState> {
  if (!(await isSocketLive(socketPath, timeoutMs))) return { state: "none" };
  const answer = await requestDaemonVersion(socketPath, timeoutMs);
  if (!answer) return { state: "unknown" };
  return answer.kind === "reply" ? { state: "version", version: answer.reply.version } : { state: "busy" };
}

function restartCommand(deps: FreshnessDeps): { cmd: string; args: string[] } | null {
  if (deps.platform === "launchd") return { cmd: "launchctl", args: ["kickstart", "-k", `gui/${deps.uid}/${LAUNCHD_LABEL}`] };
  if (deps.platform === "systemd") return { cmd: "systemctl", args: ["--user", "restart", SYSTEMD_UNIT] };
  return null;
}

async function restart(deps: FreshnessDeps, from: string | undefined): Promise<FreshnessResult> {
  const to = deps.ownVersion;
  const command = restartCommand(deps);
  if (!command) return { action: "none", to, reason: "not-installed" };
  if (!(await deps.acquireLock(deps.home, deps.now()))) return { action: "skipped-locked", from, to };
  const result = await deps.run(command.cmd, command.args);
  if (result.code !== 0) {
    return { action: "failed", from, to, reason: (result.stderr || result.stdout).trim() || `${command.cmd} exit ${result.code}` };
  }
  return { action: "restarted", from, to };
}

async function check(deps: FreshnessDeps): Promise<FreshnessResult> {
  const to = deps.ownVersion;
  const filePath = serviceFilePath(deps.platform, deps.home);
  const fileText = filePath ? await deps.readServiceFile(filePath) : null;
  if (fileText === null) return { action: "none", to, reason: "not-installed" };
  if (!deps.entryScript || !serviceRunsScript(deps.platform, fileText, deps.entryScript)) {
    return { action: "none", to, reason: "other-installation" };
  }
  const running = await queryDaemonVersion(deps.socketPath, deps.queryTimeoutMs ?? 1000);
  if (running.state === "none") return { action: "none", to, reason: "not-running" };
  if (running.state === "busy") return { action: "none", to, reason: "busy" };
  if (running.state === "version" && running.version === to) return { action: "none", from: to, to, reason: "current" };
  return restart(deps, running.state === "version" ? running.version : undefined);
}

/** Bring the daemon onto this CLI's version. Never throws and finishes within `budgetMs`. */
export function ensureDaemonCurrent(deps: FreshnessDeps): Promise<FreshnessResult> {
  const timeout = deps.budgetMs ?? 2000;
  const failed = (reason: string): FreshnessResult => ({ action: "failed", to: deps.ownVersion, reason });
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(failed("timed out")), timeout);
    timer.unref();
    check(deps)
      .catch((err: unknown) => failed(err instanceof Error ? err.message : String(err)))
      .then((result) => {
        clearTimeout(timer);
        resolve(result);
      });
  });
}

/** The line `flaio status` prints for a result. */
export function describeFreshness(result: FreshnessResult): string {
  switch (result.action) {
    case "restarted":
      return `Daemon: restarted (${result.from ? `v${result.from}` : "older version"} → v${result.to})`;
    case "skipped-locked":
      return "Daemon: restart in progress";
    case "failed":
      return `Daemon: restart failed (${result.reason ?? "unknown"})`;
    case "none":
      if (result.reason === "current") return `Daemon: v${result.to} (current)`;
      if (result.reason === "not-running") return "Daemon: not running";
      if (result.reason === "busy") return "Daemon: not answering";
      if (result.reason === "other-installation") return "Daemon: managed by another Flaio install";
      return "Daemon: not installed";
  }
}
