// ---------------------------------------------------------------------------
// The `flaio setup --global` / `--uninstall` flows: plan, show, confirm,
// back up, write, then the MCP registration and the service. Every side
// effect outside HOME's files goes through injected functions, so tests run
// the whole flow against a temp HOME / CLAUDE_CONFIG_DIR with fakes.
// ---------------------------------------------------------------------------

import { execFile } from "node:child_process";
import path from "node:path";
import readline from "node:readline/promises";
import { installHookScripts } from "../agents/sideband/hook-scripts.js";
import {
  backupFile,
  claudePaths,
  planGlobalSetup,
  planGlobalUninstall,
  readSettingsFile,
  registerUserMcp,
  unregisterUserMcp,
  writeSettingsFile,
  type CommandResult,
  type RunCommand,
  type SettingsPlan,
} from "./global-setup.js";
import { installService, uninstallService, type ServicePlatform } from "./service.js";
import { legacyHookFilter } from "../hooks/legacy-hook-lookup.js";
import { resolveFlaioCommand, servicePathEnv, stableNodePath, type FlaioCommandResult } from "./stable-command.js";
import { currentCommandInputs, diskProbe } from "./stable-command-io.js";

export interface SetupOptions {
  /** Apply without asking. */
  yes?: boolean;
  /** Show the plan and stop. */
  dryRun?: boolean;
  /** Skip the launchd / systemd service. */
  service?: boolean;
  /** Skip the user-scope MCP registration. */
  mcp?: boolean;
}

export interface SetupDeps {
  env: NodeJS.ProcessEnv;
  run: RunCommand;
  confirm(question: string): Promise<boolean>;
  out(line: string): void;
  now(): Date;
  /** How the MCP server and the service start flaio; not ok when there is no lasting install. */
  flaio: FlaioCommandResult;
  /** Absolute node binary for the hooks. */
  nodePath: string;
  /** PATH written into the service. */
  servicePath: string;
  uid: number;
  platform?: ServicePlatform;
  /** Pause between service state reads after starting it. */
  wait?: (ms: number) => Promise<void>;
}

export interface SetupOutcome {
  applied: boolean;
  changes: string[];
  backup: string | null;
  warnings: string[];
}

/** Run a command; never throws (a missing binary is exit code 127). */
export const runCommand: RunCommand = (cmd, args, env) =>
  new Promise<CommandResult>((resolve) => {
    execFile(cmd, args, { env: env ?? process.env, timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : 127) : 0;
      resolve({ code: err && code === 0 ? 1 : code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (err ? err.message : "")) });
    });
  });

