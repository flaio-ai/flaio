// ---------------------------------------------------------------------------
// The daemon's unix socket (~/.config/flaio/run/daemon.sock, owner-only).
// One hook invocation = one connection = one request line. Fire-and-forget
// events are closed at once; blocking requests keep the connection open until
// the daemon answers, cancels, or the hook goes away.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ensurePrivateSocketDir } from "../hooks/hook-server.js";
import {
  MAX_HOOK_LINE_BYTES,
  parseHookMessage,
  parseMcpMessage,
  type DaemonToHookMsg,
  type DaemonToMcpMsg,
  type HookToDaemonMsg,
  type McpToDaemonMsg,
} from "./protocol.js";

/** A hook that is waiting for the daemon (session_start, permission_request, await_reply). */
export interface HookConnection {
  /** Send one message and close: every blocking request gets exactly one answer. */
  reply(msg: DaemonToHookMsg): void;
  /** Close without an answer (the hook exits 0 and Claude carries on locally). */
  close(): void;
  /** Called once when the connection is gone (answered, closed, or the hook died). */
  onClose(listener: () => void): void;
  readonly closed: boolean;
}

export type HookRequestHandler = (msg: HookToDaemonMsg, conn: HookConnection | null) => void;

/** Answers one `flaio mcp` request. Must not throw (a rejection closes the connection without an answer). */
export type McpRequestHandler = (msg: McpToDaemonMsg) => Promise<DaemonToMcpMsg>;

export interface DaemonSocketServerOptions {
  socketPath: string;
  onRequest: HookRequestHandler;
  /** Requests of the user-scope flaio MCP server; without it they are dropped. */
  onMcpRequest?: McpRequestHandler;
  log?: (line: string) => void;
}

function wrap(socket: net.Socket): HookConnection {
  let closed = false;
  const listeners: (() => void)[] = [];
  const markClosed = () => {
    if (closed) return;
    closed = true;
    for (const l of listeners.splice(0)) {
      try {
        l();
      } catch {
        // A listener's failure must not stop the others.
      }
    }
  };
  socket.on("close", markClosed);
  return {
    reply(msg) {
      if (closed) return;
      if (socket.writable) socket.end(JSON.stringify(msg) + "\n");
      else socket.destroy();
      markClosed();
    },
    close() {
      if (closed) return;
      socket.destroy();
      markClosed();
    },
    onClose(listener) {
      if (closed) listener();
      else listeners.push(listener);
    },
    get closed() {
      return closed;
    },
  };
}

export class DaemonSocketServer {
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();

  constructor(private readonly opts: DaemonSocketServerOptions) {}

  get socketPath(): string {
    return this.opts.socketPath;
  }

  /**
   * Listen on the socket. Refuses when another daemon already answers on it
   * (a second `flaio daemon` must not steal the first one's hooks).
   */
  async start(): Promise<void> {
    const dir = path.dirname(this.opts.socketPath);
    ensurePrivateSocketDir(dir);
    if (await isSocketLive(this.opts.socketPath)) {
      throw new Error(`Another flaio daemon is already listening on ${this.opts.socketPath}`);
    }
    try {
      fs.unlinkSync(this.opts.socketPath);
    } catch {
      // No stale socket.
    }
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => this.accept(socket));
      server.once("error", reject);
      const oldUmask = process.umask(0o077);
      server.listen(this.opts.socketPath, () => {
        process.umask(oldUmask);
        server.off("error", reject);
        server.on("error", (err) => this.opts.log?.(`socket error: ${err.message}`));
        this.server = server;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.unlinkSync(this.opts.socketPath);
    } catch {
      // Already gone.
    }
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let buffer = "";
    let handled = false;
    const onData = (chunk: Buffer) => {
      if (handled) return;
      buffer += chunk.toString("utf-8");
      const nl = buffer.indexOf("\n");
      if (nl < 0) {
        if (buffer.length > MAX_HOOK_LINE_BYTES) socket.destroy();
        return;
      }
      handled = true;
      socket.off("data", onData);
      this.dispatch(buffer.slice(0, nl), socket);
    };
    socket.on("data", onData);
    // A hook that writes without a trailing newline and half-closes.
    socket.on("end", () => {
      if (handled) return;
      handled = true;
      if (buffer.trim()) this.dispatch(buffer, socket);
      else socket.destroy();
    });
  }

  private dispatch(line: string, socket: net.Socket): void {
    const mcp = parseMcpMessage(line.trim());
    if (mcp) {
      this.handleMcp(mcp, socket);
      return;
    }
    const msg = parseHookMessage(line.trim());
    if (!msg) {
      socket.destroy();
      return;
    }
    if (msg.type === "event") {
      socket.end();
      this.safeHandle(msg, null);
      return;
    }
    this.safeHandle(msg, wrap(socket));
  }

  private handleMcp(msg: McpToDaemonMsg, socket: net.Socket): void {
    const handler = this.opts.onMcpRequest;
    if (!handler) {
      socket.destroy();
      return;
    }
    handler(msg)
      .then((reply) => {
        if (socket.writable) socket.end(JSON.stringify(reply) + "\n");
        else socket.destroy();
      })
      .catch((err: unknown) => {
        this.opts.log?.(`mcp request failed: ${err instanceof Error ? err.message : String(err)}`);
        socket.destroy();
      });
  }

  private safeHandle(msg: HookToDaemonMsg, conn: HookConnection | null): void {
    try {
      this.opts.onRequest(msg, conn);
    } catch (err) {
      this.opts.log?.(`hook request failed: ${err instanceof Error ? err.message : String(err)}`);
      conn?.close();
    }
  }
}

/** True when something accepts connections on the socket path. */
export function isSocketLive(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    if (!fs.existsSync(socketPath)) {
      resolve(false);
      return;
    }
    const conn = net.createConnection(socketPath);
    const done = (live: boolean) => {
      clearTimeout(timer);
      conn.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    conn.on("connect", () => done(true));
    conn.on("error", () => done(false));
  });
}
