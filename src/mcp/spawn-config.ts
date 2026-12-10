// ---------------------------------------------------------------------------
// MCP spawn config for ticket agents (WS-A2 → used by WS-A1 on spawn)
//
// getMcpSpawnConfig() registers a per-session token and writes:
//   - mcp.json      — Claude Code `--mcp-config` file pointing at `flaio mcp`
//   - settings.json — Claude Code `--settings` file adding the ticket Stop hook
// into a private temp dir (0700/0600, the token is a secret).
// Must not import relay-client (A1 imports this module).
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FLAIO_MCP_SERVER_NAME,
  FLAIO_MCP_TOOLS_ENV,
  isTicketBoundToolset,
  type FlaioMcpToolset,
  type SessionBoundToolset,
} from "../contracts/mcp-tools.js";
import { getHookSocketPath } from "../hooks/hook-server.js";
import { registerMcpSession, revokeMcpSession } from "./session-registry.js";
import { servableTools } from "./tool-registry.js";

/**
 * Value of FLAIO_MCP_TOOLS_ENV for a session of `toolset`: the tools this
 * process (the one that answers the session's tool calls) can serve now. The
 * `flaio mcp` process offers the agent exactly these.
 */
export function servableToolsEnv(toolset: FlaioMcpToolset | null | undefined): string {
  return servableTools(toolset).join(",");
}

const here = path.dirname(fileURLToPath(import.meta.url));

export interface McpSpawnConfig {
  /** Pass as `--mcp-config <path>` to Claude Code. */
  mcpConfigPath: string;
  /** Pass as `--settings <path>` to Claude Code to enable the ticket Stop hook. */
  settingsPath: string;
  /**
   * Env vars to add to the AGENT process env. Hooks and plugin-provided MCP
   * servers inherit them, so the Flaio plugin's `flaio` server (if the user has
   * the plugin enabled) is bridged to the same ticket session as the
   * --mcp-config one. Includes the session token.
   */
  env: Record<string, string>;
  /** Per-session token (already embedded in mcp.json's server env). */
  token: string;
  /** Temp directory holding both files. */
  dir: string;
}

export interface McpSpawnOptions {
  /** Ticket worktree path. Strongly recommended; otherwise the MCP process cwd is used. */
  worktreePath?: string;
  /** Override the hook server socket (defaults to getHookSocketPath(), i.e. the running HookServer's). */
  socketPath?: string;
  /** Override the node binary / CLI entry (tests). */
  nodePath?: string;
  cliEntry?: string;
  /**
   * Tools the session may call (FLAIO_MCP_TOOLSET for the MCP process, and
   * enforced by the CLI per token). Default: the ticket tools. Must be a
   * ticket-bound toolset: sessions without a ticket do not go through here.
   */
  toolset?: FlaioMcpToolset;
  /**
   * Agent permission rules written into the settings file (Claude Code
   * `permissions.allow` / `permissions.deny`). Used by PR jobs.
   */
  permissions?: { allow: string[]; deny: string[] };
  /** Add the ticket Stop hook to the settings file (default true; PR jobs have no handoff note). */
  stopHook?: boolean;
  /**
   * Put the session token into the AGENT env too (default true, so a Flaio
   * plugin MCP server is bridged to the same session). PR jobs keep it only in
   * mcp.json: the agent itself never needs it.
   */
  tokenInAgentEnv?: boolean;
}

/** Return a `[command, ...args]` that runs a flaio source/dist module with node. */
export function nodeInvocation(entry: string, nodePath: string = process.execPath): { command: string; args: string[] } {
  if (/\.(ts|tsx|mts)$/.test(entry)) {
    // Dev mode (running from src via tsx): load the tsx ESM loader by absolute URL
    // so it resolves regardless of the agent's cwd.
    let loader = "tsx";
    try {
      loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    } catch {
      // fall back to bare specifier
    }
    return { command: nodePath, args: ["--import", loader, entry] };
  }
  return { command: nodePath, args: [entry] };
}