/** Ask on the terminal. Without a TTY the answer is no (use --yes). */
export async function confirmOnTty(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export function defaultSetupDeps(): SetupDeps {
  const inputs = currentCommandInputs(process.env);
  const nodePath = stableNodePath(inputs, diskProbe);
  return {
    env: process.env,
    run: runCommand,
    confirm: confirmOnTty,
    out: (line) => process.stdout.write(`${line}\n`),
    now: () => new Date(),
    flaio: resolveFlaioCommand(inputs, diskProbe, nodePath),
    nodePath,
    servicePath: servicePathEnv(inputs.pathEnv, nodePath, inputs),
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** The command line setup will write down, or why there is none. */
function flaioCommandLine(flaio: FlaioCommandResult, subcommand: string): string {
  return flaio.ok ? [flaio.flaio.command, ...flaio.flaio.args, subcommand].join(" ") : `skipped: ${flaio.reason}`;
}

function homeOf(env: NodeJS.ProcessEnv): string {
  if (!env.HOME) throw new Error("HOME is not set");
  return env.HOME;
}

/** Print the plan's lines, or `none` when there is nothing to change. */
function printChanges(out: (line: string) => void, changes: string[], none: string): void {
  if (changes.length === 0) out(none);
  else changes.forEach((line) => out(`  ${line}`));
}

function notApplied(changes: string[]): SetupOutcome {
  return { applied: false, changes, backup: null, warnings: [] };
}

/** Back up and write the planned settings (only when something changes). Returns the backup path. */
async function writePlannedSettings(settingsPath: string, plan: SettingsPlan, deps: SetupDeps): Promise<string | null> {
  if (plan.changes.length === 0) return null;
  const backup = await backupFile(settingsPath, deps.now());
  await writeSettingsFile(settingsPath, plan.next);
  if (backup) deps.out(`Backup: ${backup}`);
  return backup;
}

/** The output of a failed `claude` command, or its exit code when it printed nothing. */
export function commandOutput(result: CommandResult): string {
  return (result.stderr || result.stdout).trim() || `exit ${result.code}`;
}

/** A missing server is what uninstall wants: not a failure. */
export function isMcpRemoveFailure(result: CommandResult): boolean {
  return result.code !== 0 && !/not found|no .*server/i.test(result.stderr + result.stdout);
}

async function registerMcpWarnings(deps: SetupDeps): Promise<string[]> {
  if (!deps.flaio.ok) return [`User MCP server not registered: ${deps.flaio.reason}`];
  const r = await registerUserMcp((c, a) => deps.run(c, a, deps.env), deps.flaio.flaio);
  return r.code !== 0 ? [`claude mcp add-json failed: ${commandOutput(r)}`] : [];
}

async function unregisterMcpWarnings(deps: SetupDeps): Promise<string[]> {
  const r = await unregisterUserMcp((c, a) => deps.run(c, a, deps.env));
  return isMcpRemoveFailure(r) ? [`claude mcp remove failed: ${commandOutput(r)}`] : [];
}

async function installServiceWarnings(home: string, deps: SetupDeps): Promise<string[]> {
  if (!deps.flaio.ok) return [`Background service not installed: ${deps.flaio.reason}`];
  const svc = await installService(
    { home, flaio: deps.flaio.flaio, pathEnv: deps.servicePath, uid: deps.uid, run: (c, a) => deps.run(c, a, deps.env), wait: deps.wait },
    deps.platform,
  );
  if (svc.filePath) deps.out(`Service: ${svc.filePath}`);
  return svc.warnings;
}

async function uninstallServiceWarnings(home: string, deps: SetupDeps): Promise<string[]> {
  const svc = await uninstallService({ home, uid: deps.uid, run: (c, a) => deps.run(c, a, deps.env) }, deps.platform);
  return svc.warnings;
}

function finish(deps: SetupDeps, changes: string[], backup: string | null, warnings: string[], done: string): SetupOutcome {
  warnings.forEach((w) => deps.out(`Warning: ${w}`));
  deps.out(done);
  return { applied: true, changes, backup, warnings };
}

export async function runGlobalSetup(opts: SetupOptions, deps: SetupDeps): Promise<SetupOutcome> {
  const home = homeOf(deps.env);
  const { settingsPath } = claudePaths(deps.env);
  const hookDir = path.join(home, ".config", "flaio", "hooks");
  const scripts = {
    hookPath: path.join(hookDir, "relay-hook.sh"),
    rpcPath: path.join(hookDir, "relay-hook-rpc.mjs"),
    nodePath: deps.nodePath,
  };
  const settings = await readSettingsFile(settingsPath);
  const plan = planGlobalSetup(settings, scripts, await legacyHookFilter(settings));

  deps.out(`Claude Code settings: ${settingsPath}`);
  printChanges(deps.out, plan.changes, "  Hooks are already set up; nothing to change.");
  if (opts.mcp !== false) deps.out(`User MCP server: flaio (${flaioCommandLine(deps.flaio, "mcp")})`);
  if (opts.service !== false) deps.out(`Background service: ${deps.flaio.ok ? "flaio daemon (starts at login)" : `skipped: ${deps.flaio.reason}`}`);
  if (opts.dryRun) return notApplied(plan.changes);

  if (!opts.yes && !(await deps.confirm("Apply these changes?"))) {
    deps.out("Nothing changed.");
    return notApplied(plan.changes);
  }

  // Scripts first: the settings must never point at hooks that are not there.
  await installHookScripts(hookDir, deps.nodePath);
  const backup = await writePlannedSettings(settingsPath, plan, deps);
  const mcpWarnings = opts.mcp !== false ? await registerMcpWarnings(deps) : [];
  const serviceWarnings = opts.service !== false ? await installServiceWarnings(home, deps) : [];
  return finish(
    deps,
    plan.changes,
    backup,
    [...mcpWarnings, ...serviceWarnings],
    deps.flaio.ok
      ? "Done. Claude Code sessions started from now on are visible in Flaio."
      : "Hooks are set up, but sessions started outside Flaio stay hidden until flaio is installed globally and this runs again.",
  );
}

export async function runGlobalUninstall(opts: SetupOptions, deps: SetupDeps): Promise<SetupOutcome> {
  const home = homeOf(deps.env);
  const { settingsPath } = claudePaths(deps.env);
  const settings = await readSettingsFile(settingsPath);
  const plan = planGlobalUninstall(settings, await legacyHookFilter(settings));

  deps.out(`Claude Code settings: ${settingsPath}`);
  printChanges(deps.out, plan.changes, "  No Flaio hooks found.");
  if (opts.mcp !== false) deps.out("User MCP server: remove flaio");
  if (opts.service !== false) deps.out("Background service: stop and remove");
  if (opts.dryRun) return notApplied(plan.changes);
  if (!opts.yes && !(await deps.confirm("Remove Flaio from Claude Code?"))) {
    deps.out("Nothing changed.");
    return notApplied(plan.changes);
  }

  const backup = await writePlannedSettings(settingsPath, plan, deps);
  const mcpWarnings = opts.mcp !== false ? await unregisterMcpWarnings(deps) : [];
  const serviceWarnings = opts.service !== false ? await uninstallServiceWarnings(home, deps) : [];
  return finish(
    deps,
    plan.changes,
    backup,
    [...mcpWarnings, ...serviceWarnings],
    "Done. Flaio's hooks are removed; your other hooks are unchanged.",
  );
}
