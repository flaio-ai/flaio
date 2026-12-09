// ---------------------------------------------------------------------------
// Handlers of the Flaio MCP tools that live outside src/mcp.
//
// The ticket and pull request tools are handled in ./tool-handlers.ts. Every
// other tool of the contract (orchestrator, handoff, team memory) is handled
// by the module that owns the feature: it registers a handler here when the
// Flaio CLI starts, and handleToolCall dispatches to it after validating the
// input against the contract. A tool nobody registered for fails with
// ToolNotImplementedError. The `flaio mcp` stdio process never registers
// handlers: these tools only work bridged to the running Flaio CLI.
// ---------------------------------------------------------------------------

import type { z } from "zod";
import type { FLAIO_MCP_TOOLS, FlaioMcpExtensionToolName } from "../contracts/mcp-tools.js";
import type { ToolContext } from "./tool-handlers.js";

/** Validated input of a tool (defaults applied). */
export type ToolInput<N extends FlaioMcpExtensionToolName> = z.output<(typeof FLAIO_MCP_TOOLS)[N]["input"]>;

/** What a handler returns; checked against the tool's output schema before it reaches the agent. */
export type ToolResult<N extends FlaioMcpExtensionToolName> = z.input<(typeof FLAIO_MCP_TOOLS)[N]["output"]>;

export type ExtensionToolHandler<N extends FlaioMcpExtensionToolName> = (
  ctx: ToolContext,
  input: ToolInput<N>,
) => Promise<ToolResult<N>>;

type AnyHandler = (ctx: ToolContext, input: unknown) => Promise<unknown>;

const handlers = new Map<FlaioMcpExtensionToolName, AnyHandler>();

/**
 * Attach the handler of one tool. Throws when the tool already has one, so two
 * modules cannot both claim a tool. Returns a function that detaches it.
 */
export function registerToolHandler<N extends FlaioMcpExtensionToolName>(
  name: N,
  handler: ExtensionToolHandler<N>,
): () => void {
  if (handlers.has(name)) throw new Error(`A handler for the ${name} tool is already registered`);
  const stored = handler as AnyHandler;
  handlers.set(name, stored);
  return () => {
    if (handlers.get(name) === stored) handlers.delete(name);
  };
}

export function getToolHandler(name: FlaioMcpExtensionToolName): AnyHandler | undefined {
  return handlers.get(name);
}

/** Test helper. */
export function _clearToolHandlers(): void {
  handlers.clear();
}
