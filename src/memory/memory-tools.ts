// ---------------------------------------------------------------------------
// Handlers of the team memory MCP tools (search_team_memory, propose_memory,
// cite_team_memory).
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

/** Detach in the reverse order of attaching. Each detach is a no-op once its handler is gone. */
function detachAll(detachers: ReadonlyArray<() => void>): void {
  [...detachers].reverse().forEach((detach) => detach());
}

/**
 * Run the registrations in order. When one throws, the ones already attached
 * are detached before the error is rethrown, so a failed start leaves nothing behind.
 */
export function attachAll(registrations: ReadonlyArray<() => () => void>): () => void {
  const detachers = registrations.reduce<Array<() => void>>((attached, register) => {
    try {
      return [...attached, register()];
    } catch (err) {
      detachAll(attached);
      throw err;
    }
  }, []);
  return () => detachAll(detachers);
}

/** Attach the handlers. Returns a function that detaches them. */
export function registerMemoryToolHandlers(memory: TeamMemory, deps: MemoryToolDeps): () => void {
  const availability = deps.isEnabled ? { isAvailable: deps.isEnabled } : {};
  return attachAll([
    () =>
      registerToolHandler(
        "search_team_memory",
        async (ctx, input) => ({
          entries: await memory.search(callerOf(ctx, deps), input.query, input.limit),
        }),
        availability,
      ),
    () =>
      registerToolHandler(
        "propose_memory",
        async (ctx, input) =>
          memory.propose(callerOf(ctx, deps), {
            title: input.title,
            body: input.body,
            scope: input.scope,
            ...(input.kind ? { kind: input.kind } : {}),
            ...(input.visibility ? { visibility: input.visibility } : {}),
          }),
        availability,
      ),
    () =>
      registerToolHandler(
        "cite_team_memory",
        async (ctx, input) => memory.cite(callerOf(ctx, deps), input.ids, input.why),
        availability,
      ),
  ]);
}
