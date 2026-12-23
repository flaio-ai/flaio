// ---------------------------------------------------------------------------
// Hook <-> daemon protocol (unix socket, NDJSON, one connection per hook run).
// Written by relay-hook.sh / relay-hook-rpc.mjs, read by the daemon. See the
// F3 spike (scratchpad r3/hooks-spike.md) for the payloads Claude sends.
//
// Hook -> daemon:
//   event               fire and forget; the daemon closes without replying
//   session_start       reply `context` within 3 s
//   permission_request  blocking; reply `permission_decision`
//   await_reply         blocking (async rewake Stop hook); reply `reply` or `cancel`
// Daemon -> hook: see DaemonToHookMsg.
// ---------------------------------------------------------------------------

export const DAEMON_PROTOCOL_VERSION = 1;

/** Longest line the daemon accepts (PostToolUse payloads carry tool output). */
export const MAX_HOOK_LINE_BYTES = 4 * 1024 * 1024;

/** Claude Code hook payload (stdin JSON). Untrusted; read fields defensively. */
export type HookPayload = Record<string, unknown>;

interface HookEnvelope {
  /** claude process id ($CLAUDE_PID); 0 when unknown. */
  claudePid: number;
  /** $CLAUDE_CODE_ENTRYPOINT: "cli", "sdk-cli", an IDE or desktop value. */
  entrypoint: string;
  /** $FLAIO_SESSION_ID when the claude runs inside a Flaio tab (nested session). */
  flaioParentSessionId: string;
  payload: HookPayload;
}

export interface HookEventMsg extends HookEnvelope {
  type: "event";
  hook: string;
}

export interface HookSessionStartMsg extends HookEnvelope {
  type: "session_start";
}

export interface HookPermissionRequestMsg extends HookEnvelope {
  type: "permission_request";
  /** Made by the hook; becomes the SessionAttention requestId. */
  requestId: string;
}

export interface HookAwaitReplyMsg extends HookEnvelope {
  type: "await_reply";
  /** Claude session_id the waiter belongs to. */
  sessionId: string;
}

export type HookToDaemonMsg = HookEventMsg | HookSessionStartMsg | HookPermissionRequestMsg | HookAwaitReplyMsg;

export type DaemonToHookMsg =
  | { v: 1; type: "context"; additionalContext: string }
  | {
      v: 1;
      type: "permission_decision";
      requestId: string;
      behavior: "allow";
      updatedInput?: Record<string, unknown>;
    }
  | { v: 1; type: "permission_decision"; requestId: string; behavior: "deny"; message: string }
  /** Stop waiting; the local dialog decides (someone answered in the terminal). */
  | { v: 1; type: "permission_decision"; requestId: string; behavior: "local" }
  | { v: 1; type: "reply"; text: string }
  | { v: 1; type: "cancel" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown, max = 256): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** The JSON value of one line; undefined when it does not parse. */
export function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Parse one line from a hook. Null for anything malformed or from another protocol version. */
export function parseHookMessage(line: string): HookToDaemonMsg | null {
  const raw = parseJsonLine(line);
  if (!isRecord(raw) || raw.v !== DAEMON_PROTOCOL_VERSION || !isRecord(raw.payload)) return null;
  const pid = typeof raw.claudePid === "number" && Number.isInteger(raw.claudePid) && raw.claudePid > 0 ? raw.claudePid : 0;
  const parent = str(raw.flaioParentSessionId, 128);
  const base: HookEnvelope = {
    claudePid: pid,
    entrypoint: str(raw.entrypoint, 64),
    flaioParentSessionId: ID_RE.test(parent) ? parent : "",
    payload: raw.payload,
  };
  switch (raw.type) {
    case "event": {
      const hook = str(raw.hook, 64);
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(hook)) return null;
      return { ...base, type: "event", hook };
    }
    case "session_start":
      return { ...base, type: "session_start" };
    case "permission_request": {
      const requestId = str(raw.requestId, 129);
      if (!ID_RE.test(requestId)) return null;
      return { ...base, type: "permission_request", requestId };
    }
    case "await_reply": {
      const sessionId = str(raw.sessionId, 129);
      if (!ID_RE.test(sessionId)) return null;
      return { ...base, type: "await_reply", sessionId };
    }
    default:
      return null;
  }
}

