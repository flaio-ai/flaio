// `flaio setup --global | --uninstall` and `flaio daemon`: make Claude Code
// sessions Flaio did not start visible, and run the daemon that watches them.

import type { Command } from "commander";
import { shutdownAnalytics, trackCliEvent } from "../analytics/index.js";

export interface SetupCliOptions {
  global?: boolean;
  uninstall?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  service: boolean;
  mcp: boolean;
}

/** The analytics name of the setup run. */
export function setupCommandName(opts: Pick<SetupCliOptions, "uninstall">): string {
  return opts.uninstall ? "setup --uninstall" : "setup --global";
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Runs setup or uninstall and exits: 0 when done, 1 when it failed, 2 without exactly one of --global / --uninstall. */
export async function runSetupCommand(opts: SetupCliOptions): Promise<void> {
  trackCliEvent("cli_command_executed", { command: setupCommandName(opts) });
  if (opts.global === opts.uninstall) {
    process.stderr.write("Use exactly one of --global or --uninstall.\n");
    process.exit(2);
  }
  const { runGlobalSetup, runGlobalUninstall, defaultSetupDeps } = await import("../daemon/setup-command.js");
  const setupOpts = { yes: opts.yes, dryRun: opts.dryRun, service: opts.service, mcp: opts.mcp };
  const run = opts.uninstall ? runGlobalUninstall : runGlobalSetup;
  return Promise.resolve()
    .then(() => run(setupOpts, defaultSetupDeps()))
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      process.stderr.write(`flaio setup failed: ${errorMessage(err)}\n`);
      process.exit(1);
    });
}

/** Runs the daemon until it stops, flushes analytics, and exits with its code. */
export async function runDaemonCommand(version: string): Promise<void> {
  const { runDaemon } = await import("../daemon/daemon.js");
  const code = await runDaemon(version);
  await shutdownAnalytics().catch(() => {});
  process.exit(code);
}

export function registerSetupCommand(program: Command): void {
  program
    .command("setup")
    .description("Make every Claude Code session on this machine visible in Flaio (--global), or undo it (--uninstall)")
    .option("--global", "Install Flaio's hooks in your Claude Code user settings, the flaio MCP server and the background daemon")
    .option("--uninstall", "Remove what --global installed (your other hooks stay)")
    .option("-y, --yes", "Apply without asking")
    .option("--dry-run", "Show what would change and stop")
    .option("--no-service", "Do not install the launchd / systemd user service")
    .option("--no-mcp", "Do not register the user-scope flaio MCP server")
    .action(runSetupCommand);
}

export function registerDaemonCommand(program: Command, version: string): void {
  program
    .command("daemon")
    .description("Run the observed-sessions daemon (Claude Code sessions Flaio did not start); normally started by `flaio setup --global`")
    .action(() => runDaemonCommand(version));
}

/** Fire and forget: restart the background daemon when it runs another version. Never throws, writes nothing. */
export function startDaemonFreshnessCheck(version: string): void {
  void import("../daemon/daemon-freshness-default.js")
    .then(({ checkDaemonFreshness }) => checkDaemonFreshness(version))
    .catch(() => {});
}

/** The one-line daemon state for `flaio status`, after bringing it up to date. */
export function daemonStatusLine(version: string): Promise<string> {
  return import("../daemon/daemon-freshness-default.js")
    .then(({ daemonFreshnessLine }) => daemonFreshnessLine(version))
    .catch(() => "Daemon: unknown");
}
