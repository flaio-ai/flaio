import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { makeDebugLog } from "../connectors/debug.js";
import {
  HOOK_SOCKET_NAME,
  defaultHookSocketPath,
  ensurePrivateSocketDir,
  exportHookSocketEnv,
  fallbackHookSocketDir,
  getHookSocketPath,
  inodeOf,
  isSocketLive,
  linkSocketAside,
  perProcessSocketPath,
} from "./hook-socket.js";

export {
  HOOK_SOCKET_PATH,
  defaultHookSocketDir,
  defaultHookSocketPath,
  ensurePrivateSocketDir,
  fallbackHookSocketDir,
  getHookSocketPath,
  isSocketLive,
  perProcessSocketPath,
} from "./hook-socket.js";

const debugLog = makeDebugLog("hooks");

export interface HookMessage {
  /**
   * `mcp_tool_call` — a tool call forwarded by the `flaio mcp` stdio server.
   * Payload: { token, tool, input, cwd }. Authenticated by the per-session
   * token (see src/mcp/session-registry.ts); unauthenticated calls are refused.
   */
  type: "permission_request" | "post_tool_use" | "stop" | "notification" | "mcp_tool_call";
  payload: Record<string, unknown>;
}

export interface HookResponse {
  type: "permission_reply" | "ack" | "mcp_tool_result";
  payload: Record<string, unknown>;
}

export interface HookServerOptions {
  /** Override the unix socket path (tests, multiple instances). */
  socketPath?: string;
  /**
   * Export the socket path as FLAIO_HOOK_SOCKET into this process's env on
   * start, so spawned agents/hooks connect to it. Default: true when no
   * explicit socketPath is given (the app's hook server).
   */
  exportEnv?: boolean;
  /**
   * How often to check that the socket file is still the one this server
   * bound, and rebind it when it is gone (see checkSocket). Default 30 s;
   * 0 turns the periodic check off.
   */
  healIntervalMs?: number;
}

/** Result of HookServer.checkSocket(). */
export type HookSocketCheck = "ok" | "rebound" | "moved" | "not_running";

const DEFAULT_HEAL_INTERVAL_MS = 30_000;

/**
 * Unix socket IPC server that hooks connect to.
 * Runs inside the flaio process.
 */
export class HookServer extends EventEmitter {
  private server: net.Server | null = null;
  private path: string;
  private readonly usesDefaultDir: boolean;
  private readonly exportEnv: boolean;
  private readonly healIntervalMs: number;
  private healTimer: NodeJS.Timeout | null = null;
  private healing: Promise<HookSocketCheck> | null = null;
  /** Inode of the socket file this server created; stop() unlinks only that file. */
  private boundInode: number | null = null;

  constructor(opts: HookServerOptions = {}) {
    super();
    const envPath = process.env.FLAIO_HOOK_SOCKET || undefined;
    this.path = opts.socketPath ?? envPath ?? defaultHookSocketPath();
    // Only the built-in default dir gets the ownership check + fallback; a
    // caller- or env-supplied path's directory is the caller's responsibility.
    this.usesDefaultDir = opts.socketPath === undefined && envPath === undefined;
    this.exportEnv = opts.exportEnv ?? opts.socketPath === undefined;
    this.healIntervalMs = opts.healIntervalMs ?? DEFAULT_HEAL_INTERVAL_MS;
  }

  get socketPath(): string {
    return this.path;
  }

