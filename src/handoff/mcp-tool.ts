// ---------------------------------------------------------------------------
// The handoff_session MCP tool (orchestrator toolset).
// ---------------------------------------------------------------------------

import { registerToolHandler } from "../mcp/tool-registry.js";
import { HandoffError, runHandoff, type HandoffDeps } from "./handoff.js";
import { defaultHandoffDeps } from "./runtime.js";

/**
 * The MCP server gives a forwarded tool call 30 seconds (src/mcp/server.ts),
 * so through the tool the source agent gets less time to write its note than
 * from the TUI; past it the note is machine-assembled.
 */
export const MCP_NOTE_TIMEOUT_MS = 20_000;

/**
 * Register the handoff_session handler. Called by startOrchestrator
 * (src/orchestrator), next to the other tools of the orchestrator toolset;
 * the returned function detaches it. The new session counts as started by the
 * orchestrator in its session summary. The source keeps running (the tool has no
 * input to ask for anything else) and the orchestrator's tab keeps the focus.
 */
export function registerHandoffTool(deps: HandoffDeps = defaultHandoffDeps(), noteTimeoutMs: number = MCP_NOTE_TIMEOUT_MS): () => void {
  return registerToolHandler("handoff_session", async (ctx, input) => {
    // The caller is the orchestrator: it cannot hand itself off.
    if (ctx.sessionId && ctx.sessionId === input.sessionId) throw new HandoffError("source_is_orchestrator");
    const result = await runHandoff(deps, input.sessionId, input.driver, {
      model: input.model ?? null,
      focus: false,
      noteTimeoutMs,
      startedBy: "orchestrator",
    });
    return { sessionId: result.sessionId };
  });
}
