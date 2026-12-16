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
  currentFlaioCommand,
  planGlobalSetup,
  planGlobalUninstall,
  readSettingsFile,
  registerUserMcp,
  unregisterUserMcp,
  writeSettingsFile,
  type CommandResult,
  type FlaioCommand,
  type RunCommand,
} from "./global-setup.js";
import { installService, uninstallService, type ServicePlatform } from "./service.js";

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
  flaio: FlaioCommand;
  nodePath: string;
  uid: number;
  platform?: ServicePlatform;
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
  return {
    env: process.env,
    run: runCommand,
    confirm: confirmOnTty,
    out: (line) => process.stdout.write(`${line}\n`),
    now: () => new Date(),
    flaio: currentFlaioCommand(),
    nodePath: process.execPath,
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
  };
}

function homeOf(env: NodeJS.ProcessEnv): string {
  if (!env.HOME) throw new Error("HOME is not set");
  return env.HOME;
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
  const plan = planGlobalSetup(settings, scripts);
  const outcome: SetupOutcome = { applied: false, changes: plan.changes, backup: null, warnings: [] };

  deps.out(`Claude Code settings: ${settingsPath}`);
  if (plan.changes.length === 0) deps.out("  Hooks are already set up; nothing to change.");
  else for (const line of plan.changes) deps.out(`  ${line}`);
  if (opts.mcp !== false) deps.out(`User MCP server: flaio (${[deps.flaio.command, ...deps.flaio.args, "mcp"].join(" ")})`);
  if (opts.service !== false) deps.out("Background service: flaio daemon (starts at login)");
  if (opts.dryRun) return outcome;

  if (!opts.yes && !(await deps.confirm("Apply these changes?"))) {
    deps.out("Nothing changed.");
    return outcome;
  }

  // Scripts first: the settings must never point at hooks that are not there.
  await installHookScripts(hookDir);
  if (plan.changes.length > 0) {
    outcome.backup = await backupFile(settingsPath, deps.now());
    await writeSettingsFile(settingsPath, plan.next);
    if (outcome.backup) deps.out(`Backup: ${outcome.backup}`);
  }
  if (opts.mcp !== false) {
    const r = await registerUserMcp((c, a) => deps.run(c, a, deps.env), deps.flaio);
    if (r.code !== 0) outcome.warnings.push(`claude mcp add-json failed: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
  }
  if (opts.service !== false) {
    const svc = await installService(
      { home, flaio: deps.flaio, pathEnv: deps.env.PATH ?? "/usr/bin:/bin", uid: deps.uid, run: (c, a) => deps.run(c, a, deps.env) },
      deps.platform,
    );
    outcome.warnings.push(...svc.warnings);
    if (svc.filePath) deps.out(`Service: ${svc.filePath}`);
  }
  for (const w of outcome.warnings) deps.out(`Warning: ${w}`);
  outcome.applied = true;
  deps.out("Done. Claude Code sessions started from now on are visible in Flaio.");
  return outcome;
}

export async function runGlobalUninstall(opts: SetupOptions, deps: SetupDeps): Promise<SetupOutcome> {
  const home = homeOf(deps.env);
  const { settingsPath } = claudePaths(deps.env);
  const settings = await readSettingsFile(settingsPath);
  const plan = planGlobalUninstall(settings);
  const outcome: SetupOutcome = { applied: false, changes: plan.changes, backup: null, warnings: [] };

  deps.out(`Claude Code settings: ${settingsPath}`);
  if (plan.changes.length === 0) deps.out("  No Flaio hooks found.");
  else for (const line of plan.changes) deps.out(`  ${line}`);
  if (opts.mcp !== false) deps.out("User MCP server: remove flaio");
  if (opts.service !== false) deps.out("Background service: stop and remove");
  if (opts.dryRun) return outcome;
  if (!opts.yes && !(await deps.confirm("Remove Flaio from Claude Code?"))) {
    deps.out("Nothing changed.");
    return outcome;
  }

  if (plan.changes.length > 0) {
    outcome.backup = await backupFile(settingsPath, deps.now());
    await writeSettingsFile(settingsPath, plan.next);
    if (outcome.backup) deps.out(`Backup: ${outcome.backup}`);
  }
  if (opts.mcp !== false) {
    const r = await unregisterUserMcp((c, a) => deps.run(c, a, deps.env));
    if (r.code !== 0 && !/not found|no .*server/i.test(r.stderr + r.stdout)) {
      outcome.warnings.push(`claude mcp remove failed: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
    }
  }
  if (opts.service !== false) {
    const svc = await uninstallService({ home, uid: deps.uid, run: (c, a) => deps.run(c, a, deps.env) }, deps.platform);
    outcome.warnings.push(...svc.warnings);
  }
  for (const w of outcome.warnings) deps.out(`Warning: ${w}`);
  outcome.applied = true;
  deps.out("Done. Flaio's hooks are removed; your other hooks are unchanged.");
  return outcome;
}
