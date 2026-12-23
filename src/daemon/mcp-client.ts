// ---------------------------------------------------------------------------
// Requests to the daemon (`flaio mcp` -> ./mcp-bridge.ts, the version check).
// One connection per request, one line each way, like the hooks.
// ---------------------------------------------------------------------------

import net from "node:net";
import {
  DAEMON_PROTOCOL_VERSION,
  parseDaemonVersionReply,
  parseJsonLine,
  type DaemonToMcpMsg,
  type DaemonVersionReply,
  type DaemonVersionRequest,
  type McpToDaemonMsg,
} from "./protocol.js";

/** Longest reply line accepted (search results are capped well below this). */
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse the daemon's reply; null for anything else. */
export function parseDaemonMcpReply(line: string): DaemonToMcpMsg | null {
  const raw = parseJsonLine(line);
  if (!isRecord(raw) || raw.v !== DAEMON_PROTOCOL_VERSION) return null;
  if (raw.type === "mcp_hello") {
    if (!Array.isArray(raw.tools)) return null;
    return { v: 1, type: "mcp_hello", tools: raw.tools.filter((t): t is string => typeof t === "string") };
  }
  if (raw.type !== "mcp_tool_result") return null;
  if (raw.ok === true) return { v: 1, type: "mcp_tool_result", ok: true, result: raw.result };
  return { v: 1, type: "mcp_tool_result", ok: false, error: typeof raw.error === "string" ? raw.error : "The Flaio daemon failed" };
}

/** The connection was never made: no daemon got the request. */
export interface DaemonNotSent {
  type: "not_sent";
}

/** One request on its own connection: settles once, on the reply line, an error, close or the timeout. */
class DaemonRequest<Reply> {
  private buffer = "";
  private settled = false;
  private readonly conn: net.Socket;
  private readonly timer: NodeJS.Timeout;

  constructor(
    socketPath: string,
    msg: McpToDaemonMsg | DaemonVersionRequest,
    timeoutMs: number,
    private readonly parse: (line: string) => Reply | null,
    private readonly resolve: (reply: Reply | null) => void,
    onTimeout: () => Reply | null = () => null,
    private readonly onNotSent: () => Reply | null = () => null,
  ) {
    this.conn = net.createConnection(socketPath);
    this.timer = setTimeout(() => this.done(onTimeout()), timeoutMs);
    this.conn.on("connect", () => this.conn.write(JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, ...msg }) + "\n"));
    this.conn.on("data", this.onData);
    this.conn.on("end", () => this.done(this.buffer.trim() ? this.parse(this.buffer.trim()) : null));
    this.conn.on("error", () => this.done(null));
    this.conn.on("close", () => this.done(null));
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffer += chunk.toString("utf-8");
    if (this.buffer.length > MAX_REPLY_BYTES) return this.done(null);
    const nl = this.buffer.indexOf("\n");
    if (nl >= 0) this.done(this.parse(this.buffer.slice(0, nl)));
  };

  private done(reply: Reply | null): void {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timer);
    const isSent = this.conn.bytesWritten > 0;
    this.conn.destroy();
    this.resolve(reply ?? (isSent ? null : this.onNotSent()));
  }
}

/**
 * Send one request to the daemon and wait for its reply. `not_sent` when no
 * daemon listens; null when the request may have arrived but the connection
 * fails, the reply is malformed, or `timeoutMs` passes.
 */
export function requestDaemon(socketPath: string, msg: McpToDaemonMsg, timeoutMs: number): Promise<DaemonToMcpMsg | DaemonNotSent | null> {
  return new Promise((resolve) => {
    new DaemonRequest<DaemonToMcpMsg | DaemonNotSent>(socketPath, msg, timeoutMs, parseDaemonMcpReply, resolve, () => null, () => ({ type: "not_sent" }));
  });
}

export type DaemonVersionAnswer = { kind: "reply"; reply: DaemonVersionReply } | { kind: "timeout" };

const versionAnswer = (line: string): DaemonVersionAnswer | null => {
  const reply = parseDaemonVersionReply(line);
  return reply ? { kind: "reply", reply } : null;
};

/**
 * Ask the daemon for its version. Null when the connection ends without a valid
 * reply (no daemon, or one that predates the request); `timeout` when a daemon
 * holds the connection open past `timeoutMs` without answering.
 */
export function requestDaemonVersion(socketPath: string, timeoutMs: number): Promise<DaemonVersionAnswer | null> {
  return new Promise((resolve) => {
    new DaemonRequest(socketPath, { type: "daemon_version" }, timeoutMs, versionAnswer, resolve, () => ({ kind: "timeout" as const }));
  });
}
