// ---------------------------------------------------------------------------
// Team memory tools and create_ticket for sessions Flaio did not start.
//
// `flaio setup --global` registers the flaio MCP server at user scope, so
// every Claude Code session gets search_team_memory, propose_memory,
// cite_team_memory and create_ticket. Those processes have no FLAIO_MCP_TOKEN and no Flaio CLI
// behind them. They ask the daemon over its socket (mcp_hello,
// mcp_tool_call), and the daemon runs the tool with a TeamMemory of its own,
// over its relay connection, for the observed session of the calling claude
// process (found by CLAUDE_PID and cwd). create_ticket needs no observed
// session: it goes to the relay API with the stored login.
//
// The socket is owner-only: a caller is a process of the same user, which can
// read the stored relay login anyway. The pid only picks which of the user's
// own sessions a call is recorded on.
// ---------------------------------------------------------------------------

import type { z } from "zod";
import type { CreateTicketToolInput, CreateTicketToolOutput } from "../contracts/create-ticket-tool.js";
import { FLAIO_MCP_BOARD_TOOLS, FLAIO_MCP_MEMORY_TOOLS, FLAIO_MCP_TOOLS } from "../contracts/mcp-tools.js";
import type { TeamMemory } from "../memory/team-memory.js";
import type { CreateTicketCaller } from "../work-items/create-ticket-tool.js";
import type { DaemonToMcpMsg, McpToDaemonMsg, McpToolCallMsg } from "./protocol.js";

export interface DaemonMcpBridgeDeps {
  memory: TeamMemory;
  /** Flaio session id of the observed session of this claude process; null when there is none. */
  findSession(claudePid: number, cwd: string): string | null;
  /** config memory.enabled */
  isEnabled(): boolean;
  /** Someone is signed in, so tickets can be created. */
  canCreateTickets(): boolean;
  createTicket(caller: CreateTicketCaller, input: CreateTicketToolInput): Promise<CreateTicketToolOutput>;
}

function fail(error: string): DaemonToMcpMsg {
  return { v: 1, type: "mcp_tool_result", ok: false, error };
}

function invalid(tool: string, error: z.ZodError): DaemonToMcpMsg {
  return fail(`Invalid input for ${tool}: ${error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);
}

export class DaemonMcpBridge {
  constructor(private readonly deps: DaemonMcpBridgeDeps) {}

  /** Answer one request. Never throws: every failure is an error result. */
  async handle(msg: McpToDaemonMsg): Promise<DaemonToMcpMsg> {
    if (msg.type === "mcp_hello") {
      return { v: 1, type: "mcp_hello", tools: this.servedTools() };
    }
    try {
      return await this.call(msg);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  private servedTools(): string[] {
    return [...(this.deps.isEnabled() ? FLAIO_MCP_MEMORY_TOOLS : []), ...(this.deps.canCreateTickets() ? FLAIO_MCP_BOARD_TOOLS : [])];
  }

  private async call(msg: McpToolCallMsg): Promise<DaemonToMcpMsg> {
    const ok = (result: unknown): DaemonToMcpMsg => ({ v: 1, type: "mcp_tool_result", ok: true, result });
    const caller = () => ({ sessionId: this.deps.findSession(msg.claudePid, msg.cwd) });
    const memory = this.deps.memory;
    switch (msg.tool) {
      case "search_team_memory": {
        const input = FLAIO_MCP_TOOLS.search_team_memory.input.safeParse(msg.input ?? {});
        if (!input.success) return invalid(msg.tool, input.error);
        return ok({ entries: await memory.search(caller(), input.data.query, input.data.limit) });
      }
      case "propose_memory": {
        const input = FLAIO_MCP_TOOLS.propose_memory.input.safeParse(msg.input ?? {});
        if (!input.success) return invalid(msg.tool, input.error);
        const { title, body, scope, kind, visibility } = input.data;
        return ok(await memory.propose(caller(), { title, body, scope, ...(kind ? { kind } : {}), ...(visibility ? { visibility } : {}) }));
      }
      case "cite_team_memory": {
        const input = FLAIO_MCP_TOOLS.cite_team_memory.input.safeParse(msg.input ?? {});
        if (!input.success) return invalid(msg.tool, input.error);
        return ok(memory.cite(caller(), input.data.ids, input.data.why));
      }
      case "create_ticket": {
        const input = FLAIO_MCP_TOOLS.create_ticket.input.safeParse(msg.input ?? {});
        if (!input.success) return invalid(msg.tool, input.error);
        return ok(await this.deps.createTicket({ ticketId: msg.ticketId ?? null, cwd: msg.cwd }, input.data));
      }
      default:
        return fail(`Tool ${msg.tool} is not served by the Flaio daemon`);
    }
  }
}
