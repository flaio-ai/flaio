// ---------------------------------------------------------------------------
// `flaio mcp` -> daemon requests (see ./mcp-bridge.ts). One connection per
// request, one line each way, like the hooks.
// ---------------------------------------------------------------------------

import net from "node:net";
import { DAEMON_PROTOCOL_VERSION, type DaemonToMcpMsg, type McpToDaemonMsg } from "./protocol.js";

/** Longest reply line accepted (search results are capped well below this). */
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse the daemon's reply; null for anything else. */
export function parseDaemonMcpReply(line: string): DaemonToMcpMsg | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== DAEMON_PROTOCOL_VERSION) return null;
  if (raw.type === "mcp_hello") {
    if (!Array.isArray(raw.tools)) return null;
    return { v: 1, type: "mcp_hello", tools: raw.tools.filter((t): t is string => typeof t === "string") };
  }
  if (raw.type !== "mcp_tool_result") return null;
  if (raw.ok === true) return { v: 1, type: "mcp_tool_result", ok: true, result: raw.result };
  return { v: 1, type: "mcp_tool_result", ok: false, error: typeof raw.error === "string" ? raw.error : "The Flaio daemon failed" };
}

/**
 * Send one request to the daemon and wait for its reply. Null when no daemon
 * listens, the connection fails, the reply is malformed, or `timeoutMs` passes.
 */
export function requestDaemon(socketPath: string, msg: McpToDaemonMsg, timeoutMs: number): Promise<DaemonToMcpMsg | null> {
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const conn = net.createConnection(socketPath);
    const done = (reply: DaemonToMcpMsg | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      resolve(reply);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    conn.on("connect", () => conn.write(JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, ...msg }) + "\n"));
    conn.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      if (buffer.length > MAX_REPLY_BYTES) return done(null);
      const nl = buffer.indexOf("\n");
      if (nl >= 0) done(parseDaemonMcpReply(buffer.slice(0, nl)));
    });
    conn.on("end", () => done(buffer.trim() ? parseDaemonMcpReply(buffer.trim()) : null));
    conn.on("error", () => done(null));
    conn.on("close", () => done(null));
  });
}