function firstExisting(candidates: string[]): string {
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}

/** Path of the flaio CLI entry next to this module (dist/cli.js or src/cli.tsx). */
export function resolveCliEntry(): string {
  return firstExisting([path.resolve(here, "../cli.js"), path.resolve(here, "../cli.tsx")]);
}

/** Path of the Stop hook script (dist/hooks/stop-hook.js or src/hooks/stop-hook.ts). */
export function resolveStopHookEntry(): string {
  return firstExisting([path.resolve(here, "../hooks/stop-hook.js"), path.resolve(here, "../hooks/stop-hook.ts")]);
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Build the `--mcp-config` JSON object (Claude Code format). */
export function buildMcpConfigJson(
  ticketId: string,
  jobId: string | null,
  token: string,
  opts: McpSpawnOptions = {},
): { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> } {
  const { command, args } = nodeInvocation(opts.cliEntry ?? resolveCliEntry(), opts.nodePath);
  const toolArgs = ["mcp", "--ticket", ticketId, ...(jobId ? ["--job", jobId] : [])];
  const env: Record<string, string> = {
    FLAIO_MCP_TOKEN: token,
    FLAIO_HOOK_SOCKET: opts.socketPath ?? getHookSocketPath(),
    FLAIO_TICKET_ID: ticketId,
  };
  if (jobId) env.FLAIO_JOB_ID = jobId;
  if (opts.worktreePath) env.FLAIO_TICKET_WORKTREE = opts.worktreePath;
  if (opts.toolset && opts.toolset !== "ticket") env.FLAIO_MCP_TOOLSET = opts.toolset;
  env[FLAIO_MCP_TOOLS_ENV] = servableToolsEnv(opts.toolset);
  return { mcpServers: { [FLAIO_MCP_SERVER_NAME]: { command, args: [...args, ...toolArgs], env } } };
}

/**
 * Build the `--settings` JSON object: the ticket Stop hook (unless
 * `stopHook: false`) and, when given, permission rules.
 */
export function buildAgentSettingsJson(opts: McpSpawnOptions = {}): Record<string, unknown> {
  const settings: Record<string, unknown> = opts.stopHook === false ? {} : buildStopHookSettingsJson(opts);
  if (opts.permissions) {
    settings.permissions = { allow: [...opts.permissions.allow], deny: [...opts.permissions.deny] };
  }
  return settings;
}

/** Build the `--settings` JSON object adding the ticket Stop hook. */
export function buildStopHookSettingsJson(opts: McpSpawnOptions = {}): Record<string, unknown> {
  const { command, args } = nodeInvocation(resolveStopHookEntry(), opts.nodePath);
  return {
    hooks: {
      Stop: [
        {
          hooks: [{ type: "command", command: [command, ...args].map(shellQuote).join(" "), timeout: 30 }],
        },
      ],
    },
  };
}

/**
 * Register an MCP session for a ticket job and write the spawn files.
 *
 * WS-A1 usage when spawning Claude Code for a job:
 *   const cfg = getMcpSpawnConfig(ticket.id, job.id, { worktreePath });
 *   args.push("--mcp-config", cfg.mcpConfigPath, "--settings", cfg.settingsPath);
 *   env = { ...env, ...cfg.env };
 *   // on exit: disposeMcpSpawnConfig(cfg)
 */
export function getMcpSpawnConfig(ticketId: string, jobId: string | null, opts: McpSpawnOptions = {}): McpSpawnConfig {
  const toolset = opts.toolset;
  if (!isTicketBoundToolset(toolset)) {
    throw new Error(`The ${toolset} toolset has no ticket: getMcpSpawnConfig only serves ticket and pull request jobs`);
  }
  const token = registerMcpSession({
    ticketId,
    jobId,
    worktreePath: opts.worktreePath ?? null,
    ...(toolset && toolset !== "ticket" ? { toolset } : {}),
  });

  const safeId = ticketId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `flaio-mcp-${safeId}-`));
  fs.chmodSync(dir, 0o700);

  const mcpConfigPath = path.join(dir, "mcp.json");
  fs.writeFileSync(mcpConfigPath, JSON.stringify(buildMcpConfigJson(ticketId, jobId, token, opts), null, 2) + "\n", {
    mode: 0o600,
  });

  const settingsPath = path.join(dir, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify(buildAgentSettingsJson(opts), null, 2) + "\n", { mode: 0o600 });

  const env: Record<string, string> = { FLAIO_TICKET_ID: ticketId };
  if (opts.tokenInAgentEnv !== false) {
    env.FLAIO_MCP_TOKEN = token;
    env.FLAIO_HOOK_SOCKET = opts.socketPath ?? getHookSocketPath();
    // A plugin-provided Flaio server bridged with this token offers the same tools.
    env[FLAIO_MCP_TOOLS_ENV] = servableToolsEnv(toolset);
  }
  if (jobId) env.FLAIO_JOB_ID = jobId;
  if (opts.worktreePath) env.FLAIO_TICKET_WORKTREE = opts.worktreePath;

  return { mcpConfigPath, settingsPath, env, token, dir };
}

