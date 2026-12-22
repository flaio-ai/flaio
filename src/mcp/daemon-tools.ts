// ---------------------------------------------------------------------------
// Team memory and create_ticket through the observed-sessions daemon, for a `flaio mcp` that no
// Flaio CLI started (the user-scope server of `flaio setup --global`): ask the
// daemon which tools it serves, pick the session toolset when it
// serves any, and route those tool calls to it over its socket for the claude
// process this server runs under (src/daemon/mcp-bridge.ts answers them).
// ./server.ts re-exports these names.
// ---------------------------------------------------------------------------

import { offeredTools, type FlaioMcpToolName, type FlaioMcpToolset } from "../contracts/mcp-tools.js";
import { TICKET_NOT_SENT, TICKET_OUTCOME_UNKNOWN } from "../contracts/create-ticket-tool.js";
import { requestDaemon } from "../daemon/mcp-client.js";
import { readWorkspaceState } from "../workspace/ticket-workspace.js";
import type { McpRuntimeConfig, ToolCaller } from "./server.js";

/** How long `flaio mcp` waits at startup for the daemon to say what it serves. */
export const DAEMON_HELLO_TIMEOUT_MS = 1_500;
/** How long a tool call routed through the daemon may take (the daemon's own relay timeout is 15 s). */
export const DAEMON_CALL_TIMEOUT_MS = 30_000;
export const DAEMON_UNREACHABLE_MESSAGE =
  "The Flaio daemon is not reachable, so its tools are unavailable in this session (run `flaio setup --global`, or check that the flaio daemon service is running)";

function noAnswerMessage(tool: FlaioMcpToolName, isNotSent: boolean): string {
  if (tool !== "create_ticket") return DAEMON_UNREACHABLE_MESSAGE;
  return isNotSent ? `${DAEMON_UNREACHABLE_MESSAGE}. ${TICKET_NOT_SENT}` : `The Flaio daemon did not answer. ${TICKET_OUTCOME_UNKNOWN}`;
}

/** Tools the daemon says it serves; [] when no daemon answers. */
export async function askDaemonTools(
  cfg: Pick<McpRuntimeConfig, "daemonSocket">,
  timeoutMs: number = DAEMON_HELLO_TIMEOUT_MS,
): Promise<FlaioMcpToolName[]> {
  const reply = await requestDaemon(cfg.daemonSocket, { type: "mcp_hello" }, timeoutMs);
  if (!reply || reply.type !== "mcp_hello") return [];
  return offeredTools("session").filter((name) => reply.tools.includes(name));
}

/** Ticket of the ticket workspace in this directory; null when there is no readable one. */
function workspaceTicketId(worktreePath: string): Promise<string | null> {
  return readWorkspaceState(worktreePath)
    .then((state) => state.ticketId ?? null)
    .catch(() => null);
}

/**
 * A user-scope `flaio mcp` (no token, no toolset from a Flaio CLI, no ticket
 * bound) in a session the daemon serves offers the session toolset: team
 * memory and create_ticket, not the ticket loop.
 */
export async function resolveDaemonToolset(
  cfg: Pick<McpRuntimeConfig, "token" | "toolset" | "toolsetExplicit" | "ticketId" | "worktreePath">,
  daemonTools: readonly FlaioMcpToolName[],
): Promise<FlaioMcpToolset> {
  if (cfg.token || cfg.toolsetExplicit || cfg.ticketId || daemonTools.length === 0) return cfg.toolset;
  return (await workspaceTicketId(cfg.worktreePath)) ? cfg.toolset : "session";
}

/** Calls to `daemonTools` go to the daemon for this claude process; every other tool to `standalone`. */
export function createDaemonToolCaller(
  cfg: Pick<McpRuntimeConfig, "daemonSocket" | "claudePid" | "worktreePath" | "ticketId">,
  daemonTools: readonly FlaioMcpToolName[],
  standalone: ToolCaller,
): ToolCaller {
  return async (tool, input) => {
    if (!daemonTools.includes(tool)) return standalone(tool, input);
    const ticketId = cfg.ticketId ?? (await workspaceTicketId(cfg.worktreePath));
    const reply = await requestDaemon(
      cfg.daemonSocket,
      { type: "mcp_tool_call", claudePid: cfg.claudePid, cwd: cfg.worktreePath, ...(ticketId ? { ticketId } : {}), tool, input },
      DAEMON_CALL_TIMEOUT_MS,
    );
    if (!reply || reply.type !== "mcp_tool_result") throw new Error(noAnswerMessage(tool, reply?.type === "not_sent"));
    if (!reply.ok) throw new Error(reply.error);
    return reply.result;
  };
}
