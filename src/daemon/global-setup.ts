// ---------------------------------------------------------------------------
// `flaio setup --global` / `flaio setup --uninstall`.
//
// Makes every Claude Code session on this machine visible to Flaio (observed
// sessions) by installing ONE Flaio entry per hook event in the user's Claude
// settings, registering the user-scope flaio MCP server, and installing the
// daemon as a launchd (macOS) or systemd (Linux) user service.
//
// The settings merge is reversible and idempotent:
//   - every Flaio hook already there is removed first: the legacy
//     ~/.config/code-relay/hooks/relay-hook.sh, relay-hook.sh with and without
//     an event argument (duplicates included), and the old global
//     `npx tsx …/hooks/{hook,post-tool-hook,notification-hook}.ts` hooks, which
//     ran synchronously in every session;
//   - then the wanted entries are added. Running it twice changes nothing.
//   - Hooks that are not Flaio's are never touched.
// A timestamped backup is written before any change. The plan is computed
// first so the CLI can show it and ask before writing.
//
// Paths follow CLAUDE_CONFIG_DIR like Claude Code does: settings in
// <dir>/settings.json, the user MCP config in <dir>/.claude.json (without it:
// ~/.claude/settings.json and ~/.claude.json). The MCP config is only changed
// through the `claude mcp` CLI (that file also holds Claude's account state).
// ---------------------------------------------------------------------------

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Hook events handled by relay-hook.sh alone (observational, sync, short timeout). */
export const OBSERVED_HOOK_EVENTS = [
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "Notification",
  "SubagentStart",
  "SubagentStop",
  "TaskCompleted",
  "PreCompact",
  "SessionEnd",
  "StopFailure",
] as const;

/** Events whose entries take a matcher (tool events). The others fire on every occurrence. */
const MATCHER_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied"]);

/** Claude Code hook timeouts are in SECONDS. */
export const HOOK_TIMEOUTS = {
  observe: 5,
  sessionStart: 5,
  permission: 600,
  awaitReply: 3600,
} as const;

export const MCP_SERVER_NAME = "flaio";

export interface HookCommand {
  type: "command";
  command: string;
  timeout?: number;
  async?: boolean;
  asyncRewake?: boolean;
}

export interface HookEntry {
  matcher?: string;
  hooks: HookCommand[];
}

export type ClaudeSettings = Record<string, unknown>;

export interface SetupScripts {
  hookPath: string;
  rpcPath: string;
  /** Node binary that runs relay-hook-rpc.mjs. */
  nodePath: string;
}

// ---- Paths ---------------------------------------------------------------------------

export interface ClaudePaths {
  settingsPath: string;
  /** The user-scope MCP config (read only here; changed through `claude mcp`). */
  userConfigPath: string;
}

export function claudePaths(env: NodeJS.ProcessEnv = process.env): ClaudePaths {
  const home = env.HOME || os.homedir();
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) {
    return { settingsPath: path.join(configDir, "settings.json"), userConfigPath: path.join(configDir, ".claude.json") };
  }
  return { settingsPath: path.join(home, ".claude", "settings.json"), userConfigPath: path.join(home, ".claude.json") };
}

// ---- Recognising Flaio's hooks ---------------------------------------------------------

