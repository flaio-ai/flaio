// Public surface of the Flaio MCP module (WS-A2).
// NOTE: does not re-export ./server.js so importing spawn config in the CLI
// does not pull in the MCP SDK.
export {
  getMcpSpawnConfig,
  getSessionMcpSpawnConfig,
  disposeMcpSpawnConfig,
  buildMcpConfigJson,
  buildStopHookSettingsJson,
  type McpSpawnConfig,
  type McpSpawnOptions,
  type SessionMcpSpawnOptions,
} from "./spawn-config.js";
export {
  registerMcpSession,
  resolveMcpSession,
  updateMcpSession,
  revokeMcpSession,
  revokeMcpSessionsForTicket,
  revokeMcpSessionsForSession,
  isTicketMcpSession,
  type McpSessionBinding,
  type TicketMcpSessionBinding,
  type SessionMcpSessionBinding,
  type NewMcpSessionBinding,
} from "./session-registry.js";
export { handleMcpToolCall, type McpToolCallPayload, type McpToolCallResult } from "./bridge.js";
export {
  handleToolCall,
  ToolInputError,
  ToolNotImplementedError,
  NoTicketBoundError,
  type ToolContext,
  type ToolDeps,
} from "./tool-handlers.js";
export {
  registerToolHandler,
  type ExtensionToolHandler,
  type ToolInput,
  type ToolResult,
} from "./tool-registry.js";