export type SessionMcpSpawnOptions = Pick<McpSpawnOptions, "socketPath" | "nodePath" | "cliEntry" | "permissions"> & {
  /** Working directory of the session; otherwise the MCP process cwd is used. */
  cwd?: string;
};

/** Build the `--mcp-config` JSON object of a session without a ticket (Claude Code format). */
export function buildSessionMcpConfigJson(
  sessionId: string,
  toolset: SessionBoundToolset,
  token: string,
  opts: SessionMcpSpawnOptions = {},
): { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> } {
  const { command, args } = nodeInvocation(opts.cliEntry ?? resolveCliEntry(), opts.nodePath);
  const env: Record<string, string> = {
    FLAIO_MCP_TOKEN: token,
    FLAIO_HOOK_SOCKET: opts.socketPath ?? getHookSocketPath(),
    FLAIO_MCP_TOOLSET: toolset,
    FLAIO_SESSION_ID: sessionId,
    [FLAIO_MCP_TOOLS_ENV]: servableToolsEnv(toolset),
  };
  return { mcpServers: { [FLAIO_MCP_SERVER_NAME]: { command, args: [...args, "mcp"], env } } };
}

/**
 * Register an MCP session for an agent session that has no ticket (the
 * orchestrator, or a plain interactive session) and write the spawn files.
 * The token is bound to the Flaio session id and the toolset; it lives only in
 * mcp.json, never in the agent's own env. No ticket Stop hook, and no ticket
 * env: `env` is empty and is returned so callers treat both variants alike.
 * On exit: disposeMcpSpawnConfig(cfg).
 */
export function getSessionMcpSpawnConfig(
  sessionId: string,
  toolset: SessionBoundToolset,
  opts: SessionMcpSpawnOptions = {},
): McpSpawnConfig {
  const token = registerMcpSession({ ticketId: null, jobId: null, sessionId, toolset, worktreePath: opts.cwd ?? null });

  const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `flaio-mcp-${safeId}-`));
  fs.chmodSync(dir, 0o700);

  const mcpConfigPath = path.join(dir, "mcp.json");
  fs.writeFileSync(
    mcpConfigPath,
    JSON.stringify(buildSessionMcpConfigJson(sessionId, toolset, token, opts), null, 2) + "\n",
    { mode: 0o600 },
  );

  const settingsPath = path.join(dir, "settings.json");
  const settings = buildAgentSettingsJson({ stopHook: false, ...(opts.permissions ? { permissions: opts.permissions } : {}) });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });

  return { mcpConfigPath, settingsPath, env: {}, token, dir };
}

/** Revoke the token and delete the temp files. Safe to call twice. */
export function disposeMcpSpawnConfig(cfg: Pick<McpSpawnConfig, "token" | "dir">): void {
  revokeMcpSession(cfg.token);
  try {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  } catch {
    // best effort
  }
}