/** Claude session_id of a payload, when it is a sane id. */
export function payloadSessionId(payload: HookPayload): string | null {
  const id = payload.session_id;
  return typeof id === "string" && ID_RE.test(id) ? id : null;
}

export function payloadString(payload: HookPayload, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function payloadRecord(payload: HookPayload, key: string): Record<string, unknown> | null {
  const value = payload[key];
  return isRecord(value) ? value : null;
}

// ---- `flaio mcp` <-> daemon ------------------------------------------------------
//
// The user-scope flaio MCP server (registered by `flaio setup --global`) runs
// inside sessions Flaio did not start, so it has no FLAIO_MCP_TOKEN and no
// Flaio CLI to call. It asks the daemon instead, on the same socket:
//   mcp_hello      which tools the daemon serves; reply `mcp_hello`
//   mcp_tool_call  run a team memory tool or create_ticket for the observed
//                  session of the claude process `claudePid` in `cwd`; reply
//                  `mcp_tool_result`

export interface McpHelloMsg {
  type: "mcp_hello";
}

export interface McpToolCallMsg {
  type: "mcp_tool_call";
  /** The claude process the MCP server runs under ($CLAUDE_PID, else its parent pid); 0 when unknown. */
  claudePid: number;
  /** Working directory of the MCP server (the claude session's). */
  cwd: string;
  /** Ticket the MCP server is bound to; absent when it has none. */
  ticketId?: string;
  tool: string;
  /** Validated by the daemon against the tool's schema. */
  input: unknown;
}

export type McpToDaemonMsg = McpHelloMsg | McpToolCallMsg;

export type DaemonToMcpMsg =
  | { v: 1; type: "mcp_hello"; tools: string[] }
  | { v: 1; type: "mcp_tool_result"; ok: true; result: unknown }
  | { v: 1; type: "mcp_tool_result"; ok: false; error: string };

/** Parse one line from `flaio mcp`. Null for anything that is not an MCP request of this protocol version. */
export function parseMcpMessage(line: string): McpToDaemonMsg | null {
  const raw = parseJsonLine(line);
  if (!isRecord(raw) || raw.v !== DAEMON_PROTOCOL_VERSION) return null;
  if (raw.type === "mcp_hello") return { type: "mcp_hello" };
  if (raw.type !== "mcp_tool_call") return null;
  const tool = str(raw.tool, 64);
  if (!/^[a-z][a-z0-9_]*$/.test(tool)) return null;
  const pid = typeof raw.claudePid === "number" && Number.isInteger(raw.claudePid) && raw.claudePid > 0 ? raw.claudePid : 0;
  const ticketId = str(raw.ticketId, 512);
  return { type: "mcp_tool_call", claudePid: pid, cwd: str(raw.cwd, 4096), ...(ticketId ? { ticketId } : {}), tool, input: raw.input };
}

// ---- version check ---------------------------------------------------------------
//
// After an update, `flaio` asks the running daemon which version it runs
// (daemon_version; reply `daemon_version`). A daemon built before this request
// existed drops the connection without a reply, which the asker reads as
// "outdated".

export interface DaemonVersionRequest {
  type: "daemon_version";
}

export interface DaemonVersionReply {
  v: 1;
  type: "daemon_version";
  version: string;
  pid: number;
}

/** Parse a version request line. Null for anything else or another protocol version. */
export function parseDaemonVersionRequest(line: string): DaemonVersionRequest | null {
  const raw = parseJsonLine(line);
  if (!isRecord(raw) || raw.v !== DAEMON_PROTOCOL_VERSION || raw.type !== "daemon_version") return null;
  return { type: "daemon_version" };
}

/** Parse the daemon's version reply. Null for anything else. */
export function parseDaemonVersionReply(line: string): DaemonVersionReply | null {
  const raw = parseJsonLine(line);
  if (!isRecord(raw) || raw.v !== DAEMON_PROTOCOL_VERSION || raw.type !== "daemon_version") return null;
  if (typeof raw.version !== "string" || raw.version === "") return null;
  const pid = typeof raw.pid === "number" && Number.isInteger(raw.pid) ? raw.pid : 0;
  return { v: 1, type: "daemon_version", version: raw.version.slice(0, 64), pid };
}
