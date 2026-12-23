// ---------------------------------------------------------------------------
// `flaio mcp` — stdio MCP server (WS-A2)
//
// Spawned by the agent CLI (Claude Code `--mcp-config` or the Flaio plugin).
// Registers tools of src/contracts/mcp-tools.ts. Each call is forwarded to
// the running Flaio CLI over the local hook server, authenticated with
// FLAIO_MCP_TOKEN; the CLI persists to the ticket workspace and emits on the
// TicketPhaseBus. Without a token/CLI (manual plugin use) calls run
// standalone: they persist to the workspace only.
//
// Which tools: the ones the attached Flaio CLI said it can serve for this
// session (FLAIO_MCP_TOOLS, written next to the token by spawn-config.ts).
// Without a token (the user-scope server of `flaio setup --global`), the
// observed-sessions daemon may serve team memory and create_ticket: they go to
// it over its socket, for the session of this claude process (src/daemon/mcp-bridge.ts).
// Standalone, or attached to a CLI that did not say, only the core tools of
// the toolset, which this process handles itself. An agent is never offered a
// tool that would fail with `not_implemented` (see resolveOfferedTools).
//
// stdout is the MCP channel — never write logs to it (use stderr).
// ---------------------------------------------------------------------------

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import {
  FLAIO_MCP_SERVER_NAME,
  FLAIO_MCP_TOOLS,
  FLAIO_MCP_TOOLS_ENV,
  isFlaioMcpCoreTool,
  isFlaioMcpToolset,
  isTicketBoundToolset,
  offeredTools,
  type FlaioMcpToolName,
  type FlaioMcpToolset,
} from "../contracts/mcp-tools.js";
import { TICKET_NOT_SENT, TICKET_OUTCOME_UNKNOWN } from "../contracts/create-ticket-tool.js";
import { sendToHookServer } from "../hooks/hook-server.js";
import { forwardTimeoutMs, unforwarded } from "../product-ask/forward.js";
import { defaultDaemonSocketPath } from "../agents/sideband/hook-scripts.js";
import { readWorkspaceState } from "../workspace/ticket-workspace.js";
import { askDaemonTools, createDaemonToolCaller, resolveDaemonToolset } from "./daemon-tools.js";
import { buildServerInstructions, TOOL_DESCRIPTIONS } from "./server-text.js";
import { handleToolCall, ToolInputError } from "./tool-handlers.js";

export { buildServerInstructions, TOOL_DESCRIPTIONS } from "./server-text.js";

export {
  askDaemonTools,
  createDaemonToolCaller,
  DAEMON_CALL_TIMEOUT_MS,
  DAEMON_HELLO_TIMEOUT_MS,
  DAEMON_UNREACHABLE_MESSAGE,
  resolveDaemonToolset,
} from "./daemon-tools.js";

export type ToolCaller = (tool: FlaioMcpToolName, input: unknown) => Promise<unknown>;

export interface FlaioMcpServerOptions {
  /** Executes a validated tool call; returns the tool output object. */
  callTool: ToolCaller;
  version?: string;
  /** Tools to register (default: the ticket tools). */
  toolset?: FlaioMcpToolset;
  /**
   * The tools of the toolset to register (see resolveOfferedTools). Default:
   * everything this build offers for the toolset. Tools outside the toolset
   * are ignored.
   */
  tools?: readonly FlaioMcpToolName[];
}

function okResult(output: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
    structuredContent: output as Record<string, unknown>,
  };
}