const FLAIO_SCRIPT_RE = /(?:^|[\s"'/])(?:relay-hook\.sh|relay-hook-rpc\.mjs)(?:["'\s]|$)/;
const FLAIO_DIR_RE = /[/\\]\.config[/\\](?:flaio|code-relay)[/\\]hooks[/\\]/;
const LEGACY_TS_HOOK_RE =
  /(?:code-relay|flaio)[^\s"']*[/\\](?:src[/\\])?hooks[/\\](?:hook|post-tool-hook|notification-hook|stop-hook)\.(?:ts|js)\b/;
const LEGACY_MARKERS = ["src/hook.js", "src/stop-hook.js", "src/post-tool-hook.js"];

/**
 * True for a hook command Flaio (or its predecessor, code-relay) installed
 * globally. Anything else is the user's and is left alone.
 */
export function isFlaioHookCommand(command: string): boolean {
  if (FLAIO_DIR_RE.test(command) && FLAIO_SCRIPT_RE.test(command)) return true;
  if (/relay-hook-rpc\.mjs/.test(command) && /flaio/.test(command)) return true;
  if (LEGACY_TS_HOOK_RE.test(command)) return true;
  return LEGACY_MARKERS.some((m) => command.includes(m) && /code-relay|flaio/.test(command));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function commandOf(hook: unknown): string | null {
  return isRecord(hook) && typeof hook.command === "string" ? hook.command : null;
}

/** True when `flaio setup --global` hooks are in these settings (the permission helper is the marker). */
export function hasGlobalSetup(settings: ClaudeSettings): boolean {
  const hooks = settings.hooks;
  if (!isRecord(hooks)) return false;
  const entries = hooks.PermissionRequest;
  if (!Array.isArray(entries)) return false;
  return entries.some(
    (e) => isRecord(e) && Array.isArray(e.hooks) && e.hooks.some((h) => /relay-hook-rpc\.mjs["']?\s+permission/.test(commandOf(h) ?? "")),
  );
}

// ---- The wanted entries ---------------------------------------------------------------------

function quote(p: string): string {
  return /^[A-Za-z0-9_./~+-]+$/.test(p) ? p : `"${p.replace(/(["\\$`])/g, "\\$1")}"`;
}

function entry(event: string, hooks: HookCommand[]): HookEntry {
  return MATCHER_EVENTS.has(event) ? { matcher: "", hooks } : { hooks };
}

/** One Flaio entry per event (spike: "Proposed hook script change"). */
export function desiredHooks(scripts: SetupScripts): Record<string, HookEntry[]> {
  const sh = (event: string, timeout: number): HookCommand => ({
    type: "command",
    command: `${quote(scripts.hookPath)} ${event}`,
    timeout,
  });
  const rpc = (mode: string, timeout: number, extra: Partial<HookCommand> = {}): HookCommand => ({
    type: "command",
    command: `${quote(scripts.nodePath)} ${quote(scripts.rpcPath)} ${mode}`,
    timeout,
    ...extra,
  });
  const out: Record<string, HookEntry[]> = {};
  for (const event of OBSERVED_HOOK_EVENTS) out[event] = [entry(event, [sh(event, HOOK_TIMEOUTS.observe)])];
  out.SessionStart = [
    entry("SessionStart", [sh("SessionStart", HOOK_TIMEOUTS.observe), rpc("session-start", HOOK_TIMEOUTS.sessionStart)]),
  ];
  out.PermissionRequest = [
    entry("PermissionRequest", [sh("PermissionRequest", HOOK_TIMEOUTS.observe), rpc("permission", HOOK_TIMEOUTS.permission)]),
  ];
  out.Stop = [
    entry("Stop", [
      sh("Stop", HOOK_TIMEOUTS.observe),
      rpc("await-reply", HOOK_TIMEOUTS.awaitReply, { async: true, asyncRewake: true }),
    ]),
  ];
  return out;
}

// ---- Planning ---------------------------------------------------------------------------------

export interface SettingsPlan {
  next: ClaudeSettings;
  /** Human-readable lines, one per change. Empty: nothing to do. */
  changes: string[];
}

/** Settings without any Flaio hook. Other hooks (and entries mixing both) keep the user's part. */
function withoutFlaioHooks(settings: ClaudeSettings): { next: ClaudeSettings; removed: Map<string, string[]> } {
  const next: ClaudeSettings = structuredClone(settings);
  const removed = new Map<string, string[]>();
  const hooks = next.hooks;
  if (!isRecord(hooks)) return { next, removed };
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const kept: unknown[] = [];
    for (const e of entries) {
      if (!isRecord(e)) {
        kept.push(e);
        continue;
      }
      // Old flat format: { type, command }.
      const flat = commandOf(e);
      if (flat !== null && !Array.isArray(e.hooks)) {
        if (isFlaioHookCommand(flat)) removed.set(event, [...(removed.get(event) ?? []), flat]);
        else kept.push(e);
        continue;
      }
      if (!Array.isArray(e.hooks)) {
        kept.push(e);
        continue;
      }
      const userHooks = e.hooks.filter((h) => {
        const cmd = commandOf(h);
        if (cmd !== null && isFlaioHookCommand(cmd)) {
          removed.set(event, [...(removed.get(event) ?? []), cmd]);
          return false;
        }
        return true;
      });
      if (userHooks.length > 0) kept.push({ ...e, hooks: userHooks });
    }
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length === 0) delete next.hooks;
  return { next, removed };
}

function summarize(before: Map<string, string[]>, after: Record<string, HookEntry[]>): string[] {
  const lines: string[] = [];
  const events = new Set([...before.keys(), ...Object.keys(after)]);
  for (const event of [...events].sort()) {
    const old = before.get(event) ?? [];
    const wanted = (after[event] ?? []).flatMap((e) => e.hooks.map((h) => h.command));
    const removed = old.filter((c) => !wanted.includes(c));
    const added = wanted.filter((c) => !old.includes(c));
    const dupes = old.length - new Set(old).size;
    for (const c of removed) lines.push(`${event}: remove ${c}`);
    if (dupes > 0 && removed.length === 0) lines.push(`${event}: remove ${dupes} duplicate Flaio hook(s)`);
    for (const c of added) lines.push(`${event}: add ${c}`);
  }
  return lines;
}

/** Stable structural comparison (key order ignored). */
function sameJson(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : isRecord(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]))
        : v;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** What `flaio setup --global` will do to these settings. */
