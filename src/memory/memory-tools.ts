// ---------------------------------------------------------------------------
// Handlers of the team memory MCP tools (search_team_memory, propose_memory).
// Registered through src/mcp/tool-registry.ts when the Flaio CLI starts; the
// tools are part of the ticket, orchestrator and session toolsets.
// ---------------------------------------------------------------------------

import { registerToolHandler } from "../mcp/tool-registry.js";
import type { ToolContext } from "../mcp/tool-handlers.js";
import type { MemoryCaller, TeamMemory } from "./team-memory.js";

export interface MemoryToolDeps {
  /** Flaio session running a ticket's agent (ticket bindings do not always name their session). */
  getSessionForTicket: (ticketId: string) => string | undefined;
  /**
   * config `memory.enabled`. While false the tools are not offered to agents
   * started from then on (src/mcp/tool-registry.ts). Default: always on.
   */
  isEnabled?: () => boolean;
}

function callerOf(ctx: ToolContext, deps: MemoryToolDeps): MemoryCaller {
  const sessionId = ctx.sessionId ?? (ctx.ticketId ? deps.getSessionForTicket(ctx.ticketId) : undefined) ?? null;
  return { sessionId };
}

/** Attach both handlers. Returns a function that detaches them. */
export function registerMemoryToolHandlers(memory: TeamMemory, deps: MemoryToolDeps): () => void {
  const availability = deps.isEnabled ? { isAvailable: deps.isEnabled } : {};
  const detachSearch = registerToolHandler(
    "search_team_memory",
    async (ctx, input) => ({
      entries: await memory.search(callerOf(ctx, deps), input.query, input.limit),
    }),
    availability,
  );
  let detachPropose: () => void;
  try {
    detachPropose = registerToolHandler(
      "propose_memory",
      async (ctx, input) => ({
        proposalId: await memory.propose(callerOf(ctx, deps), { title: input.title, body: input.body, scope: input.scope }),
      }),
      availability,
    );
  } catch (err) {
    detachSearch();
    throw err;
  }
  return () => {
    detachSearch();
    detachPropose();
  };
}
