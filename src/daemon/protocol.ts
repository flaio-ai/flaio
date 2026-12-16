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

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Parse one line from a hook. Null for anything malformed or from another protocol version. */
export function parseHookMessage(line: string): HookToDaemonMsg | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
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