function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Build an McpServer with the Flaio tools of one toolset registered. Transport-agnostic. */
export function createFlaioMcpServer(opts: FlaioMcpServerOptions): McpServer {
  const toolset = opts.toolset ?? "ticket";
  // Tools without a handler yet (FLAIO_MCP_PENDING_TOOLS) are never offered.
  const offered = opts.tools ? offeredTools(toolset).filter((name) => opts.tools?.includes(name)) : offeredTools(toolset);
  const server = new McpServer(
    { name: FLAIO_MCP_SERVER_NAME, version: opts.version ?? "0.0.0" },
    { instructions: buildServerInstructions(toolset, offered) },
  );

  for (const name of offered) {
    const { input, output } = FLAIO_MCP_TOOLS[name];
    server.registerTool(
      name,
      { description: TOOL_DESCRIPTIONS[name], inputSchema: input, outputSchema: output },
      async (args: unknown): Promise<CallToolResult> => {
        try {
          // Re-validate against the contract (applies defaults, rejects bad input).
          const parsed = (input as z.ZodType).safeParse(args ?? {});
          if (!parsed.success) {
            return errorResult(new ToolInputError(name, parsed.error.issues).message);
          }
          return okResult(await opts.callTool(name, parsed.data));
        } catch (err) {
          return errorResult(err instanceof Error ? err.message : String(err));
        }
      },
    );
  }
  return server;
}

// ---- process wiring ---------------------------------------------------------

export interface McpRuntimeConfig {
  ticketId: string | null;
  jobId: string | null;
  token: string | null;
  socketPath: string | undefined;
  worktreePath: string;
  /** FLAIO_MCP_TOOLSET (set by the CLI for PR jobs and sessions without a ticket); default the ticket tools. */
  toolset: FlaioMcpToolset;
  /**
   * FLAIO_MCP_TOOLS: the tools the Flaio CLI that issued the token can serve
   * for this session. null when the CLI did not say (standalone use, or a
   * Flaio CLI from before the variable existed).
   */
  servableTools: FlaioMcpToolName[] | null;
  /** FLAIO_MCP_TOOLSET was set (by a Flaio CLI); otherwise the toolset is a default. */
  toolsetExplicit: boolean;
  /** Socket of the observed-sessions daemon (`flaio setup --global`). */
  daemonSocket: string;
  /** The claude process this server runs under: $CLAUDE_PID, else the parent pid. 0 when unknown. */
  claudePid: number;
}

/** Parse FLAIO_MCP_TOOLS: known tool names only; null when the variable is not set (or an unexpanded placeholder). */
export function parseServableToolsEnv(value: string | undefined): FlaioMcpToolName[] | null {
  if (value === undefined || value.trim().startsWith("${")) return null;
  const names = value.split(",").map((name) => name.trim());
  return (Object.keys(FLAIO_MCP_TOOLS) as FlaioMcpToolName[]).filter((name) => names.includes(name));
}

/**
 * The tools this `flaio mcp` process offers its agent.
 *
 * Attached to a Flaio CLI (a token) that named what it can serve: those tools
 * of the toolset. Otherwise only the core tools of the toolset, which this
 * process handles itself against the ticket workspace. The other tools need a
 * handler in a running Flaio CLI and would fail with `not_implemented` here.
 */
export function resolveOfferedTools(
  cfg: Pick<McpRuntimeConfig, "toolset" | "token" | "servableTools">,
  daemonTools: readonly FlaioMcpToolName[] = [],
): FlaioMcpToolName[] {
  const offered = offeredTools(cfg.toolset);
  const servable = cfg.servableTools;
  if (cfg.token && servable) return offered.filter((name) => servable.includes(name));
  // Without a Flaio CLI: the core tools, plus what the daemon serves (team memory, create_ticket).
  if (!cfg.token) return offered.filter((name) => isFlaioMcpCoreTool(name) || daemonTools.includes(name));
  return offered.filter(isFlaioMcpCoreTool);
}