  async start(): Promise<void> {
    // Ensure socket directory exists (owner-only). A caller-supplied path's
    // directory is the caller's responsibility (it may be e.g. /tmp itself).
    if (this.usesDefaultDir) {
      try {
        ensurePrivateSocketDir(path.dirname(this.path));
      } catch (err) {
        // Default dir unusable (e.g. owned by another user): use a dir under
        // our own config dir instead of failing startup. Clients find it via
        // FLAIO_HOOK_SOCKET, exported below.
        const fallback = fallbackHookSocketDir();
        ensurePrivateSocketDir(fallback);
        this.path = path.join(fallback, HOOK_SOCKET_NAME);
        debugLog(`hooks: ${err instanceof Error ? err.message : String(err)} Using ${this.path} instead.`);
      }
    } else {
      fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
    }
    // Another Flaio process (a second TUI, a daemon) may already serve this
    // path. Unlinking its socket would silently cut its agents off (their MCP
    // calls would reach us and fail with an unknown token), so take a path of
    // our own instead. Only a stale socket (nobody answering) is replaced.
    if (await isSocketLive(this.path)) {
      const shared = this.path;
      this.path = perProcessSocketPath(shared);
      debugLog(`hooks: ${shared} is served by another Flaio process; using ${this.path}`);
    }
    if (this.exportEnv) exportHookSocketEnv(this.path);
    await this.bind(this.path);

    if (this.healIntervalMs > 0) {
      this.healTimer = setInterval(() => {
        void this.checkSocket().catch((err: unknown) => {
          debugLog(`hooks: socket check failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }, this.healIntervalMs);
      this.healTimer.unref();
    }
  }

  /**
   * Make sure clients can still reach this server. When the socket file was
   * removed or replaced (another process, a temp-dir cleaner), rebind:
   *   - at the same path when nobody else answers there, so agents already
   *     running (whose env points at it) reconnect on their next call;
   *   - at hooks-<pid>.sock when another process serves the path; only agents
   *     spawned from now on reach it there.
   * Runs every healIntervalMs; callers may also run it when a client reports
   * that it could not connect. Concurrent calls share one check.
   */
  checkSocket(): Promise<HookSocketCheck> {
    if (!this.healing) {
      this.healing = this.heal().finally(() => {
        this.healing = null;
      });
    }
    return this.healing;
  }

  private async heal(): Promise<HookSocketCheck> {
    const server = this.server;
    if (!server) return "not_running";
    if (this.boundInode !== null && inodeOf(this.path) === this.boundInode) return "ok";

    const lost = this.path;
    const taken = await isSocketLive(lost);
    const target = taken ? perProcessSocketPath(lost) : lost;
    const result: HookSocketCheck = taken ? "moved" : "rebound";
    if (this.server !== server) return "ok"; // stopped or rebound meanwhile

    // Stop listening on the orphaned handle (connections in flight, such as a
    // pending permission request, finish on it) without touching a file that
    // is not ours, then listen again.
    this.releaseServer(server, lost, false);
    this.server = null;
    this.boundInode = null;
    this.path = target;
    if (this.exportEnv) exportHookSocketEnv(target);
    await this.bind(target);
    debugLog(`hooks: socket ${lost} was removed or replaced; ${result === "moved" ? `moved to ${target}` : "rebound it"}`);
    return result;
  }

  /** Listen on `socketPath` (removing a stale file there first). */
  private bind(socketPath: string): Promise<void> {
    // Remove a stale socket file (no live server: checked by the caller, or a
    // per-process path left by a crashed process with our pid).
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // Doesn't exist — fine
    }

    return new Promise((resolve, reject) => {
      const server = net.createServer((conn) => {
        this.handleConnection(conn);
      });

      server.once("error", reject);

      // Set restrictive umask before listen so the socket is created
      // with owner-only permissions (no race window)
      const oldUmask = process.umask(0o077);
      server.listen(socketPath, () => {
        process.umask(oldUmask);
        server.off("error", reject);
        server.on("error", (err) => debugLog(`hooks: server error: ${err.message}`));
        this.server = server;
        this.boundInode = inodeOf(socketPath);
        resolve();
      });
    });
  }

  /**
   * Close `server`. Closing a unix socket server makes libuv unlink its path
   * by name, so a file there that is not ours (another process bound its own
   * socket after ours was removed) is hard-linked aside first and put back.
   * Returns a promise that settles when every connection has ended.
   */
  private releaseServer(server: net.Server, socketPath: string, ours: boolean): Promise<void> {
    const kept = ours ? null : linkSocketAside(socketPath);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    if (kept) {
      try {
        fs.renameSync(kept, socketPath);
      } catch {
        // Best effort: the other process can still be reached by its pid path.
      }
    } else if (ours) {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // Already removed by close()
      }
    }
    return closed;
  }

  async stop(): Promise<void> {
    if (this.healTimer) {
      clearInterval(this.healTimer);
      this.healTimer = null;
    }
    const server = this.server;
    if (!server) return;
    this.server = null;
    const ours = this.boundInode !== null && inodeOf(this.path) === this.boundInode;
    this.boundInode = null;
    await this.releaseServer(server, this.path, ours);
  }

  private safeWrite(conn: net.Socket, data: string): void {
    if (!conn.destroyed && conn.writable) {
      conn.write(data);
    }
  }

  private handleConnection(conn: net.Socket): void {
    let buffer = "";

    conn.on("error", () => {
      conn.destroy();
    });

    conn.on("data", (chunk) => {
      buffer += chunk.toString();

      // Messages are newline-delimited JSON
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg: HookMessage = JSON.parse(line);
          this.handleMessage(msg, conn);
        } catch {
          this.safeWrite(conn, JSON.stringify({ type: "error", payload: { message: "Invalid JSON" } }) + "\n");
        }
      }
    });
  }

  private handleMessage(msg: HookMessage, conn: net.Socket): void {
    switch (msg.type) {
      case "permission_request": {
        // Emit to let the app handle this
        this.emit("permission_request", msg.payload, (response: HookResponse) => {
          this.safeWrite(conn, JSON.stringify(response) + "\n");
          conn.end();
        });
        break;
      }
      case "post_tool_use": {
        this.emit("post_tool_use", msg.payload);
        this.safeWrite(conn, JSON.stringify({ type: "ack", payload: {} }) + "\n");
        conn.end();
        break;
      }
      case "stop": {
        this.emit("stop", msg.payload);
        this.safeWrite(conn, JSON.stringify({ type: "ack", payload: {} }) + "\n");
        conn.end();
        break;
      }
      case "notification": {
        this.emit("notification", msg.payload);
        this.safeWrite(conn, JSON.stringify({ type: "ack", payload: {} }) + "\n");
        conn.end();
        break;
      }
      case "mcp_tool_call": {
        void this.handleMcpToolCall(msg.payload, conn);
        break;
      }
    }
  }

  private async handleMcpToolCall(payload: Record<string, unknown>, conn: net.Socket): Promise<void> {
    let result: Record<string, unknown>;
    try {
      // Lazy import: hook scripts import this module too and must stay light.
      const { handleMcpToolCall } = await import("../mcp/bridge.js");
      result = await handleMcpToolCall(payload);
    } catch (err) {
      result = { ok: false, code: "error", error: err instanceof Error ? err.message : String(err) };
    }
    if (result.ok) this.emit("mcp_tool_call", { tool: payload.tool });
    const response: HookResponse = { type: "mcp_tool_result", payload: result };
    this.safeWrite(conn, JSON.stringify(response) + "\n");
    conn.end();
  }
}

/**
 * Client function used by hooks to send messages to flaio.
 * Returns the response, or null if the server isn't running.
 */
export async function sendToHookServer(
  msg: HookMessage,
  timeoutMs = 10000,
  socketPath: string = getHookSocketPath(),
): Promise<HookResponse | null> {
  if (!fs.existsSync(socketPath)) return null;

  return new Promise((resolve) => {
    const conn = net.createConnection(socketPath);
    let buffer = "";
    const timeout = setTimeout(() => {
      conn.destroy();
      resolve(null);
    }, timeoutMs);

    conn.on("connect", () => {
      conn.write(JSON.stringify(msg) + "\n");
    });

    conn.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const response: HookResponse = JSON.parse(line);
          clearTimeout(timeout);
          conn.destroy();
          resolve(response);
          return;
        } catch {
          // Continue
        }
      }
    });

    conn.on("error", () => {
      clearTimeout(timeout);
      resolve(null);
    });
  });
}
