// ---------------------------------------------------------------------------
// The files and commands behind `flaio setup --global` (./global-setup.ts):
// where Claude's settings live, reading, backing up and writing them, and
// registering the user-scope flaio MCP server through the `claude mcp` CLI.
// ---------------------------------------------------------------------------

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const MCP_SERVER_NAME = "flaio";

export type ClaudeSettings = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

// ---- Files ---------------------------------------------------------------------------------------

/** File text; null when the file does not exist. Other read errors are thrown. */
function readTextIfExists(filePath: string): Promise<string | null> {
  return fs.readFile(filePath, "utf-8").catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  });
}

/** Read settings. Missing file: {}. Unparseable: throws (never overwrite a file we cannot read). */
export async function readSettingsFile(filePath: string): Promise<ClaudeSettings> {
  const text = await readTextIfExists(filePath);
  if (text === null || !text.trim()) return {};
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

/**
 * The file a write should replace: the symlink's target when `filePath` is a
 * symlink (dotfiles setups link ~/.claude/settings.json into a repo), so the
 * link survives; `filePath` itself when it doesn't exist yet.
 */
function writeTarget(filePath: string): Promise<string> {
  return fs.realpath(filePath).catch(() => filePath);
}

/** Write JSON atomically (temp file + rename next to the real file), keeping the file's mode. */
export async function writeSettingsFile(filePath: string, settings: ClaudeSettings): Promise<void> {
  const target = await writeTarget(filePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  // A new file gets 0600.
  const mode = await fs
    .stat(target)
    .then((stat) => stat.mode & 0o777)
    .catch(() => 0o600);
  const tmp = `${target}.flaio-tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(settings, null, 2) + "\n", { mode });
  await fs.rename(tmp, target);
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
