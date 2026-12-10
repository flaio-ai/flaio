// Public surface of the handoff module (stream F).
export {
  handoffSession,
  preflightHandoffSession,
  setOrchestratorSessionCheck,
  defaultHandoffDeps,
  type HandoffSessionOptions,
} from "./runtime.js";
export {
  runHandoff,
  preflightHandoff,
  HandoffError,
  HANDOFF_REFUSAL_MESSAGES,
  HANDOFF_WARNING_MESSAGES,
  getHandoffRecord,
  wasHandedOff,
  onSessionHandedOff,
  type HandoffDeps,
  type HandoffOptions,
  type HandoffResult,
  type HandoffRefusal,
  type HandoffWarning,
  type HandoffPreflight,
  type HandoffRecord,
} from "./handoff.js";
export {
  buildHandoffNote,
  buildFallbackNote,
  requestNoteFromAgent,
  collectEvidence,
  type BuiltHandoffNote,
  type HandoffEvidence,
  type HandoffSourceSession,
} from "./note-builder.js";
export { buildNoteRequest, parseHandoffNote, renderHandoffNote, type HandoffNoteOrigin } from "./note-format.js";
export { buildHandoffBrief, buildHandoffSpawn, HANDOFF_FRAMING, type HandoffBrief, type HandoffSpawn } from "./brief.js";
export { registerHandoffTool, MCP_NOTE_TIMEOUT_MS } from "./mcp-tool.js";