export function planGlobalSetup(settings: ClaudeSettings, scripts: SetupScripts): SettingsPlan {
  const { next, removed } = withoutFlaioHooks(settings);
  const wanted = desiredHooks(scripts);
  const hooks: Record<string, unknown[]> = isRecord(next.hooks) ? (next.hooks as Record<string, unknown[]>) : {};
  for (const [event, entries] of Object.entries(wanted)) {
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), ...entries];
  }
  next.hooks = hooks;
  if (sameJson(settings, next)) return { next: settings, changes: [] };
  const changes = summarize(removed, wanted);
  // Same hooks in another order or with other options (timeouts): still a change.
  return { next, changes: changes.length > 0 ? changes : ["update Flaio hook options"] };
}

/** What `flaio setup --uninstall` will do: remove every Flaio hook, keep everything else. */
export function planGlobalUninstall(settings: ClaudeSettings): SettingsPlan {
  const { next, removed } = withoutFlaioHooks(settings);
  if (sameJson(settings, next)) return { next: settings, changes: [] };
  return { next, changes: summarize(removed, {}) };
}

// ---- Files ---------------------------------------------------------------------------------------

/** Read settings. Missing file: {}. Unparseable: throws (never overwrite a file we cannot read). */
export async function readSettingsFile(filePath: string): Promise<ClaudeSettings> {
  let text: string;
  try {
    text = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  if (!text.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`${filePath} is not a JSON object`);
  return parsed;
}

export function backupPath(filePath: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `${filePath}.flaio-backup-${stamp}`;
}

/** Copy the file to a timestamped backup (when it exists). Returns the backup path or null. */
export async function backupFile(filePath: string, now: Date): Promise<string | null> {
  const target = backupPath(filePath, now);
  try {
    await fs.copyFile(filePath, target, fs.constants.COPYFILE_EXCL);
    return target;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Write JSON atomically (temp file + rename), keeping the file's mode. */
export async function writeSettingsFile(filePath: string, settings: ClaudeSettings): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  let mode = 0o600;
  try {
    mode = (await fs.stat(filePath)).mode & 0o777;
  } catch {
    // New file.
  }
  const tmp = `${filePath}.flaio-tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(settings, null, 2) + "\n", { mode });
  await fs.rename(tmp, filePath);
}

// ---- MCP -------------------------------------------------------------------------------------------

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunCommand = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<CommandResult>;

export interface FlaioCommand {
  command: string;
  args: string[];
}

/** How to start this flaio again from a hook, MCP config or service (absolute paths when built). */
export function currentFlaioCommand(argv: readonly string[] = process.argv, execPath = process.execPath): FlaioCommand {
  const entry = argv[1];
  if (entry && /\.(c|m)?js$/.test(entry)) return { command: execPath, args: [path.resolve(entry)] };
  return { command: "flaio", args: [] };
}

/** Register the user-scope flaio MCP server: remove (ignoring "not found"), then add the exact entry. */
export async function registerUserMcp(run: RunCommand, flaio: FlaioCommand): Promise<CommandResult> {
  await run("claude", ["mcp", "remove", "--scope", "user", MCP_SERVER_NAME]).catch(() => null);
  const json = JSON.stringify({ type: "stdio", command: flaio.command, args: [...flaio.args, "mcp"] });
  return run("claude", ["mcp", "add-json", "--scope", "user", MCP_SERVER_NAME, json]);
}

export async function unregisterUserMcp(run: RunCommand): Promise<CommandResult> {
  return run("claude", ["mcp", "remove", "--scope", "user", MCP_SERVER_NAME]);
}

/** The user-scope flaio MCP server exists (read only). */
export async function isUserMcpRegistered(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(claudePaths(env).userConfigPath, "utf-8"));
    return isRecord(parsed) && isRecord(parsed.mcpServers) && MCP_SERVER_NAME in parsed.mcpServers;
  } catch {
    return false;
  }
}
