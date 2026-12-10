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
//
// What an agent is offered follows from this registry. When the Flaio CLI
// writes the MCP config of a session it lists the tools it can serve
// (servableTools → FLAIO_MCP_TOOLS_ENV), and the `flaio mcp` process offers
// exactly those. A process that registered no handler (the cloud runner, a
// standalone `flaio mcp`) therefore never offers a tool that would fail with
// `not_implemented`.
// ---------------------------------------------------------------------------

import type { z } from "zod";
import {
  isFlaioMcpCoreTool,
  offeredTools,
  type FLAIO_MCP_TOOLS,
  type FlaioMcpExtensionToolName,
  type FlaioMcpToolName,
  type FlaioMcpToolset,
} from "../contracts/mcp-tools.js";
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

export interface ToolHandlerOptions {
  /**
   * False while the tool cannot work although its handler is attached (the
   * feature is switched off in the settings). Read when a session's MCP
   * config is written: an unavailable tool is not offered to that agent.
   * Default: available whenever the handler is attached.
   */
  isAvailable?: () => boolean;
}

interface Registration {
  handler: AnyHandler;
  isAvailable?: () => boolean;
}

const handlers = new Map<FlaioMcpExtensionToolName, Registration>();

/**
 * Attach the handler of one tool. Throws when the tool already has one, so two
 * modules cannot both claim a tool. Returns a function that detaches it.
 */
export function registerToolHandler<N extends FlaioMcpExtensionToolName>(
  name: N,
  handler: ExtensionToolHandler<N>,
  options: ToolHandlerOptions = {},
): () => void {
  if (handlers.has(name)) throw new Error(`A handler for the ${name} tool is already registered`);
  const stored: Registration = { handler: handler as AnyHandler, isAvailable: options.isAvailable };
  handlers.set(name, stored);
  return () => {
    if (handlers.get(name) === stored) handlers.delete(name);
  };
}

export function getToolHandler(name: FlaioMcpExtensionToolName): AnyHandler | undefined {
  return handlers.get(name)?.handler;
}

/**
 * True when this process can serve a call to `name` now: always for the core
 * tools; for the others when a handler is attached and says it is available.
 */
export function canServeTool(name: FlaioMcpToolName): boolean {
  if (isFlaioMcpCoreTool(name)) return true;
  const registration = handlers.get(name);
  if (!registration) return false;
  if (!registration.isAvailable) return true;
  try {
    return registration.isAvailable() === true;
  } catch {
    return false;
  }
}

/**
 * The tools of `toolset` this process can serve: what a session whose MCP
 * config is written now is offered (offeredTools narrowed to canServeTool).
 */
export function servableTools(toolset: FlaioMcpToolset | null | undefined): FlaioMcpToolName[] {
  return offeredTools(toolset).filter(canServeTool);
}

/** Test helper. */
export function _clearToolHandlers(): void {
  handlers.clear();
}