/** Resolve runtime config from CLI flags + environment. */
export function resolveMcpRuntimeConfig(
  flags: { ticket?: string; job?: string },
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  parentPid: number = process.ppid,
): McpRuntimeConfig {
  const nonEmpty = (v: string | undefined) => (v && v.trim() && !v.startsWith("${") ? v.trim() : null);
  const envPid = Number(nonEmpty(env.CLAUDE_PID) ?? "");
  const claudePid = Number.isInteger(envPid) && envPid > 0 ? envPid : Number.isInteger(parentPid) && parentPid > 1 ? parentPid : 0;
  return {
    ticketId: nonEmpty(flags.ticket) ?? nonEmpty(env.FLAIO_TICKET_ID),
    jobId: nonEmpty(flags.job) ?? nonEmpty(env.FLAIO_JOB_ID),
    token: nonEmpty(env.FLAIO_MCP_TOKEN),
    socketPath: nonEmpty(env.FLAIO_HOOK_SOCKET) ?? undefined,
    worktreePath: nonEmpty(env.FLAIO_TICKET_WORKTREE) ?? nonEmpty(env.CLAUDE_PROJECT_DIR) ?? cwd,
    toolset: isFlaioMcpToolset(env.FLAIO_MCP_TOOLSET) ? env.FLAIO_MCP_TOOLSET : "ticket",
    servableTools: parseServableToolsEnv(env[FLAIO_MCP_TOOLS_ENV]),
    toolsetExplicit: isFlaioMcpToolset(env.FLAIO_MCP_TOOLSET),
    daemonSocket: nonEmpty(env.FLAIO_DAEMON_SOCKET) ?? defaultDaemonSocketPath(),
    claudePid,
  };
}

function log(msg: string): void {
  process.stderr.write(`[flaio mcp] ${msg}\n`);
}

/**
 * Tool caller used by the stdio process: forward to the CLI when a token is
 * present; otherwise (or if the CLI is unreachable) run standalone.
 */
export function createProcessToolCaller(cfg: McpRuntimeConfig, daemonTools: readonly FlaioMcpToolName[] = []): ToolCaller {
  const standalone: ToolCaller = async (tool, input) => {
    let ticketId = cfg.ticketId;
    if (!ticketId && isTicketBoundToolset(cfg.toolset)) {
      ticketId = (await readWorkspaceState(cfg.worktreePath)).ticketId ?? null;
    }
    if (!ticketId && isTicketBoundToolset(cfg.toolset)) {
      throw new Error(
        "No Flaio ticket is bound to this session. Start the agent from Flaio, pass --ticket <id>, or run /flaio:ticket <id>.",
      );
    }
    return handleToolCall({ ticketId, jobId: cfg.jobId, worktreePath: cfg.worktreePath, toolset: cfg.toolset }, tool, input);
  };

  if (!cfg.token) return daemonTools.length === 0 ? standalone : createDaemonToolCaller(cfg, daemonTools, standalone);

  return async (tool, input) => {
    const startedAt = Date.now();
    const response = await sendToHookServer(
      { type: "mcp_tool_call", payload: { token: cfg.token, tool, input, cwd: cfg.worktreePath } },
      forwardTimeoutMs(tool),
      cfg.socketPath,
    );
    if (!response || response.type !== "mcp_tool_result") {
      const calm = unforwarded(tool, startedAt);
      if (calm) return calm;
      if (tool === "create_ticket") throw new Error(`The Flaio CLI did not answer. ${response?.type === "not_sent" ? TICKET_NOT_SENT : TICKET_OUTCOME_UNKNOWN}`);
      log(`Flaio CLI unreachable; handling ${tool} locally (workspace only).`);
      return standalone(tool, input);
    }
    const p = response.payload as { ok: boolean; result?: unknown; error?: string };
    if (!p.ok) throw new Error(p.error ?? "Flaio rejected the tool call");
    return p.result;
  };
}

/** Entry point for `flaio mcp`. Resolves when stdin closes. */
export async function runMcpStdioServer(flags: { ticket?: string; job?: string }, version?: string): Promise<void> {
  const resolved = resolveMcpRuntimeConfig(flags);
  // Not started by a Flaio CLI: the observed-sessions daemon may serve team memory and create_ticket.
  const daemonTools = resolved.token ? [] : await askDaemonTools(resolved);
  const cfg = { ...resolved, toolset: await resolveDaemonToolset(resolved, daemonTools) };
  if (daemonTools.length > 0) log(`${daemonTools.join(", ")} through the Flaio daemon (claude pid ${cfg.claudePid || "unknown"})`);
  const server = createFlaioMcpServer({
    callTool: createProcessToolCaller(cfg, daemonTools),
    version,
    toolset: cfg.toolset,
    tools: resolveOfferedTools(cfg, daemonTools),
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    server.server.onclose = () => resolve();
    process.stdin.on("end", () => resolve());
  });
  await server.close().catch(() => {});
}
